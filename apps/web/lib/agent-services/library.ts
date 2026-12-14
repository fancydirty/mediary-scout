import {
  userMessageDrive,
  WorkspaceNotFoundError,
  type EpisodeSource,
  type MediaType,
  type RejectedResource,
} from "@media-track/workflow";
import { driveLabelerFor, listMemoriesForUi, toMemoryItem, type MemoryItem } from "../agent-memory-server";
import { serializeLocalSubtitle, type LocalSubtitleClientItem } from "../subtitle-api-auth";
import { getDetailView, type DetailView } from "../title-hub";
import { readTitleMessages, resolveMessageWorks, type TitleMessages } from "../user-message-server";
import {
  getActiveWorkspaceScope,
  getDailySweepTimes,
  getWorkflowRepository,
  untrackTrackedTitle,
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

const MAX_MISSING_CODES_PER_SEASON = 12;

export type LibraryFilter = "all" | "missing" | "airing" | "pending_replace" | "complete";

export interface ListLibraryInput {
  storageId?: string;
  filter?: LibraryFilter;
  query?: string;
  limit?: number;
}

export interface LibrarySeasonSummary {
  trackedSeasonId: string;
  seasonNumber: number;
  status: "active" | "completed";
  totalEpisodes: number;
  latestAiredEpisode: number;
  obtainedCount: number;
  missingCount: number;
  missingCodes: string[];
  connectedStorageId: string | null;
}

export interface LibraryTitleEntry {
  tmdbId: number;
  titleKey: string;
  title: string;
  originalTitle: string;
  year: number;
  type: MediaType;
  pendingReplacementCount: number;
  seasons: LibrarySeasonSummary[];
}

export interface ListLibraryResult {
  total: number;
  count: number;
  filter: LibraryFilter;
  items: LibraryTitleEntry[];
  storages: Array<{ id: string; provider: string; label: string | null; status: "active" | "frozen" }>;
}

export async function listLibraryService(
  accountId: string,
  input: ListLibraryInput = {},
): Promise<ServiceResult<ListLibraryResult>> {
  const filter: LibraryFilter = input.filter ?? "all";
  if (!["all", "missing", "airing", "pending_replace", "complete"].includes(filter)) {
    return fail("VALIDATION_ERROR", `不支持的过滤条件：${String(input.filter)}`);
  }
  const storageId = normalizeStorageIdParam(input.storageId);
  const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
  const rawLimit = input.limit ?? 30;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
      : 30;

  try {
    const repo = getWorkflowRepository();
    const scope = await getActiveWorkspaceScope(storageId, accountId);
    const [states, storages, pendingWorks] = await Promise.all([
      repo.listTrackedSeasonStates(scope),
      repo.listConnectedStorages(accountId),
      repo.listWorksWithPendingReplacements(),
    ]);

    const scopedPendingWorks = pendingWorks.filter(
      (work) =>
        work.accountId === accountId &&
        (scope.connectedStorageId === null || work.drive === userMessageDrive(scope.connectedStorageId)),
    );
    const pendingCountsByTitleKey = new Map<string, number>();
    if (scopedPendingWorks.length > 0) {
      const pendingLists = await Promise.all(
        scopedPendingWorks.map((work) => repo.listPendingReplacements(work)),
      );
      for (let i = 0; i < scopedPendingWorks.length; i += 1) {
        const titleKey = scopedPendingWorks[i]!.titleKey;
        const count = pendingLists[i]?.length ?? 0;
        pendingCountsByTitleKey.set(titleKey, (pendingCountsByTitleKey.get(titleKey) ?? 0) + count);
      }
    }

    const byTitle = new Map<string, LibraryTitleEntry>();
    for (const state of states) {
      const airedMissing = state.episodes.filter(
        (episode) => episode.airStatus === "aired" && !episode.obtained,
      );
      const seasonSummary: LibrarySeasonSummary = {
        trackedSeasonId: state.season.id,
        seasonNumber: state.season.seasonNumber,
        status: state.season.status,
        totalEpisodes: state.season.totalEpisodes,
        latestAiredEpisode: state.season.latestAiredEpisode,
        obtainedCount: state.episodes.filter((episode) => episode.obtained).length,
        missingCount: airedMissing.length,
        missingCodes: airedMissing.slice(0, MAX_MISSING_CODES_PER_SEASON).map((ep) => ep.episodeCode),
        connectedStorageId: state.connectedStorageId ?? null,
      };
      const existing = byTitle.get(state.title.id);
      if (existing) {
        existing.seasons.push(seasonSummary);
      } else {
        byTitle.set(state.title.id, {
          tmdbId: state.title.tmdbId,
          titleKey: state.title.id,
          title: state.title.title,
          originalTitle: state.title.originalTitle,
          year: state.title.year,
          type: state.title.type,
          pendingReplacementCount: pendingCountsByTitleKey.get(state.title.id) ?? 0,
          seasons: [seasonSummary],
        });
      }
    }

    let entries = [...byTitle.values()].map((entry) => ({
      ...entry,
      seasons: [...entry.seasons].sort((a, b) => a.seasonNumber - b.seasonNumber),
    }));

    if (query) {
      entries = entries.filter(
        (entry) =>
          entry.title.toLowerCase().includes(query) ||
          entry.originalTitle.toLowerCase().includes(query) ||
          String(entry.tmdbId) === query,
      );
    }

    if (filter === "missing") {
      entries = entries.filter((entry) => entry.seasons.some((s) => s.missingCount > 0));
    } else if (filter === "airing") {
      entries = entries.filter((entry) => entry.seasons.some((s) => s.status === "active"));
    } else if (filter === "pending_replace") {
      entries = entries.filter((entry) => entry.pendingReplacementCount > 0);
    } else if (filter === "complete") {
      entries = entries.filter(
        (entry) =>
          entry.seasons.length > 0 &&
          entry.seasons.every((s) => s.status === "completed" && s.missingCount === 0),
      );
    }

    entries.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    const total = entries.length;
    const items = entries.slice(0, limit);

    return ok(
      {
        total,
        count: items.length,
        filter,
        items,
        storages: storages.map((s) => ({
          id: s.id,
          provider: s.provider,
          label: s.label,
          status: s.status,
        })),
      },
      `媒体库共 ${total} 部匹配作品（当前返回 ${items.length} 部）。`,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `读取媒体库失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface InspectTitleInput {
  tmdbId: number;
  mediaType: MediaType;
  storageId?: string;
}

export interface InspectTitleResult {
  tmdbId: number;
  mediaType: MediaType;
  detail: DetailView | null;
  messages: TitleMessages | null;
  rejectedResources: RejectedResource[];
  subtitles: LocalSubtitleClientItem[];
  episodeSources: EpisodeSource[];
  memories: MemoryItem[];
}

export async function inspectTitleService(
  accountId: string,
  input: InspectTitleInput,
): Promise<ServiceResult<InspectTitleResult>> {
  const tmdbId = parsePositiveIntId(input.tmdbId);
  if (!tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  const normalizedType = normalizeAcquisitionMediaType(input.mediaType);
  if (!normalizedType) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }
  const storageId = normalizeStorageIdParam(input.storageId);

  try {
    const repo = getWorkflowRepository();
    const scope = await getActiveWorkspaceScope(storageId, accountId);
    const trackedStates = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null })).filter(
      (state) =>
        state.title.tmdbId === tmdbId &&
        (state.title.type === "movie") === (normalizedType === "movie"),
    );

    const detail = await getDetailView(tmdbId, storageId, input.mediaType, { accountId });
    const canonicalSubtitleType: MediaType =
      trackedStates[0]?.title.type ??
      (detail?.kind === "tv" && detail.mediaType === "anime" ? "anime" : input.mediaType);

    const titleKey = normalizedType === "movie" ? `tmdb_movie_${tmdbId}` : `tmdb_tv_${tmdbId}`;
    const [messages, rejectedResources, works, subtitleRows, rawMemories, driveLabel] = await Promise.all([
      readTitleMessages({
        repo,
        scope: async () => scope,
        tmdbId,
        mediaType: normalizedType,
        sweepTimes: () => getDailySweepTimes(repo),
      }),
      repo.listRejectedResources({ accountId, titleKey }),
      resolveMessageWorks({ repo, scope, tmdbId, mediaType: normalizedType }),
      repo.listLocalSubtitles
        ? repo.listLocalSubtitles({ accountId, tmdbId, mediaType: canonicalSubtitleType })
        : Promise.resolve([]),
      listMemoriesForUi(repo, accountId, { scope: "title", mediaType: normalizedType, tmdbId }),
      driveLabelerFor(repo, accountId),
    ]);

    const episodeSources =
      works.length > 0
        ? (await Promise.all(works.map((work) => repo.listEpisodeSources(work)))).flat()
        : [];
    const subtitles = subtitleRows.map(serializeLocalSubtitle);
    const memories = rawMemories.map((m) => toMemoryItem(m, driveLabel));

    if (
      !detail &&
      !messages &&
      rejectedResources.length === 0 &&
      subtitles.length === 0 &&
      episodeSources.length === 0 &&
      memories.length === 0
    ) {
      return fail("NOT_FOUND", `未找到 TMDB ${input.mediaType} #${tmdbId} 的详情或追踪记录。`);
    }

    const titleName = detail?.title ?? trackedStates[0]?.title.title ?? `TMDB #${tmdbId}`;
    return ok(
      {
        tmdbId,
        mediaType: canonicalSubtitleType,
        detail,
        messages,
        rejectedResources,
        subtitles,
        episodeSources,
        memories,
      },
      `已读取「${titleName}」（${canonicalSubtitleType}）详情、留言、字幕与片源记录。`,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `读取作品详情失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface UntrackTitleInput {
  tmdbId: number;
  mediaType: MediaType;
  seasonNumber?: number;
  storageId?: string;
  confirm: boolean;
}

export interface UntrackTitleResult {
  tmdbId: number;
  mediaKind: "movie" | "tv";
  seasonNumber: number | null;
  removedSeasons: number;
}

export async function untrackTitleService(
  accountId: string,
  input: UntrackTitleInput,
): Promise<ServiceResult<UntrackTitleResult>> {
  const writable = assertWritable();
  if (!writable.ok) return writable;

  if (input.confirm !== true) {
    return fail(
      "CONFIRMATION_REQUIRED",
      "取消追踪需要明确确认（confirm: true）。此操作仅移除追踪记录，不会删除网盘文件。",
      { remediation: "请先向用户确认后传 confirm: true 重试。" },
    );
  }

  const tmdbId = parsePositiveIntId(input.tmdbId);
  if (!tmdbId) {
    return fail("VALIDATION_ERROR", "tmdbId 必须是正整数。");
  }
  const mediaKind = normalizeAcquisitionMediaType(input.mediaType);
  if (!mediaKind) {
    return fail("VALIDATION_ERROR", "mediaType 仅支持 movie、tv 或 anime。");
  }
  if (input.seasonNumber !== undefined) {
    if (
      typeof input.seasonNumber !== "number" ||
      !Number.isSafeInteger(input.seasonNumber) ||
      input.seasonNumber < 1
    ) {
      return fail("VALIDATION_ERROR", "seasonNumber 必须是大于等于 1 的整数。");
    }
  }
  const storageId = normalizeStorageIdParam(input.storageId);

  try {
    const result = await untrackTrackedTitle(
      tmdbId,
      storageId,
      mediaKind,
      input.seasonNumber,
      accountId,
    );
    if (result.status === "in_flight") {
      return fail(
        "IN_FLIGHT_CONFLICT",
        "该作品有获取或换源任务正在进行中，请等待完成或先在活动页取消排队任务后再取消追踪。",
      );
    }
    if (result.status === "not_found") {
      return fail("NOT_FOUND", "该作品未在当前工作区追踪。");
    }
    return ok(
      {
        tmdbId,
        mediaKind,
        seasonNumber: input.seasonNumber ?? null,
        removedSeasons: result.removedSeasons,
      },
      `已取消追踪（移除 ${result.removedSeasons} 条季追踪记录，网盘文件已保留）。`,
    );
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError || isWorkspaceNotFoundError(error)) {
      return fail("NOT_FOUND", `未找到工作区网盘：${storageId ?? ""}`);
    }
    return fail("INTERNAL_ERROR", `取消追踪失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
