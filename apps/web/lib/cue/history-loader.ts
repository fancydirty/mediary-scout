import {
  MUSE_THREAD_EPOCH_SETTING_KEY,
  getStorageBrand,
  isFreeLlmPreset,
  llmConfigError,
  isQueueClaimableKind,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  type MuseMessageRecord,
  type UserMemoryRecord,
  type WorkflowRepository,
} from "@media-track/workflow";
import { refreshCueHistoryChoices } from "./pick-availability";
import { refreshCueReceipts } from "./preferences";
import { expiredCueApproval } from "./approval-intent";
import { refreshCueSetupLink } from "./source-setup";
import { isSpaceAttentionNotice } from "../cinema-library";
import { isDemoMode } from "../demo-mode";
import { viewerModelLabel } from "../sync/access";
import { sensitiveModelId, readModelStatus } from "../llm-providers";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import { legacyBrainDocs, type CueBrainDocRecord } from "./brain-files";
import { defaultWorkspace, loadCueWorkspace, legacyMemoryRecords, UnsafeLegacyWorkspaceError, type CueWorkspaceFileRecord } from "./cue-workspace";
import type { CueUIMessage } from "./cue-tools";
import {
  buildInclusiveBeforeCursor,
  compareCueMessageCursors,
  readCueSegmentBoundary,
  readCueSegmentMarkers,
  resolveActiveSegmentThreadState,
  type CueSegmentBoundary,
  type CueSegmentMarker,
} from "./slash-commands";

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
  provider?: string | undefined;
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
  canConfigureSources?: boolean;
  accountId: string;
  messages: CueUIMessage[];
  hasMore: boolean;
  nextBeforeCursor: { createdAt: string; id: string } | null;
  recaps: CueRecapItem[];
  workspaceFiles: CueWorkspaceFileRecord[];
  memories: UserMemoryRecord[];
  brainDocs: CueBrainDocRecord[];
  drives: CueDriveOption[];
  activeQueueCount: number;
  attentionItems: CueAttentionItem[];
  modelLabel: string;
  compactedCount: number;
  rollingSummary: string | null;
  isDemo: boolean;
  threadEpoch?: string | null | undefined;
  segmentBoundary?: CueSegmentBoundary | null | undefined;
  segmentMarkers?: CueSegmentMarker[] | undefined;
  hasArchivedSegments?: boolean | undefined;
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
  for (const part of parts) {
    if (part && typeof part === "object" && "state" in part && part.state === "approval-requested" && typeof part.approval?.id === "string" &&
        expiredCueApproval(part.approval.id)) {
      Object.assign(part, { state: "output-denied", approval: { ...part.approval, approved: false, reason: "确认已过期，未执行。" } });
    }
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

export async function resolveCueModelLabel(accountId: string, demo = isDemoMode()): Promise<string> {
  if (demo) return "演示模式";
  if (!accountId || accountId === "acct_unauthenticated") return "未配置模型";
  return await readModelStatus(currentModelLabel(accountId)) ?? "模型状态暂不可用";
}

async function currentModelLabel(accountId: string) {
  const settings = getAccountScopedSettings(accountId);
  const cinema = await settings.getCinemaModel?.();
  if (cinema && !cinema.host) return viewerModelLabel(cinema);
  const resolved = await resolveAgentModelConfig({ ...settings, getCinemaModel: async () => cinema ?? null }, "cue", process.env, false);
  if (!resolved.modelId || llmConfigError(resolved)) return "未配置模型";
  if (sensitiveModelId(resolved.modelId, resolved.baseURL, resolved.apiKey, resolved.customHeaders)) {
    return "模型状态暂不可用";
  }
  if (resolved.source === "free-preset" || isFreeLlmPreset(resolved)) {
    return `内置免费体验（${resolved.modelId}）`;
  }
  return resolved.modelId;
}

export async function loadCueHistoryData(options?: {
  storageId?: string | undefined;
  daily?: boolean;
  allowProxyStreams?: boolean;
  before?: { createdAt: string; id: string } | undefined;
  limit?: number | undefined;
}): Promise<CueHistoryPayload> {
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const demo = isDemoMode();
  const limit = Math.min(100, Math.max(10, options?.limit ?? 50));

  const authed = Boolean(accountId && accountId !== "acct_unauthenticated");
  // Read the epoch before reading any rows so a completed-withdraw epoch can
  // never be attached to a snapshot taken before its deletion.
  const [segmentBoundary, segmentMarkers, threadEpoch] = authed
    ? await Promise.all([
        readCueSegmentBoundary(repo, accountId),
        readCueSegmentMarkers(repo, accountId),
        repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY).catch(() => undefined),
      ])
    : [null, [], undefined];

  // If paginating older history (including expanding archived segments), return lightweight payload
  if (options?.before) {
    let rawRecords =
      authed && repo.listMuseMessages
        ? await repo.listMuseMessages(accountId, {
            limit: limit + 1,
            before: options.before,
          })
        : [];
    if (
      segmentBoundary &&
      options.before.createdAt === segmentBoundary.createdAt &&
      options.before.id === `${segmentBoundary.id}\uffff`
    ) {
      rawRecords = rawRecords.filter((m) => compareCueMessageCursors(m, segmentBoundary) <= 0);
    }
    const hasMore = rawRecords.length > limit;
    const pageRecords = hasMore ? rawRecords.slice(rawRecords.length - limit) : rawRecords;
    const messages = pageRecords.map(recordToCueUIMessage);
    if (authed && !demo) await refreshCueReceipts(repo, accountId, messages);
    if (authed && !demo) await refreshCueHistoryChoices(repo, accountId, messages, options?.allowProxyStreams ?? false);
    const oldest = pageRecords[0];
    const nextBeforeCursor =
      hasMore && oldest ? { createdAt: oldest.createdAt, id: oldest.id } : null;

    return {
      accountId,
      messages,
      hasMore,
      nextBeforeCursor,
      recaps: [],
      workspaceFiles: [],
      memories: [],
      brainDocs: [],
      drives: [],
      activeQueueCount: 0,
      attentionItems: [],
      modelLabel: "",
      compactedCount: 0,
      rollingSummary: null,
      isDemo: demo,
      ...(threadEpoch !== undefined ? { threadEpoch } : {}),
      segmentBoundary,
      segmentMarkers,
      hasArchivedSegments: Boolean(segmentBoundary),
    };
  }

  let hasMore = false;
  let hasArchivedSegments = false;
  let pageRecords: MuseMessageRecord[] = [];
  let nextBeforeCursor: { createdAt: string; id: string } | null = null;

  if (authed && repo.listMuseMessages) {
    if (segmentBoundary) {
      const [afterAll, archivedProbe] = await Promise.all([
        repo.listMuseMessages(accountId, {
          after: { createdAt: segmentBoundary.createdAt, id: segmentBoundary.id },
          limit: 500,
        }),
        repo.listMuseMessages(accountId, {
          before: buildInclusiveBeforeCursor(segmentBoundary),
          limit: 4,
        }),
      ]);
      hasArchivedSegments = archivedProbe.some(
        (m) => compareCueMessageCursors(m, segmentBoundary) <= 0,
      );

      if (afterAll.length === 500) {
        const tail = await repo.listMuseMessages(accountId, { limit: limit + 1 });
        const activeTail = tail.filter((m) => compareCueMessageCursors(m, segmentBoundary) > 0);
        hasMore = activeTail.length > limit || hasArchivedSegments;
        pageRecords =
          activeTail.length > limit ? activeTail.slice(activeTail.length - limit) : activeTail;
        const oldest = pageRecords[0];
        nextBeforeCursor = hasMore
          ? oldest
            ? { createdAt: oldest.createdAt, id: oldest.id }
            : buildInclusiveBeforeCursor(segmentBoundary)
          : null;
      } else if (afterAll.length > limit) {
        hasMore = true;
        pageRecords = afterAll.slice(afterAll.length - limit);
        const oldest = pageRecords[0]!;
        nextBeforeCursor = { createdAt: oldest.createdAt, id: oldest.id };
      } else {
        pageRecords = afterAll;
        hasMore = hasArchivedSegments;
        const oldest = pageRecords[0];
        nextBeforeCursor = hasArchivedSegments
          ? oldest
            ? { createdAt: oldest.createdAt, id: oldest.id }
            : buildInclusiveBeforeCursor(segmentBoundary)
          : null;
      }
    } else {
      const rawRecords = await repo.listMuseMessages(accountId, { limit: limit + 1 });
      hasMore = rawRecords.length > limit;
      pageRecords = hasMore ? rawRecords.slice(rawRecords.length - limit) : rawRecords;
      const oldest = pageRecords[0];
      nextBeforeCursor =
        hasMore && oldest ? { createdAt: oldest.createdAt, id: oldest.id } : null;
    }
  }

  const messages = pageRecords.map(recordToCueUIMessage);
  if (authed && !demo) await refreshCueReceipts(repo, accountId, messages);
  if (authed && !demo) await refreshCueHistoryChoices(repo, accountId, messages, options?.allowProxyStreams ?? false);

  const [storages, canConfigureSources] = await Promise.all([
    authed ? repo.listConnectedStorages(accountId) : [],
    authed && !demo
      ? (await import("../sync/access")).canManageCinema(accountId, repo).catch(() => false) : false,
  ]);
  if (canConfigureSources) {
    await refreshCueSetupLink(repo, accountId, storages.filter(d => !options?.storageId || d.id === options.storageId),
      messages.at(-1)).catch(() => undefined);
  }
  const drives: CueDriveOption[] = storages
    .filter((s) => isRegisteredStorageProvider(s.provider))
    .map((s) => ({
      id: s.id,
      label: s.label?.trim() || getStorageBrand(s.provider).label,
      provider: s.provider,
      status: s.status === "frozen" ? "frozen" : "active",
      frozenReason: typeof s.frozenReason === "string" ? s.frozenReason : null,
    }));

  // The active conversation needs drive choices for old requests, never the private workspace.
  if (options?.daily) {
    return {
      accountId, messages, hasMore, nextBeforeCursor, drives, isDemo: demo, canConfigureSources,
      ...(threadEpoch !== undefined ? { threadEpoch } : {}),
      segmentBoundary, segmentMarkers, hasArchivedSegments,
      workspaceFiles: [], memories: [], brainDocs: [], recaps: [], attentionItems: [],
      activeQueueCount: 0, modelLabel: "", compactedCount: 0, rollingSummary: null,
    };
  }

  const scope = authed ? await getActiveWorkspaceScope(options?.storageId) : { accountId, connectedStorageId: null };

  const [notifications, workspaceFiles, activeRuns, thread] = await Promise.all([
    authed
      ? repo.listNotifications({
          limit: 16,
          accountId,
          since: notificationWindowSince(),
        })
      : Promise.resolve([]),
    loadCueWorkspace(repo, accountId).catch((err) => {
      if (err instanceof UnsafeLegacyWorkspaceError) {
        console.warn(`[cue] unsafe legacy workspace skipped during history load: ${err.message}`);
        return defaultWorkspace();
      }
      throw err;
    }),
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

  const modelLabel = await resolveCueModelLabel(accountId, demo);
  const { effectiveThreadState } = resolveActiveSegmentThreadState(thread, segmentBoundary);

  return {
    accountId,
    messages,
    hasMore,
    nextBeforeCursor,
    recaps,
    workspaceFiles,
    memories: legacyMemoryRecords(workspaceFiles, accountId),
    brainDocs: legacyBrainDocs(workspaceFiles),
    drives,
    canConfigureSources,
    activeQueueCount: activeRuns.length,
    attentionItems,
    modelLabel,
    compactedCount: effectiveThreadState?.compactedCount ?? 0,
    rollingSummary: effectiveThreadState?.summary?.trim()
      ? effectiveThreadState.summary.trim()
      : null,
    isDemo: demo,
    ...(threadEpoch !== undefined ? { threadEpoch } : {}),
    segmentBoundary,
    segmentMarkers,
    hasArchivedSegments,
  };
}
export { loadCueHistoryData as loadMuseHistoryData };
