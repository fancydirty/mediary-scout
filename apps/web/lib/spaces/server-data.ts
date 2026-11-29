import {
  formatDriveSpaceSummary,
  getStorageBrand,
  isQueueClaimableKind,
  isRegisteredStorageProvider,
} from "@media-track/workflow";
import { getCinemaLibraryData, type CinemaPosterEntry } from "../cinema-library";
import {
  getCurrentAccountId,
  getWorkflowRepository,
} from "../workflow-runtime";
import { parseSpaceDocument, type SpaceDocumentV2 } from "./catalog";
import {
  buildRealScheduleDays,
  type SpaceScheduleDay,
  type SpaceScheduleEvent,
} from "./schedule";

export { buildRealScheduleDays, type SpaceScheduleDay, type SpaceScheduleEvent };

export interface SpaceDriveStatus {
  id: string;
  label: string;
  brandLabel: string;
  status: "active" | "frozen";
  frozenReason: string | null;
  spaceSummary: string | null;
}

export interface SpaceNoticeItem {
  id: string;
  workflowRunId: string;
  tmdbId: number | null;
  mediaType: "movie" | "tv" | "anime" | null;
  title: string;
  headline: string;
  kind: string;
  tone: "ok" | "warn" | "muted";
  canRetry: boolean;
  isForeignWork: boolean;
  posterPath: string | null;
  createdAt: string;
}

export interface SpaceTabDocumentView {
  slug: string;
  title: string;
  doc: SpaceDocumentV2;
  updatedAt: string;
  customized: boolean;
}

export interface SpacesPageData {
  storageId?: string | undefined;
  libraryEntries: CinemaPosterEntry[];
  /** Keys formatted as `${mediaType}:${tmdbId}` so movies and TV shows sharing a TMDB ID never collide. */
  playedKeys: string[];
  inProgressKeys: string[];
  tonightSpace: SpaceTabDocumentView;
  scheduleSpace: SpaceTabDocumentView;
  healthSpace: SpaceTabDocumentView;
  customSpaces: SpaceTabDocumentView[];
  airingShows: CinemaPosterEntry[];
  reservedMovies: CinemaPosterEntry[];
  partialTitles: CinemaPosterEntry[];
  scheduleDays: SpaceScheduleDay[];
  drives: SpaceDriveStatus[];
  actionableNotices: SpaceNoticeItem[];
  recentNotices: SpaceNoticeItem[];
  libraryCount: number;
  hasSpaceAttention: boolean;
  isDemo: boolean;
}

export async function getSpacesPageData(storageId?: string): Promise<SpacesPageData> {
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  const { isDemoMode } = await import("../demo-mode");
  const isDemo = isDemoMode();

  const [lib, storedSpaces] = await Promise.all([
    getCinemaLibraryData(storageId),
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? repo.listMuseSpaces(accountId)
      : Promise.resolve([]),
  ]);

  const progressRows = lib.rawProgressRows;
  const storages = lib.rawStorages;
  const notifications = lib.rawNotifications;

  const requiredEpisodesBySeriesTmdb = new Map<number, number>();
  for (const entry of lib.posterEntries) {
    if (entry.type !== "movie") {
      requiredEpisodesBySeriesTmdb.set(
        entry.tmdbId,
        Math.max(1, entry.obtainedEpisodes || entry.totalAiredEpisodes || 1),
      );
    }
  }

  const playedSet = new Set<string>();
  const playedEpisodesBySeriesTmdb = new Map<number, Set<string>>();
  for (const row of progressRows) {
    if (!row.played) continue;
    if (row.mediaType === "movie") {
      playedSet.add(`movie:${row.tmdbId}`);
      continue;
    }
    let eps = playedEpisodesBySeriesTmdb.get(row.tmdbId);
    if (!eps) {
      eps = new Set<string>();
      playedEpisodesBySeriesTmdb.set(row.tmdbId, eps);
    }
    eps.add(`${row.seasonNumber}:${row.episodeNumber}`);
  }
  for (const [tmdbId, eps] of playedEpisodesBySeriesTmdb) {
    const required = requiredEpisodesBySeriesTmdb.get(tmdbId) ?? 1;
    if (eps.size >= required) {
      playedSet.add(`tv:${tmdbId}`);
    }
  }

  const inProgressSet = new Set<string>();
  for (const cw of lib.continueWatching) {
    inProgressSet.add(`${cw.type === "movie" ? "movie" : "tv"}:${cw.tmdbId}`);
  }

  const bySlug = new Map(storedSpaces.map((s) => [s.slug, s]));
  const tonightRec = bySlug.get("tonight");
  const scheduleRec = bySlug.get("schedule");
  const healthRec = bySlug.get("health");

  const tonightSpace: SpaceTabDocumentView = {
    slug: "tonight",
    title: tonightRec?.title ?? "今晚片单",
    doc: parseSpaceDocument(tonightRec?.specJson, "今晚片单", "tonight"),
    updatedAt: tonightRec?.updatedAt ?? "",
    customized: Boolean(tonightRec),
  };
  const scheduleSpace: SpaceTabDocumentView = {
    slug: "schedule",
    title: scheduleRec?.title ?? "追更日历",
    doc: parseSpaceDocument(scheduleRec?.specJson, "追更日历", "schedule"),
    updatedAt: scheduleRec?.updatedAt ?? "",
    customized: Boolean(scheduleRec),
  };
  const healthSpace: SpaceTabDocumentView = {
    slug: "health",
    title: healthRec?.title ?? "片源巡检",
    doc: parseSpaceDocument(healthRec?.specJson, "片源巡检", "health"),
    updatedAt: healthRec?.updatedAt ?? "",
    customized: Boolean(healthRec),
  };

  const customSpaces: SpaceTabDocumentView[] = storedSpaces
    .filter((s) => s.status === "active" && s.slug !== "tonight" && s.slug !== "schedule" && s.slug !== "health")
    .map((s) => ({
      slug: s.slug,
      title: s.title,
      doc: parseSpaceDocument(s.specJson, s.title, s.slug),
      updatedAt: s.updatedAt,
      customized: true,
    }));

  const airingShows = lib.posterEntries.filter((e) => e.airing && e.type !== "movie");
  const reservedMovies = lib.posterEntries.filter((e) => e.state === "reserved");
  const partialTitles = lib.posterEntries.filter((e) => e.state === "partial" && !e.airing);
  const scheduleDays = buildRealScheduleDays(lib.rawTrackedStates);

  const drives: SpaceDriveStatus[] = await Promise.all(
    storages.map(async (s) => {
      const brandLabel = isRegisteredStorageProvider(s.provider)
        ? getStorageBrand(s.provider).label
        : s.provider;
      const cache = repo.getDriveSpaceCache ? await repo.getDriveSpaceCache(s.id) : null;
      const spaceSummary =
        cache && cache.totalBytes != null && cache.usedBytes != null
          ? formatDriveSpaceSummary({ totalBytes: cache.totalBytes, usedBytes: cache.usedBytes })?.badgeText ?? null
          : null;
      return {
        id: s.id,
        label: s.label?.trim() || brandLabel,
        brandLabel,
        status: s.status === "frozen" ? "frozen" : "active",
        frozenReason: s.frozenReason ?? null,
        spaceSummary,
      };
    }),
  );

  // Build quick mediaType lookup by tmdbId for notices whose report lacks explicit mediaType
  const typeByTmdb = new Map<number, "movie" | "tv" | "anime">();
  for (const e of lib.posterEntries) {
    if (!typeByTmdb.has(e.tmdbId)) typeByTmdb.set(e.tmdbId, e.type);
  }

  // Use the exact same 30-item non-`already_current` window as `cinema-library.ts` `hasSpaceAttention`
  // so top-nav / tab attention dots NEVER contradict `actionableNotices`.
  const nonCurrentNotifs = notifications.filter((n) => n.kind !== "already_current").slice(0, 30);
  const isNoticeActionable = (n: (typeof nonCurrentNotifs)[number]) =>
    n.kind === "transfer_failed" ||
    n.kind === "no_coverage" ||
    n.kind === "foreign_work_detected" ||
    n.report?.status === "failed" ||
    n.report?.status === "partial" ||
    n.report?.status === "no_coverage";

  // Include top 12 recent notices PLUS any actionable notices within the 30-item window
  const recentIds = new Set(nonCurrentNotifs.slice(0, 12).map((n) => n.id));
  const candidateNotifs = nonCurrentNotifs.filter((n) => recentIds.has(n.id) || isNoticeActionable(n));
  const mappedNotices: SpaceNoticeItem[] = await Promise.all(
    candidateNotifs.map(async (n) => {
      const isWarn = isNoticeActionable(n);
      let canRetry = false;
      let resolvedMediaType: "movie" | "tv" | "anime" | null =
        n.report?.tmdbId ? (typeByTmdb.get(n.report.tmdbId) ?? null) : null;

      if (n.workflowRunId && accountId && accountId !== "acct_unauthenticated") {
        const snap = await repo.getWorkflowRunSnapshot(n.workflowRunId, accountId).catch(() => null);
        if (snap) {
          resolvedMediaType = snap.title.type;
          canRetry =
            snap.workflowRun.status === "failed" &&
            isQueueClaimableKind(snap.workflowRun.kind);
        }
      }

      return {
        id: n.id,
        workflowRunId: n.workflowRunId,
        tmdbId: n.report?.tmdbId ?? null,
        mediaType: resolvedMediaType,
        title: n.report?.titleName ?? n.title,
        headline: n.report?.lines[0] ?? n.body,
        kind: n.kind,
        tone: isWarn ? "warn" : "ok",
        canRetry,
        isForeignWork: n.kind === "foreign_work_detected",
        posterPath: n.report?.posterPath ?? null,
        createdAt: n.createdAt,
      };
    }),
  );

  return {
    storageId,
    libraryEntries: lib.posterEntries,
    playedKeys: [...playedSet],
    inProgressKeys: [...inProgressSet],
    tonightSpace,
    scheduleSpace,
    healthSpace,
    customSpaces,
    airingShows,
    reservedMovies,
    partialTitles,
    scheduleDays,
    drives,
    actionableNotices: mappedNotices.filter((n) => n.tone === "warn").slice(0, 6),
    recentNotices: mappedNotices.slice(0, 8),
    libraryCount: lib.libraryCount,
    hasSpaceAttention: lib.hasSpaceAttention,
    isDemo,
  };
}
