import {
  type PlaybackProgress,
  type TmdbEnrichmentKind,
} from "@media-track/workflow";
import {
  ensureDemoSeeded,
  ensureVirtualEmbyTmdbEnrichment,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
} from "./workflow-runtime";
import { continuation, episodeInSeason, recentFirst, resumeSeconds, type SeasonEvidence } from "./episode-continuation";
import { getInProgressTitles, getLibraryWall, type InProgressTitle, type LibraryWallEntry } from "./library-catalog";

export interface CinemaHeroItem {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  metaLine: string;
  playable: boolean;
  chooseEpisode?: boolean;
  seasonNumber?: number;
  episodeNumber?: number;
  isUpNext?: boolean;
  progressPercent: number;
  remainingLabel: string | null;
}

export interface CinemaContinueItem {
  tmdbId: number;
  title: string;
  subtitle: string;
  type: "movie" | "tv" | "anime";
  backdropPath: string | null;
  posterPath: string | null;
  progressPercent: number;
  remainingLabel: string;
  isUpNext?: boolean;
  seasonNumber?: number;
  episodeNumber?: number;
  lastPlayedAt?: string | null;
}

export interface CinemaPosterEntry extends LibraryWallEntry {
  backdropPath: string | null;
  overview: string;
  genres?: string[] | undefined;
  runtimeMinutes?: number | null | undefined;
  originCountries?: string[] | undefined;
  addedAt?: string | null | undefined;
  lastPlayedAt?: string | null | undefined;
}

export const SPACE_ATTENTION_WINDOW_DAYS = 7;
const HOME_RAIL_MAX_ITEMS = 15;
const ACQUISITION_NOTICE_KINDS = new Set([
  "movie_obtained",
  "season_completed",
  "season_updated",
  "episode_replaced",
]);

/**
 * Restrained attention-dot rule for the feed:
 * ONLY flag genuine human-actionable incidents within the last 7 days
 * (`transfer_failed` / `foreign_work_detected`). Routine `no_coverage` / `partial`
 * patrol outcomes stay visible inside `/feed` without permanently lighting up top-nav dots.
 */
export function isSpaceAttentionNotice(
  notice: { kind: string; createdAt?: string | undefined },
  nowMs: number = Date.now(),
): boolean {
  if (notice.kind !== "transfer_failed" && notice.kind !== "foreign_work_detected") {
    return false;
  }
  if (notice.createdAt) {
    const ts = Date.parse(notice.createdAt);
    if (Number.isFinite(ts) && nowMs - ts > SPACE_ATTENTION_WINDOW_DAYS * 86_400_000) {
      return false;
    }
  }
  return true;
}

/**
 * Single source of truth for top-nav `动态` (`/feed`) attention dot across `/`, `/feed`, `/cue`, `/settings`.
 * Lights up ONLY when at least one connected drive is frozen/offline OR there is a 7-day
 * `transfer_failed` / `foreign_work_detected` notice needing human attention.
 */
export function computeHasSpaceAttention(
  storages: ReadonlyArray<{ status?: string | undefined }>,
  notifications: ReadonlyArray<{ kind: string; createdAt?: string | undefined }>,
  nowMs: number = Date.now(),
): boolean {
  if (storages.some((s) => s.status === "frozen")) {
    return true;
  }
  return notifications
    .filter((n) => n.kind !== "already_current")
    .slice(0, 30)
    .some((n) => isSpaceAttentionNotice(n, nowMs));
}

export interface CinemaLibraryData {
  heroItems: CinemaHeroItem[];
  continueWatching: CinemaContinueItem[];
  recentlyAdded?: CinemaPosterEntry[];
  posterEntries: CinemaPosterEntry[];
  inProgress: InProgressTitle[];
  libraryCount: number;
  hasSpaceAttention: boolean;
  /** Shared raw account snapshots so `/feed` and `/cue` reuse one DB query pass without duplicating reads. */
  rawProgressRows: PlaybackProgress[];
  rawStorages: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listConnectedStorages"]>>;
  rawNotifications: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listNotifications"]>>;
  rawTrackedStates: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listTrackedSeasonStates"]>>;
}

function formatRemainingLabel(row: PlaybackProgress): string {
  if (row.durationTicks > row.positionTicks && row.durationTicks > 0) {
    const mins = Math.max(1, Math.ceil((row.durationTicks - row.positionTicks) / 600_000_000));
    if (mins >= 60) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return m > 0 ? `还剩 ${h} 小时 ${m} 分` : `还剩 ${h} 小时`;
    }
    return `还剩 ${mins} 分钟`;
  }
  return "继续观看";
}

function calcPercent(row: PlaybackProgress): number {
  if (row.played) return 100;
  if (row.durationTicks <= 0) return 0;
  return Math.min(99, Math.max(1, Math.round((row.positionTicks / row.durationTicks) * 100)));
}

function mediaKey(type: string, tmdbId: number): string {
  return `${type === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export function isCinemaEntryPlayable(
  entry: Pick<LibraryWallEntry, "type" | "state" | "obtainedEpisodes">,
): boolean {
  return entry.type === "movie"
    ? entry.state === "complete" || entry.obtainedEpisodes > 0
    : entry.obtainedEpisodes > 0;
}

export function formatCinemaHeroStateLabel(
  entry: Pick<LibraryWallEntry, "type" | "state" | "airing" | "obtainedEpisodes">,
): string {
  if (entry.type === "movie") {
    if (entry.state === "complete" || entry.obtainedEpisodes > 0) return "已入库";
    if (entry.state === "reserved") return "上映前预定";
    return "待入库";
  }
  if (entry.state === "complete") return "已全部入库";
  if (entry.airing) return "自动追更中";
  if (entry.state === "reserved") return "上映前预定";
  return entry.obtainedEpisodes > 0 ? `已入库 ${entry.obtainedEpisodes} 集` : "待入库";
}

export function selectCinemaHeroEntries(
  continueWatching: readonly Pick<CinemaContinueItem, "type" | "tmdbId">[],
  posterEntries: readonly CinemaPosterEntry[],
  limit = 4,
): CinemaPosterEntry[] {
  const entryByKey = new Map<string, CinemaPosterEntry>();
  for (const entry of posterEntries) {
    entryByKey.set(mediaKey(entry.type, entry.tmdbId), entry);
  }

  const heroPool: CinemaPosterEntry[] = [];
  const usedHero = new Set<string>();
  const tryPush = (entry: CinemaPosterEntry | undefined) => {
    if (!entry || heroPool.length >= limit) return;
    const key = mediaKey(entry.type, entry.tmdbId);
    if (usedHero.has(key)) return;
    usedHero.add(key);
    heroPool.push(entry);
  };

  // 1) Playable titles currently in Continue Watching
  for (const item of continueWatching) {
    if (heroPool.length >= limit) break;
    const entry = entryByKey.get(mediaKey(item.type, item.tmdbId));
    if (entry && isCinemaEntryPlayable(entry)) {
      tryPush(entry);
    }
  }
  // 2) Playable titles with a real backdrop
  for (const entry of posterEntries) {
    if (heroPool.length >= limit) break;
    if (isCinemaEntryPlayable(entry) && entry.backdropPath) {
      tryPush(entry);
    }
  }
  // 3) Remaining playable titles
  for (const entry of posterEntries) {
    if (heroPool.length >= limit) break;
    if (isCinemaEntryPlayable(entry)) {
      tryPush(entry);
    }
  }
  // 4) Unplayable titles with a real backdrop
  for (const entry of posterEntries) {
    if (heroPool.length >= limit) break;
    if (entry.backdropPath) {
      tryPush(entry);
    }
  }
  // 5) Remaining titles
  for (const entry of posterEntries) {
    if (heroPool.length >= limit) break;
    tryPush(entry);
  }

  return heroPool;
}

/**
 * Assemble all live data for the Mediary 2.0 Cinema Library (`/`) from the real
 * repository: tracked titles, backdrops/overviews, playback progress (including Up Next),
 * recently added timestamps, active runs and issues needing attention in the feed.
 */
export async function getCinemaLibraryData(storageId?: string): Promise<CinemaLibraryData> {
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const scope = await getActiveWorkspaceScope(storageId);
  const accountId = await getCurrentAccountId();
  const windowSince = notificationWindowSince();

  const [rawWall, inProgress, states, progressRows, storages, recentNotifications] = await Promise.all([
    getLibraryWall(storageId),
    getInProgressTitles(storageId),
    repository.listTrackedSeasonStates(scope),
    accountId && accountId !== "acct_unauthenticated" && repository.listPlaybackProgress
      ? repository.listPlaybackProgress(accountId)
      : Promise.resolve([] as PlaybackProgress[]),
    accountId && accountId !== "acct_unauthenticated"
      ? repository.listConnectedStorages(accountId)
      : Promise.resolve([]),
    accountId && accountId !== "acct_unauthenticated"
      ? repository.listNotifications({
          limit: 120,
          accountId,
          connectedStorageId: scope.connectedStorageId,
        })
      : Promise.resolve([]),
  ]);

  const notifications = recentNotifications
    .filter((n) => !n.createdAt || n.createdAt >= windowSince)
    .slice(0, 30);

  const titleMetaByKey = new Map<
    string,
    {
      backdropPath: string | null;
      overview: string;
      genres: string[];
      runtimeMinutes: number | null;
      originCountries: string[];
    }
  >();
  const enrichmentKeys: Array<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }> = [];
  const seenEnrichmentKeys = new Set<string>();
  const seasonKeyById = new Map<string, string>();
  const seasonsByKey = new Map<string, SeasonEvidence[]>();
  const available = new Set<string>();
  const seasonNumberById = new Map<string, number>();

  for (const state of states) {
    if (!state?.title) continue;
    const key = mediaKey(state.title.type, state.title.tmdbId);
    const tmdbKind: TmdbEnrichmentKind = state.title.type === "movie" ? "movie" : "tv";
    if (!seenEnrichmentKeys.has(key)) {
      seenEnrichmentKeys.add(key);
      enrichmentKeys.push({ tmdbKind, tmdbId: state.title.tmdbId });
    }

    const seasonId = state.season?.id;
    if (typeof seasonId === "string" && seasonId.length > 0) {
      seasonKeyById.set(seasonId, key);
    }

    if (state.season && state.title.type !== "movie") {
      const n = state.season.seasonNumber;
      seasonNumberById.set(state.season.id, n);
      const seasons = seasonsByKey.get(key) ?? [];
      seasons.push({ ...state.season, episodes: state.episodes });
      seasonsByKey.set(key, seasons);
      for (const episode of state.episodes) {
        const e = episodeInSeason(episode.episodeCode, n);
        if (e && episode.obtained) available.add(`${key}:${n}:${e}`);
      }
    }

    if (!titleMetaByKey.has(key)) {
      const extTitle = state.title as typeof state.title & {
        genres?: unknown;
        runtime?: unknown;
        runtimeMinutes?: unknown;
      };
      const directGenres = Array.isArray(extTitle.genres)
        ? extTitle.genres.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
        : [];
      const rawRuntime =
        typeof extTitle.runtimeMinutes === "number"
          ? extTitle.runtimeMinutes
          : typeof extTitle.runtime === "number"
            ? extTitle.runtime
            : null;
      const runtimeMinutes =
        rawRuntime !== null && Number.isFinite(rawRuntime) && rawRuntime > 0 ? Math.round(rawRuntime) : null;
      const originCountries = Array.isArray(state.title.originCountries)
        ? state.title.originCountries.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        : [];
      titleMetaByKey.set(key, {
        backdropPath: state.title.backdropPath ?? null,
        overview: state.title.overview ?? "",
        genres: directGenres,
        runtimeMinutes,
        originCountries,
      });
    }
  }

  const seasonIds = Array.from(seasonKeyById.keys());

  // Batch-load cached TMDB title enrichments AND episode_copies in parallel (zero N+1 queries).
  const [enrichmentRecords, episodeCopies] = await Promise.all([
    repository.listTmdbEnrichments && enrichmentKeys.length > 0
      ? repository.listTmdbEnrichments(enrichmentKeys).catch(() => [])
      : Promise.resolve([]),
    repository.listEpisodeCopiesForSeasons && seasonIds.length > 0
      ? repository.listEpisodeCopiesForSeasons(seasonIds).catch(() => [])
      : Promise.resolve([]),
  ]);

  const enrichmentByKey = new Map<string, { genres: string[]; runtimeMinutes: number | null }>();
  for (const rec of enrichmentRecords) {
    if (rec.seasonNumber !== 0 || !rec.titleData) continue;
    const key = `${rec.tmdbKind}:${rec.tmdbId}`;
    const genres = Array.isArray(rec.titleData.genres)
      ? rec.titleData.genres.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
      : [];
    const runtimeMinutes =
      typeof rec.titleData.runtimeMinutes === "number" &&
      Number.isFinite(rec.titleData.runtimeMinutes) &&
      rec.titleData.runtimeMinutes > 0
        ? Math.round(rec.titleData.runtimeMinutes)
        : null;
    enrichmentByKey.set(key, { genres, runtimeMinutes });
  }

  // Trigger a polite non-blocking TMDB metadata warm for uncached library titles (genres &
  // runtimeMinutes) whenever TMDB search is configured — never tied to Virtual Emby toggle.
  if (
    process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb" &&
    typeof ensureVirtualEmbyTmdbEnrichment === "function" &&
    enrichmentKeys.length > 0
  ) {
    const missingTargets = enrichmentKeys
      .filter((k) => !enrichmentByKey.has(`${k.tmdbKind}:${k.tmdbId}`))
      .slice(0, 6)
      .map((k) => ({ tmdbKind: k.tmdbKind, tmdbId: k.tmdbId, seasonNumber: 0 }));
    if (missingTargets.length > 0) {
      void ensureVirtualEmbyTmdbEnrichment(missingTargets).catch(() => undefined);
    }
  }

  // Compute real `addedAt` per mediaKey from episode_copies.recordedAt and acquisition notifications.
  const addedAtByKey = new Map<string, string>();
  const bumpAddedAt = (key: string, ts: string | null | undefined) => {
    if (!ts || typeof ts !== "string") return;
    const prev = addedAtByKey.get(key);
    if (!prev || ts > prev) {
      addedAtByKey.set(key, ts);
    }
  };

  // One remaining copy is enough. Never let a stale "obtained" flag overrule
  // evidence that every indexed file for that exact episode has gone missing.
  const present = new Map<string, boolean>();
  for (const copy of episodeCopies) {
    const key = seasonKeyById.get(copy.trackedSeasonId);
    if (!key || (scope.connectedStorageId && scope.connectedStorageId !== copy.storageId)) continue;
    const n = seasonNumberById.get(copy.trackedSeasonId);
    const e = n ? episodeInSeason(copy.episodeCode, n) : null;
    const slot = e ? `${key}:${n}:${e}` : key;
    const exists = copy.fileStatus !== "missing_on_drive" && copy.fileIds.some(Boolean);
    present.set(slot, exists || Boolean(present.get(slot)));
    if (exists) bumpAddedAt(key, copy.recordedAt);
  }

  const wallKeys = new Set(rawWall.map((e) => mediaKey(e.type, e.tmdbId)));
  const uniqueKeyByTitleName = new Map<string, string | null>();
  for (const entry of rawWall) {
    const key = mediaKey(entry.type, entry.tmdbId);
    if (!uniqueKeyByTitleName.has(entry.title)) {
      uniqueKeyByTitleName.set(entry.title, key);
    } else if (uniqueKeyByTitleName.get(entry.title) !== key) {
      uniqueKeyByTitleName.set(entry.title, null);
    }
  }

  for (const notice of recentNotifications) {
    if (!ACQUISITION_NOTICE_KINDS.has(notice.kind) || !notice.createdAt) continue;
    const extNotice = notice as typeof notice & { tmdbId?: unknown; mediaType?: unknown };
    const rawTmdbId = notice.report?.tmdbId ?? extNotice.tmdbId;
    const rawMediaType = notice.report?.mediaType ?? extNotice.mediaType;
    let resolvedKey: string | null = null;

    if (typeof rawTmdbId === "number" && rawTmdbId > 0) {
      if (rawMediaType === "movie" || rawMediaType === "tv" || rawMediaType === "anime") {
        resolvedKey = mediaKey(rawMediaType, rawTmdbId);
      } else if (notice.kind === "movie_obtained") {
        resolvedKey = mediaKey("movie", rawTmdbId);
      } else if (wallKeys.has(`tv:${rawTmdbId}`)) {
        resolvedKey = `tv:${rawTmdbId}`;
      } else if (wallKeys.has(`movie:${rawTmdbId}`)) {
        resolvedKey = `movie:${rawTmdbId}`;
      }
    } else if (typeof notice.report?.titleName === "string") {
      resolvedKey = uniqueKeyByTitleName.get(notice.report.titleName) ?? null;
    }

    if (resolvedKey) {
      bumpAddedAt(resolvedKey, notice.createdAt);
    }
  }

  const sortedProgressRows = [...progressRows].sort(recentFirst);
  const historyByKey = new Map<string, PlaybackProgress[]>();
  const lastPlayedAtByKey = new Map<string, string>();
  const runtimeFromProgressByKey = new Map<string, number>();
  for (const row of sortedProgressRows) {
    const key = mediaKey(row.mediaType, row.tmdbId);
    const history = historyByKey.get(key) ?? [];
    history.push(row);
    historyByKey.set(key, history);
    if (!lastPlayedAtByKey.has(key) && row.lastPlayedAt) {
      lastPlayedAtByKey.set(key, row.lastPlayedAt);
    }
    if (row.durationTicks > 0 && !runtimeFromProgressByKey.has(key)) {
      const mins = Math.round(row.durationTicks / 600_000_000);
      if (mins >= 10 && mins <= 600) {
        runtimeFromProgressByKey.set(key, mins);
      }
    }
  }

  const inProgressKeys = new Set(inProgress.map((t) => mediaKey(t.type, t.tmdbId)));
  const allEntries: CinemaPosterEntry[] = rawWall.map((entry) => {
    const key = mediaKey(entry.type, entry.tmdbId);
    const meta = titleMetaByKey.get(key);
    const enrichmentKey = `${entry.type === "movie" ? "movie" : "tv"}:${entry.tmdbId}`;
    const enriched = enrichmentByKey.get(enrichmentKey);
    const mergedGenres = Array.from(
      new Set([
        ...(enriched?.genres ?? []),
        ...(meta?.genres ?? []),
        ...(entry.type === "anime" ? ["动画"] : []),
      ]),
    );
    const runtimeMinutes =
      enriched?.runtimeMinutes ?? meta?.runtimeMinutes ?? runtimeFromProgressByKey.get(key) ?? null;
    return {
      ...entry,
      backdropPath: meta?.backdropPath ?? null,
      overview: meta?.overview ?? "",
      genres: mergedGenres,
      runtimeMinutes,
      originCountries: meta?.originCountries ?? [],
      addedAt: addedAtByKey.get(key) ?? null,
      lastPlayedAt: lastPlayedAtByKey.get(key) ?? null,
    };
  });

  const entryByKey = new Map<string, CinemaPosterEntry>();
  for (const entry of allEntries) {
    entryByKey.set(mediaKey(entry.type, entry.tmdbId), entry);
  }

  const posterEntries = allEntries.filter(
    (entry) => !inProgressKeys.has(mediaKey(entry.type, entry.tmdbId)) || isCinemaEntryPlayable(entry),
  );

  const chooseEpisode = new Set<string>();
  const continueByKey = new Map<string, CinemaContinueItem>();
  for (const [key, history] of historyByKey) {
    const entry = entryByKey.get(key);
    if (!entry || !isCinemaEntryPlayable(entry)) continue;
    const series = entry.type !== "movie";
    const target = series ? continuation(history, seasonsByKey.get(key) ?? []) : null;
    const row = history[0]!;
    if (series && !target) continue;
    const seasonNumber = target?.seasonNumber ?? row.seasonNumber;
    const episodeNumber = target?.episodeNumber ?? row.episodeNumber;
    const slot = series ? `${key}:${seasonNumber}:${episodeNumber}` : key;
    if (series && (target?.mode === "choose" || !available.has(slot) || present.get(slot) === false)) {
      chooseEpisode.add(key);
      continue;
    }
    if (!series && (!resumeSeconds(row) || present.get(key) === false)) continue;
    const isUpNext = target?.mode === "next";
    continueByKey.set(key, {
      tmdbId: entry.tmdbId, title: entry.title, type: entry.type,
      subtitle: series ? `${entry.title} · 第 ${seasonNumber} 季第 ${episodeNumber} 集` : entry.title,
      backdropPath: entry.backdropPath, posterPath: entry.posterPath,
      progressPercent: isUpNext ? 0 : calcPercent(row),
      remainingLabel: isUpNext ? `接着看第 ${episodeNumber} 集` : formatRemainingLabel(row),
      isUpNext, seasonNumber, episodeNumber, lastPlayedAt: row.lastPlayedAt ?? null,
    });
  }
  const continueWatching = [...continueByKey.values()].slice(0, HOME_RAIL_MAX_ITEMS);

  // Build Recently Added rail (playable entries prioritized by real `addedAt` desc, fallback `releaseDate` desc, max 15)
  const recentlyAdded = posterEntries
    .filter((entry) => isCinemaEntryPlayable(entry))
    .sort((a, b) => {
      const hasAddedA = Boolean(a.addedAt);
      const hasAddedB = Boolean(b.addedAt);
      if (hasAddedA !== hasAddedB) return hasAddedA ? -1 : 1;
      if (a.addedAt && b.addedAt && a.addedAt !== b.addedAt) {
        return b.addedAt.localeCompare(a.addedAt);
      }
      const relA = a.releaseDate ?? "";
      const relB = b.releaseDate ?? "";
      if (relA !== relB) return relB.localeCompare(relA);
      if (a.year !== b.year) return b.year - a.year;
      return a.tmdbId - b.tmdbId;
    })
    .slice(0, HOME_RAIL_MAX_ITEMS);

  // Hero items: prioritize playable titles (in-progress → playable+backdrop → playable → backdrop → rest).
  const heroCandidates = allEntries.filter(
    (entry) => !inProgressKeys.has(mediaKey(entry.type, entry.tmdbId)) || isCinemaEntryPlayable(entry),
  );
  const heroPool = selectCinemaHeroEntries(continueWatching, heroCandidates, 4);

  const heroItems: CinemaHeroItem[] = heroPool.map((entry) => {
    const key = mediaKey(entry.type, entry.tmdbId);
    const active = continueByKey.get(key);
    const playable = isCinemaEntryPlayable(entry);
    const typeLabel =
      entry.type === "movie"
        ? "电影"
        : entry.type === "anime"
          ? `动画 · 共 ${entry.seasonCount} 季`
          : `剧集 · 共 ${entry.seasonCount} 季`;
    const stateLabel = formatCinemaHeroStateLabel(entry);
    return {
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      type: entry.type,
      overview: entry.overview.trim(),
      posterPath: entry.posterPath,
      backdropPath: entry.backdropPath,
      metaLine: `${entry.year} · ${typeLabel} · ${stateLabel}`,
      playable,
      ...(chooseEpisode.has(key) ? { chooseEpisode: true } : {}),
      ...(active && entry.type !== "movie" && active.seasonNumber && active.episodeNumber ? {
        seasonNumber: active.seasonNumber, episodeNumber: active.episodeNumber, isUpNext: Boolean(active.isUpNext),
      } : {}),
      progressPercent: active?.progressPercent ?? 0,
      remainingLabel: active && !active.isUpNext ? `已看 ${active.progressPercent}% · ${active.remainingLabel}` : null,
    };
  });

  const hasSpaceAttention = computeHasSpaceAttention(storages, notifications);

  return {
    heroItems,
    continueWatching,
    recentlyAdded,
    posterEntries,
    inProgress,
    libraryCount: rawWall.length,
    hasSpaceAttention,
    rawProgressRows: progressRows,
    rawStorages: storages,
    rawNotifications: notifications,
    rawTrackedStates: states,
  };
}

/**
 * Lightweight attention probe shared by secondary pages (`/settings`, `/activity`,
 * `/foreign-work`) so the top-nav `影伴` dot never disappears when navigating away
 * from `/` or `/feed`.
 */
export async function getHasSpaceAttention(storageId?: string): Promise<boolean> {
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return false;
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const scope = await getActiveWorkspaceScope(storageId);
  const [storages, notifications] = await Promise.all([
    repository.listConnectedStorages(accountId),
    repository.listNotifications({
      limit: 30,
      accountId,
      connectedStorageId: scope.connectedStorageId,
      since: notificationWindowSince(),
    }),
  ]);
  return computeHasSpaceAttention(storages, notifications);
}
