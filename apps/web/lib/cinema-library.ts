import type { PlaybackProgress } from "@media-track/workflow";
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

  const titleMetaById = new Map<number, { backdropPath: string | null; overview: string }>();
  for (const state of states) {
    if (!titleMetaById.has(state.title.tmdbId)) {
      titleMetaById.set(state.title.tmdbId, {
        backdropPath: state.title.backdropPath ?? null,
        overview: state.title.overview ?? "",
      });
    }
  }

  const inProgressIds = new Set(inProgress.map((t) => t.tmdbId));
  const posterEntries: CinemaPosterEntry[] = rawWall
    .filter((entry) => !inProgressIds.has(entry.tmdbId))
    .map((entry) => {
      const meta = titleMetaById.get(entry.tmdbId);
      return {
        ...entry,
        backdropPath: meta?.backdropPath ?? null,
        overview: meta?.overview ?? "",
      };
    });

  const entryByTmdb = new Map<number, CinemaPosterEntry>();
  for (const entry of posterEntries) {
    entryByTmdb.set(entry.tmdbId, entry);
  }

  // Real Continue Watching shelf from `playback_progress`
  const continueWatching: CinemaContinueItem[] = [];
  const seenContinue = new Set<number>();
  const latestProgressByTmdb = new Map<number, PlaybackProgress>();
  for (const row of progressRows) {
    if (!latestProgressByTmdb.has(row.tmdbId)) {
      latestProgressByTmdb.set(row.tmdbId, row);
    }
    if (row.played || row.positionTicks <= 0) continue;
    if (seenContinue.has(row.tmdbId)) continue;
    const entry = entryByTmdb.get(row.tmdbId);
    if (!entry) continue;
    seenContinue.add(row.tmdbId);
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
  const usedHero = new Set<number>();
  for (const c of continueWatching) {
    const entry = entryByTmdb.get(c.tmdbId);
    if (entry && !usedHero.has(entry.tmdbId)) {
      usedHero.add(entry.tmdbId);
      heroPool.push(entry);
    }
  }
  for (const entry of posterEntries) {
    if (heroPool.length >= 4) break;
    if (usedHero.has(entry.tmdbId)) continue;
    if (entry.backdropPath) {
      usedHero.add(entry.tmdbId);
      heroPool.push(entry);
    }
  }
  for (const entry of posterEntries) {
    if (heroPool.length >= 4) break;
    if (usedHero.has(entry.tmdbId)) continue;
    usedHero.add(entry.tmdbId);
    heroPool.push(entry);
  }

  const heroItems: CinemaHeroItem[] = heroPool.map((entry) => {
    const prog = latestProgressByTmdb.get(entry.tmdbId);
    const activeProg = prog && !prog.played && prog.positionTicks > 0 ? prog : null;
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
  const hasActionableNotice = notifications.some(
    (n) =>
      n.kind === "transfer_failed" ||
      n.kind === "no_coverage" ||
      n.kind === "foreign_work_detected" ||
      n.report?.status === "failed" ||
      n.report?.status === "partial",
  );

  return {
    heroItems,
    continueWatching,
    posterEntries,
    inProgress,
    libraryCount: rawWall.length,
    hasSpaceAttention: hasFrozenDrive || hasActionableNotice,
  };
}
