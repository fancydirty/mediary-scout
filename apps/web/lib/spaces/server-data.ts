import {
  formatDriveSpaceSummary,
  getStorageBrand,
  isRegisteredStorageProvider,
} from "@media-track/workflow";
import { getCinemaLibraryData, type CinemaPosterEntry } from "../cinema-library";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
  notificationWindowSince,
} from "../workflow-runtime";
import { parseSpaceRecipe, type SpaceRecipe } from "./recipe";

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
  tmdbId: number | null;
  title: string;
  headline: string;
  kind: string;
  tone: "ok" | "warn" | "muted";
  posterPath: string | null;
  createdAt: string;
}

export interface CustomSpaceView {
  slug: string;
  title: string;
  recipe: SpaceRecipe;
  updatedAt: string;
}

export interface SpacesPageData {
  libraryEntries: CinemaPosterEntry[];
  playedTmdbIds: number[];
  tonightRecipe: SpaceRecipe;
  customSpaces: CustomSpaceView[];
  airingShows: CinemaPosterEntry[];
  reservedMovies: CinemaPosterEntry[];
  partialTitles: CinemaPosterEntry[];
  drives: SpaceDriveStatus[];
  actionableNotices: SpaceNoticeItem[];
  recentNotices: SpaceNoticeItem[];
  libraryCount: number;
  hasSpaceAttention: boolean;
}

export async function getSpacesPageData(storageId?: string): Promise<SpacesPageData> {
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();

  const [lib, progressRows, storedSpaces, storages, notifications] = await Promise.all([
    getCinemaLibraryData(storageId),
    accountId && accountId !== "acct_unauthenticated" && repo.listPlaybackProgress
      ? repo.listPlaybackProgress(accountId)
      : Promise.resolve([]),
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? repo.listMuseSpaces(accountId)
      : Promise.resolve([]),
    accountId && accountId !== "acct_unauthenticated"
      ? repo.listConnectedStorages(accountId)
      : Promise.resolve([]),
    accountId && accountId !== "acct_unauthenticated"
      ? repo.listNotifications({
          limit: 30,
          accountId,
          since: notificationWindowSince(),
        })
      : Promise.resolve([]),
  ]);

  const playedSet = new Set<number>();
  for (const row of progressRows) {
    if (row.played) playedSet.add(row.tmdbId);
  }

  const tonightRecord = storedSpaces.find((s) => s.slug === "tonight");
  const tonightRecipe = parseSpaceRecipe(tonightRecord?.specJson, "今晚片单");

  const customSpaces: CustomSpaceView[] = storedSpaces
    .filter((s) => s.status === "active" && s.slug !== "tonight" && s.slug !== "schedule" && s.slug !== "health")
    .map((s) => ({
      slug: s.slug,
      title: s.title,
      recipe: parseSpaceRecipe(s.specJson, s.title),
      updatedAt: s.updatedAt,
    }));

  const airingShows = lib.posterEntries.filter((e) => e.airing && e.type !== "movie");
  const reservedMovies = lib.posterEntries.filter((e) => e.state === "reserved");
  const partialTitles = lib.posterEntries.filter((e) => e.state === "partial" && !e.airing);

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

  const mappedNotices: SpaceNoticeItem[] = notifications
    .filter((n) => n.kind !== "already_current")
    .map((n) => {
      const isWarn =
        n.kind === "transfer_failed" ||
        n.kind === "no_coverage" ||
        n.kind === "foreign_work_detected" ||
        n.report?.status === "failed" ||
        n.report?.status === "partial" ||
        n.report?.status === "no_coverage";
      return {
        id: n.id,
        tmdbId: n.report?.tmdbId ?? null,
        title: n.report?.titleName ?? n.title,
        headline: n.report?.lines[0] ?? n.body,
        kind: n.kind,
        tone: isWarn ? "warn" : "ok",
        posterPath: n.report?.posterPath ?? null,
        createdAt: n.createdAt,
      };
    });

  return {
    libraryEntries: lib.posterEntries,
    playedTmdbIds: [...playedSet],
    tonightRecipe,
    customSpaces,
    airingShows,
    reservedMovies,
    partialTitles,
    drives,
    actionableNotices: mappedNotices.filter((n) => n.tone === "warn").slice(0, 6),
    recentNotices: mappedNotices.slice(0, 8),
    libraryCount: lib.libraryCount,
    hasSpaceAttention: lib.hasSpaceAttention,
  };
}
