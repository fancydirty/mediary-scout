import { createTmdbSearchProvider, type MediaSearchProvider } from "@media-track/workflow";
import { getTmdbAccesses, getAccountScopedSettings, queueCandidateTracking, type DiscoveryEligibilityFailureCode } from "../workflow-runtime";
import { describeAcquisitionReceipt, isRemoteAcquisitionReceipt, type AcquisitionUnavailableCode, type RemoteAcquisitionReceipt } from "../sync/acquisition-router";

export interface AcquireInput {
  query: string;
  type?: "tv" | "movie" | null;
  season?: number | null;
  storageId?: string | null;
  tmdbId?: number | null;
}

export interface AcquireResult {
  status: "requested" | "already_tracked" | "reserved" | "ambiguous" | "not_found" | "unsupported" | RemoteAcquisitionReceipt["status"];
  executor?: { deviceId: string; label: string };
  matched?: { tmdbId: number; title: string; year: number | null; type: "tv" | "movie" };
  candidates?: Array<{ tmdbId: number; title: string; year: number | null; type: "tv" | "movie"; score?: number }>;
  message: string;
  workflowRunId?: string | null;
  trackedSeasonId?: string;
  code?: DiscoveryEligibilityFailureCode | AcquisitionUnavailableCode | "llm_not_configured";
}

function normalizeExactTitle(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/[\s\u3000]+/g, " ").trim().toLowerCase();
}

/**
 * Agent "帮我找 XX" entrypoint: query → TMDB search → unique exact title/originalTitle
 * match → queue, otherwise return top 5 TMDB candidates as `ambiguous` so the calling
 * agent chooses explicitly by `tmdbId`.
 */
export async function acquireMedia(input: AcquireInput, accountId: string): Promise<AcquireResult> {
  if (input.tmdbId) {
    return queueByTmdbId(accountId, input.tmdbId, input.type ?? "tv", input.season, input.storageId);
  }

  const provider = await getTmdbSearchProvider(accountId);
  const results = await provider.searchMedia({ query: input.query });

  if (results.length === 0) {
    return { status: "not_found", message: `TMDB 没搜到「${input.query}」的结果，换个关键词试试。` };
  }

  const filtered = input.type ? results.filter((r) => r.mediaType === input.type) : results;
  if (filtered.length === 0) {
    return {
      status: "not_found",
      message: `没找到类型为 ${input.type} 的「${input.query}」结果。`,
    };
  }

  const queryNorm = normalizeExactTitle(input.query);
  const exactMatches = queryNorm
    ? filtered.filter(
        (result) =>
          normalizeExactTitle(result.title) === queryNorm ||
          normalizeExactTitle(result.originalTitle) === queryNorm,
      )
    : [];

  if (exactMatches.length === 1) {
    const exact = exactMatches[0]!;
    return queueByTmdbId(accountId, exact.tmdbId, exact.mediaType, input.season, input.storageId, {
      title: exact.title,
      year: exact.year,
    });
  }

  return {
    status: "ambiguous",
    message: `「${input.query}」存在多个候选或无唯一精确同名匹配，请确认目标后带 tmdbId 重发请求。`,
    candidates: filtered.slice(0, 5).map((candidate) => ({
      tmdbId: candidate.tmdbId,
      title: candidate.title,
      year: candidate.year,
      type: candidate.mediaType,
    })),
  };
}

async function queueByTmdbId(
  accountId: string,
  tmdbId: number,
  type: "tv" | "movie",
  season: number | null | undefined,
  storageId: string | null | undefined,
  matchedTitle?: { title: string; year: number | null },
): Promise<AcquireResult> {
  // candidateId formats from workflow-runtime.ts parsers:
  //   movie: tmdb_movie_<tmdbId>   (parseMovieCandidateId)
  //   tv:    tmdb_tv_<tmdbId>_s<n> (parseTvCandidateId)
  const candidateId =
    type === "movie" ? `tmdb_movie_${tmdbId}` : `tmdb_tv_${tmdbId}_s${season ?? 1}`;

  const result = matchedTitle ? await queueCandidateTracking(candidateId, storageId ?? undefined, accountId, { title: matchedTitle.title })
    : await queueCandidateTracking(candidateId, storageId ?? undefined, accountId);

  const matched = {
    tmdbId,
    title: matchedTitle?.title ?? "",
    year: matchedTitle?.year ?? null,
    type,
  };

  if (isRemoteAcquisitionReceipt(result)) return { status: result.status, message: describeAcquisitionReceipt(result),
    ...("peer" in result ? { executor: result.peer } : {}) };
  if (result.status === "unsupported") {
    return {
      status: "unsupported", message: result.message, matched,
      ...(result.code ? { code: result.code } : {}),
    };
  }
  if (result.status === "already_tracked") {
    return { status: "already_tracked", message: "已在追踪，后台会继续按缺集状态检查。", matched };
  }
  if (result.status === "queued") {
    return {
      status: "requested",
      message: "已加入后台队列，完成后会通知你。",
      matched,
      workflowRunId: result.workflowRunId,
      trackedSeasonId: result.trackedSeasonId,
    };
  }
  return { status: "requested", message: "获取任务已在运行中，不会重复创建。", matched };
}

async function getTmdbSearchProvider(accountId: string): Promise<MediaSearchProvider> {
  const settings = getAccountScopedSettings(accountId);
  const accesses = await getTmdbAccesses(settings);
  return createTmdbSearchProvider(accesses);
}
