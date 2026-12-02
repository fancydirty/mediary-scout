import {
  FREE_LLM_PRESET,
  getStorageBrand,
  isFreeLlmPreset,
  isQueueClaimableKind,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  type MuseMessageRecord,
  type UserMemoryRecord,
  type WorkflowRepository,
} from "@media-track/workflow";
import { isSpaceAttentionNotice } from "../cinema-library";
import { isDemoMode } from "../demo-mode";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import { loadCueBrainDocs, type CueBrainDocRecord } from "./brain-files";
import { loadCueSkills } from "./cue-skills";
import type { CueSkillRecord, CueUIMessage } from "./cue-tools";

export interface CueRecapItem {
  id: string;
  title: string;
  subtitle: string;
  kind: string;
  posterPath: string | null;
  tmdbId: number | null;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  createdAt: string;
}
export type MuseRecapItem = CueRecapItem;

export interface CueDriveOption {
  id: string;
  label: string;
  status: "active" | "frozen";
  frozenReason?: string | null | undefined;
}
export type MuseDriveOption = CueDriveOption;

export interface CueAttentionItem {
  id: string;
  kind: "drive_frozen" | "transfer_failed" | "foreign_work_detected" | "retriable_failed_run";
  title: string;
  detail: string;
  tmdbId?: number | null | undefined;
  workflowRunId?: string | null | undefined;
  driveId?: string | null | undefined;
  actionHref?: string | null | undefined;
  actionLabel?: string | null | undefined;
  suggestedPrompt: string;
  createdAt: string;
}
export type MuseAttentionItem = CueAttentionItem;

export interface CueHistoryPayload {
  accountId: string;
  messages: CueUIMessage[];
  hasMore: boolean;
  nextBeforeCursor: { createdAt: string; id: string } | null;
  recaps: CueRecapItem[];
  memories: UserMemoryRecord[];
  brainDocs: CueBrainDocRecord[];
  skills: CueSkillRecord[];
  drives: CueDriveOption[];
  activeQueueCount: number;
  attentionItems: CueAttentionItem[];
  modelLabel: string;
  compactedCount: number;
  rollingSummary: string | null;
  isDemo: boolean;
}
export type MuseHistoryPayload = CueHistoryPayload;

export function recordToCueUIMessage(rec: MuseMessageRecord): CueUIMessage {
  let parts: CueUIMessage["parts"] = [];
  try {
    const parsed: unknown = JSON.parse(rec.partsJson);
    if (Array.isArray(parsed)) {
      parts = parsed as CueUIMessage["parts"];
    } else {
      parts = [{ type: "text", text: rec.partsJson }];
    }
  } catch {
    parts = [{ type: "text", text: rec.partsJson }];
  }
  return {
    id: rec.id,
    role: rec.role,
    parts,
    metadata: {
      createdAt: rec.createdAt,
      channel: rec.channel,
    },
  };
}
export { recordToCueUIMessage as recordToMuseUIMessage };

async function lookupWorkflowRunSnapshot(
  repo: WorkflowRepository,
  rawWorkflowRunId: string | undefined,
  accountId: string,
) {
  const cleanId = rawWorkflowRunId?.trim();
  if (!cleanId || !accountId || accountId === "acct_unauthenticated") {
    return null;
  }
  const direct = await repo.getWorkflowRunSnapshot(cleanId, accountId).catch(() => null);
  if (direct) return direct;
  const baseRunId = cleanId.replace(/_s\d+$/, "");
  if (baseRunId !== cleanId) {
    return repo.getWorkflowRunSnapshot(baseRunId, accountId).catch(() => null);
  }
  return null;
}

export async function loadCueHistoryData(options?: {
  storageId?: string | undefined;
  before?: { createdAt: string; id: string } | undefined;
  limit?: number | undefined;
}): Promise<CueHistoryPayload> {
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const demo = isDemoMode();
  const limit = Math.min(100, Math.max(10, options?.limit ?? 50));

  const authed = Boolean(accountId && accountId !== "acct_unauthenticated");
  const rawRecords =
    authed && repo.listMuseMessages
      ? await repo.listMuseMessages(accountId, {
          limit: limit + 1,
          ...(options?.before ? { before: options.before } : {}),
        })
      : [];

  const hasMore = rawRecords.length > limit;
  const pageRecords = hasMore ? rawRecords.slice(rawRecords.length - limit) : rawRecords;
  const messages = pageRecords.map(recordToCueUIMessage);
  const oldest = pageRecords[0];
  const nextBeforeCursor = hasMore && oldest ? { createdAt: oldest.createdAt, id: oldest.id } : null;

  // If paginating older history only, return lightweight payload
  if (options?.before) {
    return {
      accountId,
      messages,
      hasMore,
      nextBeforeCursor,
      recaps: [],
      memories: [],
      brainDocs: [],
      skills: [],
      drives: [],
      activeQueueCount: 0,
      attentionItems: [],
      modelLabel: "",
      compactedCount: 0,
      rollingSummary: null,
      isDemo: demo,
    };
  }

  const scope = authed ? await getActiveWorkspaceScope(options?.storageId) : { accountId, connectedStorageId: null };

  const [notifications, memories, brainDocs, skills, storages, activeRuns, thread] = await Promise.all([
    authed
      ? repo.listNotifications({
          limit: 16,
          accountId,
          since: notificationWindowSince(),
        })
      : Promise.resolve([]),
    authed && repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
    loadCueBrainDocs(repo, accountId),
    loadCueSkills(repo, accountId),
    authed ? repo.listConnectedStorages(accountId) : Promise.resolve([]),
    authed ? repo.listActiveWorkflowRuns(scope) : Promise.resolve([]),
    authed && repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
  ]);

  const recaps: CueRecapItem[] = notifications
    .filter((n) => n.kind !== "already_current" && n.report !== undefined)
    .slice(0, 3)
    .map((n) => {
      const report = n.report!;
      return {
        id: n.id,
        title: report.titleName,
        subtitle: [report.seasonLabel, report.lines[0] || "已处理完毕"].filter(Boolean).join(" · "),
        kind: n.kind,
        posterPath: report.posterPath ?? null,
        tmdbId: report.tmdbId ?? null,
        mediaType: report.mediaType ?? (report.seasonLabel ? "tv" : undefined),
        createdAt: n.createdAt,
      };
    });

  const drives: CueDriveOption[] = storages
    .filter((s) => isRegisteredStorageProvider(s.provider))
    .map((s) => ({
      id: s.id,
      label: s.label?.trim() || getStorageBrand(s.provider).label,
      status: s.status === "frozen" ? "frozen" : "active",
      frozenReason: typeof s.frozenReason === "string" ? s.frozenReason : null,
    }));

  const attentionItems: CueAttentionItem[] = [];
  for (const d of drives) {
    if (d.status === "frozen") {
      attentionItems.push({
        id: `drive_${d.id}`,
        kind: "drive_frozen",
        title: `${d.label} 凭证已失效`,
        detail: d.frozenReason?.trim() || "需要前往设置重新扫码登录，绑定后自动恢复找片与播放。",
        driveId: d.id,
        actionHref: "/settings?tab=drives",
        actionLabel: "去重新绑定",
        suggestedPrompt: `帮我检查一下 ${d.label} 掉线影响了哪些影片，接下来怎么处理？`,
        createdAt: new Date().toISOString(),
      });
    }
  }

  const nowMs = Date.now();
  for (const n of notifications) {
    if (attentionItems.length >= 8) break;
    if (!isSpaceAttentionNotice(n, nowMs)) continue;

    const titleName = n.report?.titleName ?? n.title;
    const detail = n.report?.lines[0] ?? n.body;
    const tmdbId = n.report?.tmdbId ?? null;

    if (n.kind === "foreign_work_detected") {
      const runId = n.workflowRunId?.trim() || null;
      attentionItems.push({
        id: n.id,
        kind: "foreign_work_detected",
        title: titleName,
        detail,
        tmdbId,
        workflowRunId: runId,
        actionHref: runId ? `/foreign-work/${encodeURIComponent(runId)}` : null,
        actionLabel: "去核查处理",
        suggestedPrompt: `《${titleName}》检测到疑似误入的其它作品，帮我核查一下来源并决定如何处理`,
        createdAt: n.createdAt,
      });
      continue;
    }

    const snap = authed ? await lookupWorkflowRunSnapshot(repo, n.workflowRunId, accountId) : null;
    const isRetriableFailed = Boolean(
      snap &&
        snap.workflowRun.status === "failed" &&
        isQueueClaimableKind(snap.workflowRun.kind) &&
        isUserVisibleWorkflowKind(snap.workflowRun.kind),
    );

    if (isRetriableFailed && snap) {
      attentionItems.push({
        id: n.id,
        kind: "retriable_failed_run",
        title: titleName,
        detail,
        tmdbId: tmdbId ?? snap.title.tmdbId,
        workflowRunId: snap.workflowRun.id,
        actionLabel: "重试",
        suggestedPrompt: `《${titleName}》上次获取失败了，帮我查查失败原因并换个更好的片源`,
        createdAt: n.createdAt,
      });
      continue;
    }

    attentionItems.push({
      id: n.id,
      kind: "transfer_failed",
      title: titleName,
      detail,
      tmdbId,
      workflowRunId: n.workflowRunId?.trim() || null,
      suggestedPrompt: `《${titleName}》上次没有顺利收齐，帮我看看原因并换个更好的片源`,
      createdAt: n.createdAt,
    });
  }

  let modelLabel = "演示模式";
  if (!demo && authed) {
    const settings = getAccountScopedSettings(accountId);
    const resolved = await resolveAgentModelConfig(settings);
    if (resolved.source === "free-preset" || isFreeLlmPreset(resolved)) {
      modelLabel = `内置免费体验（${FREE_LLM_PRESET.modelId.split("/").pop() ?? "免费模型"}）`;
    } else if (resolved.modelId) {
      modelLabel = resolved.modelId;
    } else {
      modelLabel = "未配置模型";
    }
  }

  return {
    accountId,
    messages,
    hasMore,
    nextBeforeCursor,
    recaps,
    memories,
    brainDocs,
    skills,
    drives,
    activeQueueCount: activeRuns.length,
    attentionItems,
    modelLabel,
    compactedCount: thread?.compactedCount ?? 0,
    rollingSummary: thread?.summary?.trim() ? thread.summary.trim() : null,
    isDemo: demo,
  };
}
export { loadCueHistoryData as loadMuseHistoryData };
