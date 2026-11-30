import {
  FREE_LLM_PRESET,
  getStorageBrand,
  isFreeLlmPreset,
  isRegisteredStorageProvider,
  type MuseMessageRecord,
  type UserMemoryRecord,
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
import { loadMuseBrainDocs, type MuseBrainDocRecord } from "./brain-files";
import type { MuseUIMessage } from "./muse-tools";

export interface MuseRecapItem {
  id: string;
  title: string;
  subtitle: string;
  kind: string;
  posterPath: string | null;
  tmdbId: number | null;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  createdAt: string;
}

export interface MuseDriveOption {
  id: string;
  label: string;
  status: "active" | "frozen";
  frozenReason?: string | null | undefined;
}

export interface MuseAttentionItem {
  id: string;
  kind: "drive_frozen" | "transfer_failed" | "foreign_work_detected";
  title: string;
  detail: string;
  tmdbId?: number | null | undefined;
  suggestedPrompt: string;
  createdAt: string;
}

export interface MuseHistoryPayload {
  accountId: string;
  messages: MuseUIMessage[];
  hasMore: boolean;
  nextBeforeCursor: { createdAt: string; id: string } | null;
  recaps: MuseRecapItem[];
  memories: UserMemoryRecord[];
  brainDocs: MuseBrainDocRecord[];
  drives: MuseDriveOption[];
  activeQueueCount: number;
  attentionItems: MuseAttentionItem[];
  modelLabel: string;
  compactedCount: number;
  rollingSummary: string | null;
  isDemo: boolean;
}

export function recordToMuseUIMessage(rec: MuseMessageRecord): MuseUIMessage {
  let parts: MuseUIMessage["parts"] = [];
  try {
    const parsed: unknown = JSON.parse(rec.partsJson);
    if (Array.isArray(parsed)) {
      parts = parsed as MuseUIMessage["parts"];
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

export async function loadMuseHistoryData(options?: {
  storageId?: string | undefined;
  before?: { createdAt: string; id: string } | undefined;
  limit?: number | undefined;
}): Promise<MuseHistoryPayload> {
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
  const messages = pageRecords.map(recordToMuseUIMessage);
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

  const [notifications, memories, brainDocs, storages, activeRuns, thread] = await Promise.all([
    authed
      ? repo.listNotifications({
          limit: 16,
          accountId,
          since: notificationWindowSince(),
        })
      : Promise.resolve([]),
    authed && repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
    loadMuseBrainDocs(repo, accountId),
    authed ? repo.listConnectedStorages(accountId) : Promise.resolve([]),
    authed ? repo.listActiveWorkflowRuns(scope) : Promise.resolve([]),
    authed && repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
  ]);

  const recaps: MuseRecapItem[] = notifications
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

  const drives: MuseDriveOption[] = storages
    .filter((s) => isRegisteredStorageProvider(s.provider))
    .map((s) => ({
      id: s.id,
      label: s.label?.trim() || getStorageBrand(s.provider).label,
      status: s.status === "frozen" ? "frozen" : "active",
      frozenReason: s.frozenReason ?? null,
    }));

  const attentionItems: MuseAttentionItem[] = [];
  for (const d of drives) {
    if (d.status === "frozen") {
      attentionItems.push({
        id: `drive_${d.id}`,
        kind: "drive_frozen",
        title: `${d.label} 凭证已失效`,
        detail: d.frozenReason?.trim() || "需要前往设置重新扫码登录，绑定后自动恢复找片与播放。",
        suggestedPrompt: `帮我检查一下 ${d.label} 掉线影响了哪些影片，接下来怎么处理？`,
        createdAt: new Date().toISOString(),
      });
    }
  }
  const nowMs = Date.now();
  for (const n of notifications) {
    if (isSpaceAttentionNotice(n, nowMs)) {
      const kind = n.kind === "foreign_work_detected" ? "foreign_work_detected" : "transfer_failed";
      const titleName = n.report?.titleName ?? n.title;
      attentionItems.push({
        id: n.id,
        kind,
        title: titleName,
        detail: n.report?.lines[0] ?? n.body,
        tmdbId: n.report?.tmdbId ?? null,
        suggestedPrompt:
          kind === "foreign_work_detected"
            ? `《${titleName}》检测到疑似误入的其它作品，帮我核查一下来源并决定如何处理`
            : `《${titleName}》上次没有顺利收齐，帮我看看原因并换个更好的片源`,
        createdAt: n.createdAt,
      });
    }
    if (attentionItems.length >= 6) break;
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
    drives,
    activeQueueCount: activeRuns.length,
    attentionItems,
    modelLabel,
    compactedCount: thread?.compactedCount ?? 0,
    rollingSummary: thread?.summary?.trim() ? thread.summary.trim() : null,
    isDemo: demo,
  };
}
