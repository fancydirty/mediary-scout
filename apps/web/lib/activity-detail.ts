import type {
  AgentStep,
  MediaType,
  TransferStatus,
  WorkflowKind,
  WorkflowRepository,
  WorkflowRunProgress,
  WorkflowStatus,
} from "@media-track/workflow";
import { activeRunLabel, distinctSeasons } from "./activity-season-label";

export type ActivityStageId =
  | "search"
  | "pick"
  | "transfer"
  | "verify"
  | "organize"
  | "mark"
  | "finalize";

export const ACTIVITY_STAGES: ReadonlyArray<{ id: ActivityStageId; label: string }> = [
  { id: "search", label: "搜索" },
  { id: "pick", label: "筛选" },
  { id: "transfer", label: "转存" },
  { id: "verify", label: "核对" },
  { id: "organize", label: "整理" },
  { id: "mark", label: "入库" },
  { id: "finalize", label: "收尾" },
];

const STAGE_ORDER = new Map<ActivityStageId, number>(
  ACTIVITY_STAGES.map((stage, index) => [stage.id, index]),
);

const SENSITIVE_LINK_RE = /\b(?:https?:\/\/|magnet:\?|ed2k:\/\/|thunder:\/\/)\S+/gi;
const MAX_SUMMARY_LEN = 140;

export interface ActivityStageState {
  id: ActivityStageId;
  label: string;
  status: "done" | "active" | "pending" | "failed";
  stepCount: number;
  firstAt: string | null;
  lastAt: string | null;
}

export interface ActivityTimelineStep {
  ordinal: number;
  phase: ActivityStageId;
  toolName: string;
  activity: string;
  summary: string | null;
  apiCalls: number | null;
  at: string;
}

export interface ActivityTransferSummary {
  id: string;
  candidateLabel: string;
  status: TransferStatus;
  message: string;
  fileCount: number;
}

export interface ActivityAuditItem {
  type: string;
  message: string;
}

export interface ActivityRunDetail {
  runId: string;
  kind: WorkflowKind;
  kindLabel: string;
  status: WorkflowStatus;
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  seasonLabel: string | null;
  startedAt: string;
  finishedAt: string | null;
  progress: WorkflowRunProgress | null;
  autoRequeueCount: number;
  nextAttemptAt: string | null;
  episodes: {
    airedTotal: number;
    obtainedCount: number;
    missingCodes: string[];
  };
  stages: ActivityStageState[];
  steps: ActivityTimelineStep[];
  transfers: ActivityTransferSummary[];
  auditEvents: ActivityAuditItem[];
}

export function workflowKindLabel(kind: WorkflowKind): string {
  switch (kind) {
    case "type1_package_init":
    case "type2_init":
    case "movie_init":
      return "首次获取";
    case "type3_monitor":
      return "追更巡检";
    case "replace_request":
      return "用户换源";
    case "staging_recovery":
      return "暂存恢复";
    default:
      return "获取任务";
  }
}

function sanitizeText(raw: string, maxLen = MAX_SUMMARY_LEN): string {
  const cleaned = raw.replace(SENSITIVE_LINK_RE, "[链接已隐藏]").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isStageId(value: string | undefined): value is ActivityStageId {
  return value !== undefined && STAGE_ORDER.has(value as ActivityStageId);
}

/**
 * Extract a concise, user-readable, non-secret summary from a persisted AgentStep's
 * args for display in the activity timeline. Never exposes raw URLs, tokens, or
 * internal storage fileIds.
 */
export function summarizeStepArgs(toolName: string, args: Record<string, unknown> = {}): string | null {
  if (args["_truncated"] === true) {
    return null;
  }
  switch (toolName) {
    case "searchResources": {
      const keyword = sanitizeText(asString(args["keyword"]), 80);
      return keyword ? `关键词：${keyword}` : null;
    }
    case "viewResourceSnapshot":
    case "viewSubtitleSnapshot":
    case "inspectStaging":
    case "inspectTargetDir":
    case "discardStaging":
    case "flattenMovie":
    case "finish":
      return null;
    case "readSkill": {
      const section = sanitizeText(asString(args["section"]), 40);
      return section ? `章节：${section}` : null;
    }
    case "readMemory": {
      const name = sanitizeText(asString(args["name"]), 60);
      return name ? `记忆：${name}` : null;
    }
    case "transferCandidate": {
      const cid = sanitizeText(asString(args["candidateId"]), 32);
      const fallbackReason = sanitizeText(asString(args["fallbackReason"]), 80);
      const parts: string[] = [];
      if (cid) parts.push(`候选 ${cid}`);
      if (fallbackReason) parts.push(`回退：${fallbackReason}`);
      return parts.length > 0 ? parts.join(" · ") : null;
    }
    case "transferUntilLanded": {
      const ids = asArray(args["candidateIds"]);
      return ids.length > 0 ? `候选列表 ${ids.length} 个` : null;
    }
    case "moveToSeason": {
      const moves = asArray(args["moves"]);
      if (moves.length === 0) return null;
      const seasons = new Set<number>();
      let fileCount = 0;
      for (const entry of moves) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as { season?: unknown; fileIds?: unknown };
        if (typeof record.season === "number" && Number.isFinite(record.season)) {
          seasons.add(record.season);
        }
        if (Array.isArray(record.fileIds)) {
          fileCount += record.fileIds.length;
        }
      }
      const seasonList = [...seasons].sort((a, b) => a - b);
      const seasonText =
        seasonList.length === 0
          ? ""
          : seasonList.length === 1
            ? `第 ${seasonList[0]} 季`
            : `第 ${seasonList.join("/")} 季`;
      const parts = [seasonText, fileCount > 0 ? `${fileCount} 个文件` : ""].filter(Boolean);
      return parts.length > 0 ? parts.join(" · ") : null;
    }
    case "markObtained": {
      const codes = asArray(args["codes"])
        .map((c) => asString(c))
        .filter(Boolean);
      if (codes.length === 0 || (codes.length === 1 && codes[0] === "MOVIE")) {
        return null;
      }
      if (codes.length <= 6) {
        return codes.join(", ");
      }
      return `共 ${codes.length} 集（${codes[0]}–${codes[codes.length - 1]}）`;
    }
    case "transferSubtitle": {
      const cid = args["candidateId"];
      return typeof cid === "number" && Number.isFinite(cid) ? `字幕包 #${cid}` : null;
    }
    case "deleteFiles": {
      const fileIds = asArray(args["fileIds"]);
      return fileIds.length > 0 ? `清理 ${fileIds.length} 个文件` : null;
    }
    case "rejectCurrentSource": {
      const groups = asArray(args["groups"]);
      if (groups.length === 0) return null;
      return `标记 ${groups.length} 组旧源`;
    }
    case "reportReplacement": {
      const results = asArray(args["results"]);
      if (results.length === 0) return null;
      let replaced = 0;
      let notFound = 0;
      for (const item of results) {
        if (!item || typeof item !== "object") continue;
        const outcome = (item as { outcome?: unknown }).outcome;
        if (outcome === "replaced") replaced += 1;
        else if (outcome === "not_found") notFound += 1;
      }
      const parts: string[] = [];
      if (replaced > 0) parts.push(`已换 ${replaced}`);
      if (notFound > 0) parts.push(`未找到 ${notFound}`);
      return parts.length > 0 ? parts.join(" · ") : null;
    }
    case "reportNoCoverage": {
      const reason = sanitizeText(asString(args["reason"]), 90);
      return reason || null;
    }
    default:
      return null;
  }
}

export function deriveActivityStages(input: {
  steps: readonly AgentStep[];
  runStatus: WorkflowStatus;
  currentPhase?: string;
}): ActivityStageState[] {
  const stats = new Map<
    ActivityStageId,
    { count: number; firstAt: string | null; lastAt: string | null }
  >();
  for (const stage of ACTIVITY_STAGES) {
    stats.set(stage.id, { count: 0, firstAt: null, lastAt: null });
  }

  let highestIndex = -1;
  let lastStepPhase: ActivityStageId | undefined;
  for (const step of input.steps) {
    if (!isStageId(step.phase)) continue;
    const entry = stats.get(step.phase)!;
    entry.count += 1;
    if (entry.firstAt === null) entry.firstAt = step.at;
    entry.lastAt = step.at;
    const idx = STAGE_ORDER.get(step.phase)!;
    if (idx > highestIndex) highestIndex = idx;
    lastStepPhase = step.phase;
  }

  if (input.runStatus === "queued") {
    return ACTIVITY_STAGES.map((stage) => ({
      id: stage.id,
      label: stage.label,
      status: "pending",
      stepCount: 0,
      firstAt: null,
      lastAt: null,
    }));
  }

  const progressPhase = isStageId(input.currentPhase) ? input.currentPhase : undefined;
  const activePhase = progressPhase ?? lastStepPhase;
  const activeIndex = activePhase ? STAGE_ORDER.get(activePhase)! : -1;
  const anchorIndex = Math.max(highestIndex, activeIndex);

  return ACTIVITY_STAGES.map((stage, index) => {
    const stat = stats.get(stage.id)!;
    let status: ActivityStageState["status"] = "pending";
    if (input.runStatus === "running") {
      if (activePhase && index === STAGE_ORDER.get(activePhase)!) {
        status = "active";
      } else if (stat.count > 0 || (anchorIndex >= 0 && index < anchorIndex)) {
        status = "done";
      }
    } else if (input.runStatus === "failed") {
      const failIndex = lastStepPhase ? STAGE_ORDER.get(lastStepPhase)! : anchorIndex;
      if (failIndex >= 0 && index === failIndex) {
        status = "failed";
      } else if (stat.count > 0 || (failIndex >= 0 && index < failIndex)) {
        status = "done";
      }
    } else {
      // Terminal non-failed states: succeeded / partial / no_coverage
      if (stat.count > 0 || (anchorIndex >= 0 && index <= anchorIndex)) {
        status = "done";
      }
    }
    return {
      id: stage.id,
      label: stage.label,
      status,
      stepCount: stat.count,
      firstAt: stat.firstAt,
      lastAt: stat.lastAt,
    };
  });
}

/**
 * Load the full, scope-isolated activity detail for a single workflow run.
 * Returns null if the run does not exist or belongs to another account/drive.
 */
export async function getActivityRunDetail(input: {
  repository: Pick<WorkflowRepository, "getWorkflowRunSnapshot" | "listAgentSteps">;
  runId: string;
  accountId?: string;
  connectedStorageId?: string | null;
}): Promise<ActivityRunDetail | null> {
  const scope =
    input.accountId === undefined
      ? undefined
      : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null };
  const snapshot = await input.repository.getWorkflowRunSnapshot(input.runId, scope);
  if (!snapshot) {
    return null;
  }
  const rawSteps = await input.repository.listAgentSteps(input.runId, scope);

  const titleLevel = snapshot.workflowRun.kind === "replace_request";
  const seasonNumbers = titleLevel ? [] : distinctSeasons(snapshot.episodes);
  const seasonLabel =
    activeRunLabel({
      kind: snapshot.workflowRun.kind,
      type: snapshot.title.type,
      seasonNumber: titleLevel ? null : snapshot.season.seasonNumber ?? null,
      seasonNumbers,
    }) || null;

  const airedEpisodes = snapshot.episodes.filter((ep) => ep.airStatus === "aired");
  const obtainedCount = airedEpisodes.filter((ep) => ep.obtained).length;
  const missingCodes = titleLevel
    ? []
    : airedEpisodes
        .filter((ep) => !ep.obtained)
        .map((ep) => ep.episodeCode)
        .slice(0, 24);

  const candidateTitleById = new Map<string, string>();
  for (const snap of snapshot.resourceSnapshots) {
    for (const candidate of snap.candidates) {
      candidateTitleById.set(candidate.id, candidate.title);
    }
  }

  const steps: ActivityTimelineStep[] = rawSteps.map((step) => {
    const phase = isStageId(step.phase) ? step.phase : "search";
    return {
      ordinal: step.ordinal,
      phase,
      toolName: step.toolName,
      activity: step.activity,
      summary: summarizeStepArgs(step.toolName, step.args),
      apiCalls: typeof step.apiCalls === "number" ? step.apiCalls : null,
      at: step.at,
    };
  });

  const transfers: ActivityTransferSummary[] = snapshot.transferAttempts.map((attempt) => {
    const knownTitle = candidateTitleById.get(attempt.candidateId);
    const candidateLabel = knownTitle
      ? sanitizeText(knownTitle, 90)
      : attempt.candidateId.startsWith("subtitle:")
        ? `外挂字幕 ${sanitizeText(attempt.candidateId.slice("subtitle:".length), 60)}`
        : `候选 ${sanitizeText(attempt.candidateId, 40)}`;
    return {
      id: attempt.id,
      candidateLabel,
      status: attempt.status,
      message: sanitizeText(attempt.providerMessage || "", 120),
      fileCount: attempt.materializedFileIds.length,
    };
  });

  const auditEvents: ActivityAuditItem[] = snapshot.workflowRun.auditEvents.map((ev) => ({
    type: ev.type,
    message: sanitizeText(ev.message, 160),
  }));

  return {
    runId: snapshot.workflowRun.id,
    kind: snapshot.workflowRun.kind,
    kindLabel: workflowKindLabel(snapshot.workflowRun.kind),
    status: snapshot.workflowRun.status,
    tmdbId: snapshot.title.tmdbId,
    mediaType: snapshot.title.type,
    title: snapshot.title.title,
    seasonLabel,
    startedAt: snapshot.workflowRun.startedAt,
    finishedAt: snapshot.workflowRun.finishedAt,
    progress: snapshot.workflowRun.progress ?? null,
    autoRequeueCount: snapshot.workflowRun.autoRequeueCount ?? 0,
    nextAttemptAt: snapshot.workflowRun.nextAttemptAt ?? null,
    episodes: {
      airedTotal: airedEpisodes.length,
      obtainedCount,
      missingCodes,
    },
    stages: deriveActivityStages({
      steps: rawSteps,
      runStatus: snapshot.workflowRun.status,
      ...(snapshot.workflowRun.progress?.phase ? { currentPhase: snapshot.workflowRun.progress.phase } : {}),
    }),
    steps,
    transfers,
    auditEvents,
  };
}
