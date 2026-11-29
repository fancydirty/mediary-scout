import {
  PLAYBACK_TICKS_PER_SECOND,
  isMeaningfulResumePosition,
  type PlaybackProgress,
} from "@media-track/workflow";
import {
  ensureDemoSeeded,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
} from "./workflow-runtime";
import { getInProgressTitles, getLibraryWall, type InProgressTitle, type LibraryWallEntry } from "./title-hub";

export interface CinemaHeroItem {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  metaLine: string;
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

  const titleMetaByKey = new Map<string, { backdropPath: string | null; overview: string }>();
  for (const state of states) {
    const key = mediaKey(state.title.type, state.title.tmdbId);
    if (!titleMetaByKey.has(key)) {
      titleMetaByKey.set(key, {
        backdropPath: state.title.backdropPath ?? null,
        overview: state.title.overview ?? "",
      });
    }
  }

  const inProgressKeys = new Set(inProgress.map((t) => mediaKey(t.type, t.tmdbId)));
  const posterEntries: CinemaPosterEntry[] = rawWall
    .filter((entry) => !inProgressKeys.has(mediaKey(entry.type, entry.tmdbId)))
    .map((entry) => {
      const meta = titleMetaByKey.get(mediaKey(entry.type, entry.tmdbId));
      return {
        ...entry,
        backdropPath: meta?.backdropPath ?? null,
        overview: meta?.overview ?? "",
      };
    });

  const entryByKey = new Map<string, CinemaPosterEntry>();
  for (const entry of posterEntries) {
    entryByKey.set(mediaKey(entry.type, entry.tmdbId), entry);
  }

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

  // Hero items: prioritize in-progress titles, then titles with real backdrops
  const heroPool: CinemaPosterEntry[] = [];
  const usedHero = new Set<string>();
  for (const c of continueWatching) {
    const key = mediaKey(c.type, c.tmdbId);
    const entry = entryByKey.get(key);
    if (entry && !usedHero.has(key)) {
      usedHero.add(key);
      heroPool.push(entry);
    }
  }
  for (const entry of posterEntries) {
    if (heroPool.length >= 4) break;
    const key = mediaKey(entry.type, entry.tmdbId);
    if (usedHero.has(key)) continue;
    if (entry.backdropPath) {
      usedHero.add(key);
      heroPool.push(entry);
    }
  }
  for (const entry of posterEntries) {
    if (heroPool.length >= 4) break;
    const key = mediaKey(entry.type, entry.tmdbId);
    if (usedHero.has(key)) continue;
    usedHero.add(key);
    heroPool.push(entry);
  }

  const heroItems: CinemaHeroItem[] = heroPool.map((entry) => {
    const activeProg = bestResumableByKey.get(mediaKey(entry.type, entry.tmdbId)) ?? null;
    const typeLabel =
      entry.type === "movie"
        ? "电影"
        : entry.type === "anime"
          ? `动画 · 共 ${entry.seasonCount} 季`
          : `剧集 · 共 ${entry.seasonCount} 季`;
    const stateLabel =
      entry.state === "complete"
        ? "已全部入库"
        : entry.airing
          ? "自动追更中"
          : entry.state === "reserved"
            ? "上映前预定"
            : `已入库 ${entry.obtainedEpisodes} 集`;

    return {
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      type: entry.type,
      overview:
        entry.overview.trim() ||
        `${entry.title} 已收进你的私人片库，点开即可直接播放或选择集数。`,
      posterPath: entry.posterPath,
      backdropPath: entry.backdropPath,
      metaLine: `${entry.year} · ${typeLabel} · ${stateLabel}`,
      progressPercent: activeProg ? calcPercent(activeProg) : 0,
      remainingLabel: activeProg ? `已看 ${calcPercent(activeProg)}% · ${formatRemainingLabel(activeProg)}` : null,
    };
  });

  const hasFrozenDrive = storages.some((s) => s.status === "frozen");
  const hasActionableNotice = notifications
    .filter((n) => n.kind !== "already_current")
    .slice(0, 30)
    .some(
      (n) =>
        n.kind === "transfer_failed" ||
        n.kind === "no_coverage" ||
        n.kind === "foreign_work_detected" ||
        n.report?.status === "failed" ||
        n.report?.status === "partial" ||
        n.report?.status === "no_coverage",
    );

  return {
    heroItems,
    continueWatching,
    posterEntries,
    inProgress,
    libraryCount: rawWall.length,
    hasSpaceAttention: hasFrozenDrive || hasActionableNotice,
    rawProgressRows: progressRows,
    rawStorages: storages,
    rawNotifications: notifications,
    rawTrackedStates: states,
  };
}
