import {
  PLAYBACK_TICKS_PER_SECOND,
  isMeaningfulResumePosition,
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
}

export interface CinemaPosterEntry extends LibraryWallEntry {
  backdropPath: string | null;
  overview: string;
  genres?: string[] | undefined;
  runtimeMinutes?: number | null | undefined;
  originCountries?: string[] | undefined;
}

export const SPACE_ATTENTION_WINDOW_DAYS = 7;

/**
 * Restrained attention-dot rule for `空间 → 片源巡检`:
 * ONLY flag genuine human-actionable incidents within the last 7 days
 * (`transfer_failed` / `foreign_work_detected`). Routine `no_coverage` / `partial`
 * patrol outcomes stay visible inside the panel without permanently lighting up top-nav dots.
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
 * Single source of truth for top-nav & Spaces `片源巡检` attention dot across `/`, `/muse`, `/spaces`.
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
  posterEntries: CinemaPosterEntry[];
  inProgress: InProgressTitle[];
  libraryCount: number;
  hasSpaceAttention: boolean;
  /** Shared raw account snapshots so `/spaces` reuses one DB query pass without duplicating reads. */
  rawProgressRows: PlaybackProgress[];
  rawStorages: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listConnectedStorages"]>>;
  rawNotifications: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listNotifications"]>>;
  rawTrackedStates: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listTrackedSeasonStates"]>>;
}

function formatRemainingLabel(row: PlaybackProgress): string {
  if (row.durationTicks > row.positionTicks && row.durationTicks > 0) {
    const mins = Math.max(1, Math.round((row.durationTicks - row.positionTicks) / 600_000_000));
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

/**
 * Assemble all live data for the Mediary 2.0 Cinema Library (`/`) from the real
 * repository: tracked titles, backdrops/overviews, playback progress, active runs,
 * and whether `空间 → 片源巡检` has pending attention items.
 */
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

export async function getCinemaLibraryData(storageId?: string): Promise<CinemaLibraryData> {
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const scope = await getActiveWorkspaceScope(storageId);
  const accountId = await getCurrentAccountId();

  const [rawWall, inProgress, states, progressRows, storages, notifications] = await Promise.all([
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
          limit: 30,
          accountId,
          connectedStorageId: scope.connectedStorageId,
          since: notificationWindowSince(),
        })
      : Promise.resolve([]),
  ]);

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

  for (const state of states) {
    const key = mediaKey(state.title.type, state.title.tmdbId);
    const tmdbKind: TmdbEnrichmentKind = state.title.type === "movie" ? "movie" : "tv";
    if (!seenEnrichmentKeys.has(key)) {
      seenEnrichmentKeys.add(key);
      enrichmentKeys.push({ tmdbKind, tmdbId: state.title.tmdbId });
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

  // Batch-load cached TMDB title enrichments (`genres`, `runtimeMinutes`) in one DB pass.
  const enrichmentRecords =
    repository.listTmdbEnrichments && enrichmentKeys.length > 0
      ? await repository.listTmdbEnrichments(enrichmentKeys).catch(() => [])
      : [];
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

  // Fallback movie runtime from real playback durationTicks when TMDB enrichment hasn't warmed yet.
  const runtimeFromProgressByKey = new Map<string, number>();
  for (const row of progressRows) {
    if (row.durationTicks > 0) {
      const key = mediaKey(row.mediaType, row.tmdbId);
      if (!runtimeFromProgressByKey.has(key)) {
        const mins = Math.round(row.durationTicks / 600_000_000);
        if (mins >= 10 && mins <= 600) {
          runtimeFromProgressByKey.set(key, mins);
        }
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
    };
  });

  const entryByKey = new Map<string, CinemaPosterEntry>();
  for (const entry of allEntries) {
    entryByKey.set(mediaKey(entry.type, entry.tmdbId), entry);
  }

  const posterEntries = allEntries.filter(
    (entry) => !inProgressKeys.has(mediaKey(entry.type, entry.tmdbId)) || isCinemaEntryPlayable(entry),
  );

  // Real Continue Watching shelf from `playback_progress`, keyed by (mediaType, tmdbId)
  // because TMDB IDs are only unique within a media type.
  // Explicitly sort by recency (`lastPlayedAt` desc) so latest-watched semantics never depend on
  // repository query order, and if the newest episode row is already `played: true`, do not
  // resurrect an older half-watched episode ahead of it.
  const sortedProgressRows = [...progressRows].sort((a, b) => {
    const tA = a.lastPlayedAt ?? "";
    const tB = b.lastPlayedAt ?? "";
    if (tA !== tB) return tA > tB ? -1 : 1;
    if (a.seasonNumber !== b.seasonNumber) return b.seasonNumber - a.seasonNumber;
    return b.episodeNumber - a.episodeNumber;
  });

  const finishedLatestKeys = new Set<string>();
  const seenLatestKeys = new Set<string>();
  const bestResumableByKey = new Map<string, PlaybackProgress>();
  for (const row of sortedProgressRows) {
    const key = mediaKey(row.mediaType, row.tmdbId);
    if (!seenLatestKeys.has(key)) {
      seenLatestKeys.add(key);
      if (row.played) {
        finishedLatestKeys.add(key);
        continue;
      }
    }
    if (finishedLatestKeys.has(key) || bestResumableByKey.has(key)) continue;
    if (row.played || row.positionTicks <= 0) continue;
    if (
      isMeaningfulResumePosition(
        row.positionTicks / PLAYBACK_TICKS_PER_SECOND,
        row.durationTicks / PLAYBACK_TICKS_PER_SECOND,
      )
    ) {
      bestResumableByKey.set(key, row);
    }
  }

  const continueWatching: CinemaContinueItem[] = [];
  for (const [key, row] of bestResumableByKey.entries()) {
    const entry = entryByKey.get(key);
    if (!entry) continue;
    const pct = calcPercent(row);
    continueWatching.push({
      tmdbId: entry.tmdbId,
      title: entry.title,
      subtitle:
        entry.type === "movie"
          ? entry.title
          : `${entry.title} · 第 ${row.seasonNumber} 季第 ${row.episodeNumber} 集`,
      type: entry.type,
      backdropPath: entry.backdropPath,
      posterPath: entry.posterPath,
      progressPercent: pct,
      remainingLabel: formatRemainingLabel(row),
    });
    if (continueWatching.length >= 3) break;
  }

  // Hero items: prioritize playable titles (in-progress → playable+backdrop → playable → backdrop → rest).
  // Keep already-playable ongoing series / replacing films eligible for Hero even while an acquisition
  // run is active, while excluding brand-new unplayable inProgress downloads from crowding Hero.
  const heroCandidates = allEntries.filter(
    (entry) => !inProgressKeys.has(mediaKey(entry.type, entry.tmdbId)) || isCinemaEntryPlayable(entry),
  );
  const heroPool = selectCinemaHeroEntries(continueWatching, heroCandidates, 4);

  const heroItems: CinemaHeroItem[] = heroPool.map((entry) => {
    const activeProg = bestResumableByKey.get(mediaKey(entry.type, entry.tmdbId)) ?? null;
    const playable = isCinemaEntryPlayable(entry);
    const typeLabel =
      entry.type === "movie"
        ? "电影"
        : entry.type === "anime"
          ? `动画 · 共 ${entry.seasonCount} 季`
          : `剧集 · 共 ${entry.seasonCount} 季`;
    const stateLabel = formatCinemaHeroStateLabel(entry);
    const defaultOverview = playable
      ? entry.type === "movie"
        ? `${entry.title} 已收进你的私人片库，点开即可直接播放。`
        : `${entry.title} 已收进你的私人片库，点开即可直接播放或选择集数。`
      : `${entry.title} 已加入追踪片单，点开可查看状态或发起获取。`;

    return {
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      type: entry.type,
      overview: entry.overview.trim() || defaultOverview,
      posterPath: entry.posterPath,
      backdropPath: entry.backdropPath,
      metaLine: `${entry.year} · ${typeLabel} · ${stateLabel}`,
      playable,
      progressPercent: activeProg ? calcPercent(activeProg) : 0,
      remainingLabel: activeProg ? `已看 ${calcPercent(activeProg)}% · ${formatRemainingLabel(activeProg)}` : null,
    };
  });

  const hasSpaceAttention = computeHasSpaceAttention(storages, notifications);

  return {
    heroItems,
    continueWatching,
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
 * `/notifications`, `/foreign-work`) so the top-nav Space dot never disappears
 * when navigating away from `/` or `/spaces`.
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
