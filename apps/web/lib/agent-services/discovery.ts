import { WorkspaceNotFoundError, type SearchCandidateCard } from "@media-track/workflow";
import { acquireMedia, type AcquireResult } from "../agent-api/acquire";
import { getSearchView } from "../search-page";
import { queueRemainingSeasons, queueSeasonTracking } from "../title-hub";
import {
  acquireLlmPreflightError,
  getForeignWorkReview,
  importForeignWorkFiles,
  isUpdateInProgress,
  queueCandidateSeries,
  queueCandidateTracking,
  reserveCandidate,
  resolveQueueStorage,
  UpdateInProgressError,
  type ForeignWorkFinding,
} from "../workflow-runtime";
import {
  assertWritable,
  fail,
  isWorkspaceNotFoundError,
  normalizeAcquisitionMediaType,
  normalizeStorageIdParam,
  ok,
  parsePositiveIntId,
  type ServiceResult,
} from "./types";

export interface SearchMediaInput {
  query: string;
  mediaType?: "movie" | "tv" | "anime" | "all";
  storageId?: string;
  limit?: number;
}

export interface SearchMediaResult {
  query: string;
  state: "empty" | "ready" | "provider_error";
  cacheStatus: "none" | "hit" | "miss";
  interpretedQuery: string | null;
  providerError: string | null;
  totalCandidates: number;
  candidates: SearchCandidateCard[];
}

export async function searchMediaService(
  accountId: string,
  input: SearchMediaInput,
): Promise<ServiceResult<SearchMediaResult>> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || query.length > 200) {
    return fail("VALIDATION_ERROR", "query 必须为 1 到 200 个字符。");
  }
  const normalizedType =
    input.mediaType && input.mediaType !== "all"
      ? normalizeAcquisitionMediaType(input.mediaType)
      : undefined;
  if (input.mediaType !== undefined && input.mediaType !== "all" && !normalizedType) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv、anime 或 all。");
  }
  const storageId = normalizeStorageIdParam(input.storageId);
  const rawLimit = input.limit ?? 6;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.min(10, Math.max(1, Math.trunc(rawLimit)))
      : 6;

  try {
    const view = await getSearchView(query, storageId, accountId);
    const filtered = normalizedType
      ? view.candidates.filter((candidate) => candidate.mediaType === normalizedType)
      : view.candidates;
    const candidates = filtered.slice(0, limit);
    const summary =
      view.state === "provider_error"
        ? `搜索「${query}」失败：${view.providerError ?? "元数据服务暂时不可用"}`
        : candidates.length === 0
          ? `未找到与「${query}」匹配的影视作品。`
          : `为「${query}」找到 ${filtered.length} 个匹配项（返回前 ${candidates.length} 个）。`;
    return ok(
      {
        query: view.query,
        state: view.state,
        cacheStatus: view.cacheStatus,
        interpretedQuery: view.interpretedQuery ?? null,
        providerError: view.providerError ?? null,
        totalCandidates: filtered.length,
        candidates,
      },
      summary,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `搜索失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export type AcquireMode = "auto" | "movie" | "season" | "remaining" | "series" | "reserve";

export interface AcquireMediaServiceInput {
  mode?: AcquireMode;
  query?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  season?: number;
  storageId?: string;
}

export interface AcquireMediaServiceResult {
  mode: AcquireMode;
  status: "requested" | "already_tracked" | "reserved" | "already_running";
  message: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv";
  workflowRunId?: string | null;
  trackedSeasonId?: string;
  matched?: AcquireResult["matched"];
}

function mapQueueStatus(
  status: "queued" | "already_running" | "already_tracked" | "reserved",
): AcquireMediaServiceResult["status"] {
  if (status === "queued") return "requested";
  return status;
}

export async function acquireMediaService(
  accountId: string,
  input: AcquireMediaServiceInput,
): Promise<ServiceResult<AcquireMediaServiceResult>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const mode: AcquireMode = input.mode ?? "auto";
  if (!["auto", "movie", "season", "remaining", "series", "reserve"].includes(mode)) {
    return fail("VALIDATION_ERROR", `不支持的获取模式：${String(input.mode)}`);
  }

  const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
  if (input.mediaType !== undefined && !normalizedType) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }

  const query = typeof input.query === "string" ? input.query.trim() : "";
  const tmdbId = input.tmdbId !== undefined ? parsePositiveIntId(input.tmdbId) : undefined;
  if (input.tmdbId !== undefined && !tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  const storageId = normalizeStorageIdParam(input.storageId);

  if (input.season !== undefined) {
    if (typeof input.season !== "number" || !Number.isSafeInteger(input.season) || input.season < 1) {
      return fail("VALIDATION_ERROR", "season 必须是大于等于 1 的整数。");
    }
  }

  // LLM preflight check for all active acquisition modes (reserve tracks without running LLM).
  if (mode !== "reserve") {
    const llmError = await acquireLlmPreflightError(accountId);
    if (llmError) {
      return fail("LLM_NOT_CONFIGURED", llmError, {
        remediation: "请在设置中补全 AI 模型的 Base URL 与 Model ID，或切回出厂免费模型。",
      });
    }
  }

  // Validate target drive upfront so frozen/unknown drives return exact error codes.
  const workspace = await resolveQueueStorage(accountId, storageId);
  if (workspace.unknown) {
    return fail("NOT_FOUND", "指定的网盘工作区不存在或当前账户无权访问。");
  }
  if (workspace.frozen) {
    return fail(
      "DRIVE_FROZEN",
      `网盘已掉线冻结（${workspace.provider ?? "unknown"}），请重新扫码绑定后再${mode === "reserve" ? "预定" : "获取"}。`,
      { remediation: "请到设置 → 网盘连接重新绑定该网盘。" },
    );
  }

  try {
    if (mode === "auto") {
      if (!tmdbId && !query) {
        return fail("VALIDATION_ERROR", "mode=auto 时至少需要提供 query 或 tmdbId。");
      }
      const result = await acquireMedia(
        {
          query,
          type: normalizedType ?? null,
          season: input.season ?? null,
          storageId: storageId ?? null,
          tmdbId: tmdbId ?? null,
        },
        accountId,
      );
      if (result.status === "ambiguous") {
        return fail("AMBIGUOUS_MATCH", result.message, {
          remediation: "请向用户展示候选列表，确认后携带 tmdbId 和 mediaType 重新调用。",
          details: { candidates: (result.candidates ?? []).slice(0, 5) },
        });
      }
      if (result.status === "not_found") {
        return fail("NOT_FOUND", result.message);
      }
      if (result.status === "unsupported") {
        return fail("VALIDATION_ERROR", result.message);
      }
      return ok(
        {
          mode,
          status: result.status,
          message: result.message,
          ...(result.matched ? { matched: result.matched, tmdbId: result.matched.tmdbId, mediaType: result.matched.type } : {}),
          ...(result.workflowRunId !== undefined ? { workflowRunId: result.workflowRunId } : {}),
          ...(result.trackedSeasonId ? { trackedSeasonId: result.trackedSeasonId } : {}),
        },
        result.message,
      );
    }

    if (!tmdbId) {
      return fail("VALIDATION_ERROR", `mode=${mode} 需要提供正整数 tmdbId。`);
    }

    if (mode === "movie") {
      const req = await queueCandidateTracking(`tmdb_movie_${tmdbId}`, storageId, accountId);
      if (req.status === "unsupported") {
        return fail("VALIDATION_ERROR", req.message);
      }
      const status = mapQueueStatus(req.status);
      const message =
        status === "already_tracked"
          ? "该电影已在追踪中。"
          : status === "already_running"
            ? "该电影获取任务已在运行中。"
            : "已将电影加入后台获取队列。";
      return ok(
        {
          mode,
          status,
          message,
          tmdbId,
          mediaType: "movie",
          workflowRunId: req.workflowRunId,
          trackedSeasonId: req.trackedSeasonId,
        },
        message,
      );
    }

    if (mode === "reserve") {
      const req = await reserveCandidate(`tmdb_movie_${tmdbId}`, storageId, accountId);
      if (req.status === "unsupported") {
        return fail("VALIDATION_ERROR", req.message);
      }
      const status = mapQueueStatus(req.status);
      const message =
        status === "already_tracked"
          ? "该电影已在追踪中。"
          : status === "already_running"
            ? "该电影获取任务已在运行中。"
            : "已预定未上映电影，上映后将自动获取并通知你。";
      return ok(
        {
          mode,
          status,
          message,
          tmdbId,
          mediaType: "movie",
          trackedSeasonId: req.trackedSeasonId,
        },
        message,
      );
    }

    if (mode === "season") {
      const seasonNumber = input.season ?? 1;
      const req = await queueSeasonTracking(tmdbId, seasonNumber, storageId, accountId);
      if (req.status === "unsupported") {
        return fail("VALIDATION_ERROR", req.message);
      }
      const status = mapQueueStatus(req.status);
      const message =
        status === "already_tracked"
          ? `第 ${seasonNumber} 季已在追踪中。`
          : status === "already_running"
            ? `第 ${seasonNumber} 季获取任务已在运行中。`
            : `第 ${seasonNumber} 季已加入后台获取队列。`;
      return ok(
        {
          mode,
          status,
          message,
          tmdbId,
          mediaType: "tv",
          workflowRunId: req.workflowRunId,
          trackedSeasonId: req.trackedSeasonId,
        },
        message,
      );
    }

    if (mode === "remaining") {
      const req = await queueRemainingSeasons(tmdbId, storageId, accountId);
      if (req.status === "unsupported") {
        return fail("VALIDATION_ERROR", req.message);
      }
      const status = mapQueueStatus(req.status);
      const message =
        status === "already_tracked"
          ? "所有季均已在追踪中。"
          : status === "already_running"
            ? "获取任务已在运行中。"
            : "剩余未追踪季已加入后台获取队列。";
      return ok(
        {
          mode,
          status,
          message,
          tmdbId,
          mediaType: "tv",
          workflowRunId: req.workflowRunId,
          trackedSeasonId: req.trackedSeasonId,
        },
        message,
      );
    }

    // mode === "series"
    const req = await queueCandidateSeries(`tmdb_tv_${tmdbId}_s1`, storageId, accountId);
    if (req.status === "unsupported") {
      return fail("VALIDATION_ERROR", req.message);
    }
    const status = mapQueueStatus(req.status);
    const message =
      status === "already_tracked"
        ? "全剧已在追踪中。"
        : status === "already_running"
          ? "全剧获取任务已在运行中。"
          : "全剧获取已加入后台队列。";
    return ok(
      {
        mode,
        status,
        message,
        tmdbId,
        mediaType: "tv",
        workflowRunId: req.workflowRunId,
        trackedSeasonId: req.trackedSeasonId,
      },
      message,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `加入获取队列失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface ImportForeignWorkInput {
  workflowRunId: string;
  providerFileIds: string[];
  movieTitle: string;
  year: number;
}

export interface ImportForeignWorkResult {
  workflowRunId: string;
  movieTitle: string;
  year: number;
  movieDirectoryId: string;
  movedFileIds: string[];
  findingsCount: number;
}

export async function importForeignWorkService(
  accountId: string,
  input: ImportForeignWorkInput,
): Promise<ServiceResult<ImportForeignWorkResult>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  const workflowRunId = typeof input.workflowRunId === "string" ? input.workflowRunId.trim() : "";
  const movieTitle = typeof input.movieTitle === "string" ? input.movieTitle.trim() : "";
  const year = Number(input.year);
  if (!workflowRunId) {
    return fail("VALIDATION_ERROR", "workflowRunId 不能为空。");
  }
  if (!movieTitle || !Number.isInteger(year) || year < 1880 || year > 2100) {
    return fail("VALIDATION_ERROR", "请填写有效的电影名称与年份（1880-2100）。");
  }
  if (!Array.isArray(input.providerFileIds) || input.providerFileIds.length === 0) {
    return fail("VALIDATION_ERROR", "providerFileIds 不能为空。");
  }
  const cleanIds = [...new Set(input.providerFileIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
  if (cleanIds.length === 0) {
    return fail("VALIDATION_ERROR", "没有有效的 providerFileIds。");
  }

  if (isUpdateInProgress()) {
    return fail("IN_FLIGHT_CONFLICT", "系统正在更新，更新完成后再入库。");
  }

  const review = await getForeignWorkReview(workflowRunId, accountId);
  if (!review) {
    return fail("NOT_FOUND", `未找到运行记录：${workflowRunId}`);
  }
  if (review.findings.length === 0) {
    return fail("NOT_FOUND", "该运行记录没有检测到待确认的异片文件。");
  }
  const knownFileIds = new Set(
    review.findings.flatMap((finding: ForeignWorkFinding) => finding.files.map((f) => f.providerFileId)),
  );
  const unknownIds = cleanIds.filter((id) => !knownFileIds.has(id));
  if (unknownIds.length > 0) {
    return fail("VALIDATION_ERROR", `以下文件 ID 不属于该运行记录的异片发现：${unknownIds.join(", ")}`);
  }

  try {
    const imported = await importForeignWorkFiles(
      {
        providerFileIds: cleanIds,
        movieTitle,
        year,
      },
      accountId,
    );
    return ok(
      {
        workflowRunId,
        movieTitle,
        year,
        movieDirectoryId: imported.movieDirectoryId,
        movedFileIds: imported.movedFileIds,
        findingsCount: review.findings.length,
      },
      `已将 ${imported.movedFileIds.length} 个异片文件入库到「${movieTitle} (${year})」。`,
    );
  } catch (error) {
    if (error instanceof UpdateInProgressError) {
      return fail("IN_FLIGHT_CONFLICT", "系统正在更新，更新完成后再入库。");
    }
    return fail("INTERNAL_ERROR", `异片入库失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
