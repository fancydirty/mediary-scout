import { episodeInSeason } from "./episode-continuation";
import { titleLogicalKey, toMediaNamespace } from "@media-track/workflow/sync";
import {
  DRIVE_ORDER_SETTING_KEY,
  buildEmbyItemId,
  createTmdbMetadataProvider,
  encodeEmbyMediaSourceId,
  episodePartsFromCode,
  formatPlaybackProgressLabel,
  getStorageBrand,
  getTrackedSeasonStatusView,
  isDirectRedirectProvider,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  prepareSeriesTarget,
  queueSeriesInitialization,
  queueTrackingInitialization,
  sortDrivesByOrder,
  currentEpisodeCodes,
  loadEpisodeCopies,
  supersedesLegacyFiles,
  type ConnectedStorage,
  type EpisodeCopy,
  type EpisodeCopyFileStatus,
  type EpisodeStatusCell,
  type MediaTitle,
  type PlaybackProgress,
  type PreparedSeriesTarget,
  type TrackedSeasonState,
  type WorkflowRepository,
  type WorkflowScope,
} from "@media-track/workflow";
import { findDemoCandidateByTmdbId } from "./demo-candidates";
import {
  aggregateAiring,
  aggregateStateFromSeasons,
  libraryWallAiring,
  libraryWallState,
  type LibraryWallStateValue,
  type TitleAggregateState,
} from "./title-aggregate";
import { createTtlMemo } from "./series-target-memo";
import { InMemoryJsonCache, PostgresMediaSearchCache, type DurableJsonCache } from "./tmdb-cache";
import {
  ensureDemoSeeded,
  acquireLlmPreflightError,
  checkQueueDiscovery,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
  movieTargetFromTmdbId,
  postgresConnectionString,
  queueCandidateTracking,
  resolveQueueStorage,
  type CandidateTrackingRequestResult,
} from "./workflow-runtime";

export type SheetEpisodeDisplayState =
  | "unavailable"
  | "playable"
  | "preparing"
  | "provider_ahead"
  | "missing_on_drive"
  | "missing_aired"
  | "unaired";

export interface EpisodeDriveBadge {
  multipart?: boolean;
  storageId: string;
  brandLabel?: string;
  label: string;
  sizeBytes: number | null;
  quality: string | null;
  fileStatus?: EpisodeCopyFileStatus;
  fileId?: string;
  mediaSourceId?: string;
  playable?: boolean;
  privateNetworkRequired?: true;
  codec?: string | null;
  hdr?: string | null;
  durationSeconds?: number | null;
  durationDiffSeconds?: number | null;
  cutEvidence?: string | null;
  audioSummary?: string | null;
}

export interface TitleHubEpisode extends EpisodeStatusCell {
  driveBadges?: EpisodeDriveBadge[];
  embyItemId?: string;
  allMissingOnDrive?: boolean;
  progressLabel?: string;
  realTitle?: string | null;
  stillPath?: string | null;
  overview?: string | null;
  runtimeMinutes?: number | null;
  sheetState?: SheetEpisodeDisplayState;
}

export interface TitleHubSeason {
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  tracked: boolean;
  /** TrackedSeason status when tracked. */
  status: "active" | "completed" | null;
  obtainedCount: number;
  missingAiredCount: number;
  trackedSeasonId: string | null;
  episodes: TitleHubEpisode[];
}

export type { TitleAggregateState };

type AcquisitionStatus = "queued" | "running";

function activeAcquisitionStatus(
  runs: Awaited<ReturnType<WorkflowRepository["listActiveWorkflowRuns"]>>,
  tmdbId: number,
  namespace: "tv" | "movie",
): AcquisitionStatus | undefined {
  let queued = false;
  for (const { title, workflowRun } of runs) {
    if (title.tmdbId !== tmdbId || toMediaNamespace(title.type) !== namespace || !isUserVisibleWorkflowKind(workflowRun.kind)) continue;
    if (workflowRun.status === "running") return "running";
    if (workflowRun.status === "queued") queued = true;
  }
  return queued ? "queued" : undefined;
}

export interface TitleHubView {
  kind: "tv";
  mediaType?: "tv" | "anime";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  genres?: string[];
  runtimeMinutes?: number | null;
  aggregate: TitleAggregateState;
  /** Orthogonal to `aggregate`: any tracked season still airing. A partial title
   *  that is also airing shows BOTH 部分入库 and 追更中. */
  airing: boolean;
  seasons: TitleHubSeason[];
  untrackedSeasonNumbers: number[];
  /** A queued/running acquisition for this title — disables all acquire buttons. */
  acquiring: boolean;
  acquisitionStatus?: AcquisitionStatus;
}

/** A movie has no seasons — its detail page is a single status, not a season grid. */
export interface MovieHubView {
  kind: "movie";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  genres?: string[];
  runtimeMinutes?: number | null;
  canReserve?: boolean;
  /** acquired=已入库, reserved=未上映已预定, acquiring=获取中, missing=已上映未获取, untracked=未追踪. */
  state: "acquired" | "reserved" | "acquiring" | "missing" | "untracked";
  acquiring: boolean;
  acquisitionStatus?: AcquisitionStatus;
  /** The film's file is in the library. Not the same as state "acquired": while a run
   *  of the film is queued or running (a user's replace request keeps the old file)
   *  the state reads 获取中. */
  obtained: boolean;
  /** Connected drives holding a copy of this movie (populated when obtained). */
  driveBadges?: EpisodeDriveBadge[];
  embyItemId?: string;
  allMissingOnDrive?: boolean;
  progressLabel?: string;
}

export type DetailView = TitleHubView | MovieHubView;

const SERIES_TARGET_TTL_MS = 6 * 60 * 60 * 1000;
/** A miss (unknown id, or TMDB timed out) must not be retried on the refresh
 *  that follows the load which just learned it. Short on purpose: a real
 *  outage should not hide season metadata for the success TTL. */
const SERIES_TARGET_MISS_TTL_MS = 60_000;
// L2: durable Postgres cache, so the season list + artwork survive restarts and
// the page renders from the DB instead of re-hitting TMDB on every cold load.
let durableTargetCache: DurableJsonCache | null = null;
function getDurableTargetCache(): DurableJsonCache {
  if (durableTargetCache) {
    return durableTargetCache;
  }
  // Desktop (SQLite) build has no Postgres — calling postgresConnectionString()
  // would throw, so the durable L2 degrades to an in-memory JSON cache (a lost
  // cache on restart is fine; L1 already resets per process).
  durableTargetCache = process.env.MEDIA_TRACK_SQLITE_PATH?.trim()
    ? new InMemoryJsonCache()
    : new PostgresMediaSearchCache({ connectionString: postgresConnectionString() });
  return durableTargetCache;
}

/** Live TMDB read, then a best-effort durable write. A write failure is logged
 *  and the prepared target is still returned, so the in-process memo can keep it. */
export async function loadSeriesTargetWithCache(
  tmdbId: number,
  durable: DurableJsonCache,
  fetchTarget: (tmdbId: number) => Promise<PreparedSeriesTarget | null>,
): Promise<PreparedSeriesTarget | null> {
  const fromDb = await durable.getJson<PreparedSeriesTarget>(`series-target:${tmdbId}`);
  if (fromDb) return fromDb;
  let value: PreparedSeriesTarget | null;
  try {
    value = await fetchTarget(tmdbId);
  } catch {
    return null;
  }
  try {
    await durable.setJson(`series-target:${tmdbId}`, value, SERIES_TARGET_TTL_MS);
  } catch (error) {
    console.error(
      `[media-track] series-target cache write failed for ${tmdbId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return value;
}

async function loadSeriesTarget(tmdbId: number, accountId?: string): Promise<PreparedSeriesTarget | null> {
  return loadSeriesTargetWithCache(tmdbId, getDurableTargetCache(), async (id) =>
    prepareSeriesTarget({
      tmdbId: id,
      qualityPreference: "4K",
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(accountId ?? await getCurrentAccountId()))),
    }),
  );
}

const seriesTargetMemo = createTtlMemo<PreparedSeriesTarget>({
  successTtlMs: SERIES_TARGET_TTL_MS,
  failureTtlMs: SERIES_TARGET_MISS_TTL_MS,
  load: loadSeriesTarget,
});

/**
 * Season metadata + artwork for a title, independent of tracking state.
 * Live TMDB when configured (cached 6h per title). A miss is remembered for a
 * minute so refresh does not wait on it again. A refetch that fails keeps the
 * last successful payload instead of blanking the season list. A durable-cache
 * write failure does not discard a live result. Demo candidates otherwise;
 * null when the title was never known.
 */
async function seriesTargetFor(tmdbId: number, accountId?: string): Promise<PreparedSeriesTarget | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    return accountId ? loadSeriesTarget(tmdbId, accountId) : seriesTargetMemo(tmdbId);
  }

  const candidate = findDemoCandidateByTmdbId(tmdbId);
  if (!candidate || candidate.mediaType !== "tv") {
    return null;
  }
  const title: MediaTitle = {
    id: `tmdb_tv_${candidate.tmdbId}`,
    tmdbId: candidate.tmdbId,
    type: "tv",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    aliases:
      candidate.originalTitle && candidate.originalTitle !== candidate.title
        ? [candidate.originalTitle]
        : [],
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    overview: candidate.overview,
  };
  return {
    title,
    seasons: candidate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.episodeCount,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    keyword: candidate.title.trim(),
  };
}

function driveBrandShortLabel(provider: string | undefined): string | undefined {
  if (provider && isRegisteredStorageProvider(provider)) {
    return getStorageBrand(provider).label.replace(/\s*(?:网盘|云盘)$/, "");
  }
  return undefined;
}

function driveBadgeLabel(provider: string | undefined, fallbackLabel?: string | null): string {
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    return fallbackLabel.trim();
  }
  const brand = driveBrandShortLabel(provider);
  if (brand) {
    return brand;
  }
  return provider ?? "网盘";
}

type CopyMetadata = Partial<Pick<EpisodeDriveBadge, "codec" | "hdr" | "durationSeconds" | "audioSummary">>;
type CopyFields = Pick<EpisodeCopy, "storageId" | "fileIds" | "sizeBytes" | "quality" | "fileStatus"> & CopyMetadata;
type RankedCopy = CopyFields & Pick<EpisodeCopy, "recordedAt">;
type DetailSource = { source: RankedCopy; badge: EpisodeDriveBadge; copy?: EpisodeCopy };

export function detailPlaybackAvailability(obtained: boolean, badges: readonly EpisodeDriveBadge[]) {
  // A tombstone is still evidence of prior ownership, but never a playback source.
  return {
    obtained: obtained || badges.length > 0,
    hasPlayableFile: badges.some((badge) => badge.playable),
    allMissingOnDrive: badges.length > 0 && badges.every((badge) => badge.fileStatus === "missing_on_drive"),
  };
}

export const loadDetailEpisodeCopies = loadEpisodeCopies;

export function createDetailSourceInventory(input: {
  copies: readonly EpisodeCopy[];
  storages: readonly ConnectedStorage[];
  driveOrderRaw: string | null;
  trackedStates: readonly TrackedSeasonState[];
  allowProxyStreams: boolean;
  isMovie?: boolean;
}) {
  let order: string[] = [];
  try {
    const parsed: unknown = JSON.parse(input.driveOrderRaw ?? "null");
    if (Array.isArray(parsed)) order = parsed.filter((id): id is string => typeof id === "string");
  } catch {
    // A malformed setting falls back to the provider and connection order.
  }
  const drives = sortDrivesByOrder(input.storages, order);
  const byId = new Map(drives.map((drive, rank) => [drive.id, { drive, rank }]));
  const isStoragePlayable = (id: string): boolean => {
    const storage = byId.get(id)?.drive;
    return Boolean(storage && storage.status !== "frozen" &&
      (input.allowProxyStreams || isDirectRedirectProvider(storage.provider)));
  };
  const badgeFor = (copy: CopyFields, fileId?: string): EpisodeDriveBadge => {
    const storage = byId.get(copy.storageId)?.drive;
    const brandLabel = driveBrandShortLabel(storage?.provider);
    const codec = typeof copy.codec === "string" && copy.codec.trim() ? copy.codec.trim() : undefined;
    const hdr = typeof copy.hdr === "string" && copy.hdr.trim() ? copy.hdr.trim() : undefined;
    const durationSeconds = typeof copy.durationSeconds === "number" && Number.isFinite(copy.durationSeconds) && copy.durationSeconds > 0
      ? copy.durationSeconds
      : undefined;
    const audioSummary = typeof copy.audioSummary === "string" && copy.audioSummary.trim() ? copy.audioSummary.trim() : undefined;
    return {
      storageId: copy.storageId,
      ...(brandLabel ? { brandLabel } : {}),
      label: driveBadgeLabel(storage?.provider, storage?.label),
      sizeBytes: copy.sizeBytes,
      ...(copy.fileIds.length > 1 && { multipart: true }),
      quality: copy.quality,
      ...(codec ? { codec } : {}),
      ...(hdr ? { hdr } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(audioSummary ? { audioSummary } : {}),
      ...(copy.fileStatus ? { fileStatus: copy.fileStatus } : {}),
      ...(fileId ? { fileId, mediaSourceId: encodeEmbyMediaSourceId(copy.storageId, fileId) } : {}),
      ...(fileId && copy.fileStatus !== "missing_on_drive" && storage?.status === "active" &&
        !input.allowProxyStreams && (storage.provider === "quark" || storage.provider === "uc") && { privateNetworkRequired: true }),
      playable: Boolean(fileId && copy.fileStatus !== "missing_on_drive" && isStoragePlayable(copy.storageId)),
    };
  };
  const compare = (a: RankedCopy, b: RankedCopy) => {
    const driveA = byId.get(a.storageId)!;
    const driveB = byId.get(b.storageId)!;
    const active = Number(driveB.drive.status === "active") - Number(driveA.drive.status === "active");
    const direct = Number(isDirectRedirectProvider(driveB.drive.provider)) -
      Number(isDirectRedirectProvider(driveA.drive.provider));
    // Match Virtual Emby: saved drive order, or direct delivery first when unconfigured.
    return active || (order.length === 0 ? direct : 0) || driveA.rank - driveB.rank ||
      (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) || b.recordedAt.localeCompare(a.recordedAt);
  };
  const sourceKey = (code: string) => input.isMovie ? "MOVIE" : code.toUpperCase();
  const entriesByCode = new Map<string, Map<string, DetailSource>>();
  const identity = (storageId: string, value?: string) => JSON.stringify([storageId, value]);
  const authoritativeCopies = new Set<string>();
  const add = (code: string, source: RankedCopy, fileId?: string, copy?: EpisodeCopy) => {
    const key = sourceKey(code);
    const entries = entriesByCode.get(key) ?? new Map<string, DetailSource>();
    const pair = identity(source.storageId, fileId);
    const existing = entries.get(pair);
    if (!existing || (existing.badge.fileStatus === "missing_on_drive" && source.fileStatus !== "missing_on_drive")) {
      entries.set(pair, { source, badge: badgeFor(source, fileId), ...(copy ? { copy } : {}) });
    }
    entriesByCode.set(key, entries);
  };
  // episode_copies are keyed by TMDB season, not account. Only expose sources
  // backed by this account's drives; each nonempty file ID is a separate stream.
  for (const copy of input.copies) {
    if (!byId.has(copy.storageId)) continue;
    const fileIds = copy.fileIds.filter(Boolean);
    if (supersedesLegacyFiles(copy)) authoritativeCopies.add(identity(copy.storageId, copy.episodeCode));
    if (copy.fileStatus === "missing_on_drive") {
      if (fileIds.length === 0) add(copy.episodeCode, copy, undefined, copy);
    }
    for (const fileId of fileIds) add(copy.episodeCode, copy, fileId, copy);
  }
  for (const state of input.trackedStates) {
    const storageId = state.connectedStorageId;
    const storage = storageId ? byId.get(storageId)?.drive : undefined;
    if (!storageId || !storage) continue;
    for (const ep of state.episodes) {
      if (!ep.obtained || authoritativeCopies.has(identity(storageId, ep.episodeCode))) continue;
      const legacy = { storageId, fileIds: ep.verifiedFileIds, sizeBytes: null,
        quality: state.season.qualityPreference || null, recordedAt: storage.createdAt };
      for (const fileId of ep.verifiedFileIds) {
        if (fileId) add(ep.episodeCode, legacy, fileId);
      }
    }
  }
  const sourcesByCode = new Map<string, Array<{ copy: EpisodeCopy; badge: EpisodeDriveBadge }>>();
  const badgesByCode = new Map<string, EpisodeDriveBadge[]>();
  for (const [key, entries] of entriesByCode) {
    const ranked = [...entries.values()].sort((a, b) => compare(a.source, b.source));
    badgesByCode.set(key, ranked.map(({ badge }) => badge));
    sourcesByCode.set(key, ranked.flatMap(({ copy, badge }) => copy ? [{ copy, badge }] : []));
  }
  return { sourcesByCode, badgesFor: (code: string) => badgesByCode.get(sourceKey(code)) ?? [] };
}

async function detailSourceInventory(
  repository: WorkflowRepository,
  accountId: string,
  trackedStates: readonly TrackedSeasonState[],
  allowProxyStreams: boolean,
  isMovie = false,
) {
  const [storages, copies, driveOrderRaw] = await Promise.all([
    repository.listConnectedStorages(accountId),
    loadDetailEpisodeCopies(repository, trackedStates.map((state) => state.season.id)),
    repository.getAccountSetting?.(accountId, DRIVE_ORDER_SETTING_KEY) ?? null,
  ]);
  return createDetailSourceInventory({
    copies, storages, driveOrderRaw, trackedStates, allowProxyStreams, isMovie,
  });
}

interface DetailOptions {
  allowProxyStreams?: boolean;
  /** Direct play uses only the tracked seasons. Browsing still discovers new ones. */
  playbackOnly?: boolean;
}

export async function getTitleHubView(
  tmdbId: number,
  storageId?: string,
  options?: DetailOptions,
): Promise<TitleHubView | null> {
  const allowProxyStreams = options?.allowProxyStreams ?? true;
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const trackedStates = (await repository.listTrackedSeasonStates(scope)).filter(
    // tv AND anime are season-shaped detail pages; only movies are excluded.
    (state) => state.title.tmdbId === tmdbId && state.title.type !== "movie",
  );
  const dbTitle = trackedStates[0]?.title;
  // The credits response also contains the public season list. Reuse it on
  // a cold desktop process without changing discovery's existing six-hour TTL.
  let target: Pick<PreparedSeriesTarget, "title" | "seasons"> | null = null;
  if (!options?.playbackOnly) {
    const cached = dbTitle && process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb"
      ? await repository.getTmdbEnrichment?.({ tmdbKind: "tv", tmdbId, seasonNumber: 0 }).catch(() => null)
      : null;
    const summaries = cached?.titleData?.seasonSummaries;
    const local = dbTitle && summaries?.length ? { title: dbTitle, seasons: summaries } : null;
    const isFreshLocalTarget = Boolean(
      local &&
      cached &&
      dbTitle?.posterPath &&
      Date.now() - Date.parse(cached.fetchedAt) < SERIES_TARGET_TTL_MS,
    );
    target = isFreshLocalTarget ? local : await seriesTargetFor(tmdbId) ?? local;
  }
  if (trackedStates.length === 0 && target === null) {
    return null;
  }

  const inventory = await detailSourceInventory(repository, scope.accountId, trackedStates, allowProxyStreams);

  const resolvedMediaType: "tv" | "anime" = dbTitle?.type === "anime" ? "anime" : "tv";
  const progressRows: PlaybackProgress[] = repository.listPlaybackProgress
    ? await repository.listPlaybackProgress(scope.accountId, { tmdbId, mediaType: resolvedMediaType })
    : [];
  const progressBySeasonEp = new Map<string, PlaybackProgress>();
  for (const row of progressRows) {
    if (row.tmdbId === tmdbId && row.mediaType === resolvedMediaType) {
      progressBySeasonEp.set(`${row.seasonNumber}::${row.episodeNumber}`, row);
    }
  }
  const meta = {
    title: dbTitle?.title ?? target?.title.title ?? `TMDB ${tmdbId}`,
    originalTitle: dbTitle?.originalTitle ?? target?.title.originalTitle ?? "",
    year: dbTitle?.year ?? target?.title.year ?? 0,
    overview: dbTitle?.overview ?? target?.title.overview ?? "",
    posterPath: dbTitle?.posterPath ?? target?.title.posterPath ?? null,
    backdropPath: dbTitle?.backdropPath ?? target?.title.backdropPath ?? null,
  };

  // Deduplicate tracked states by seasonNumber: when multiple drives track the same
  // season, getTrackedSeasonStatusView with scope.connectedStorageId === null merges
  // their obtained episodes across drives via obtainedEpisodesForSeason.
  const trackedBySeason = new Map<number, (typeof trackedStates)[number]>();
  const statesBySeason = new Map<number, typeof trackedStates>();
  for (const state of trackedStates) {
    const list = statesBySeason.get(state.season.seasonNumber) ?? [];
    list.push(state);
    statesBySeason.set(state.season.seasonNumber, list);
    const prev = trackedBySeason.get(state.season.seasonNumber);
    if (!prev || state.season.latestAiredEpisode > prev.season.latestAiredEpisode) {
      trackedBySeason.set(state.season.seasonNumber, state);
    }
  }
  const seasonNumbers = [
    ...new Set([
      ...(target?.seasons.map((season) => season.seasonNumber) ?? []),
      ...trackedStates.map((state) => state.season.seasonNumber),
    ]),
  ].sort((a, b) => a - b);

  const seasons: TitleHubSeason[] = [];
  for (const seasonNumber of seasonNumbers) {
    const tracked = trackedBySeason.get(seasonNumber);
    const targetSeason = target?.seasons.find((season) => season.seasonNumber === seasonNumber);
    if (tracked) {
      const seasonGroup = statesBySeason.get(seasonNumber) ?? [tracked];
      const view = await getTrackedSeasonStatusView({
        repository,
        trackedSeasonId: tracked.season.id,
        scope,
      });
      const episodesWithBadges: TitleHubEpisode[] = (view?.episodes ?? []).map((ep) => {
        const driveBadges = inventory.badgesFor(ep.episodeCode);
        const { obtained, hasPlayableFile, allMissingOnDrive } = detailPlaybackAvailability(ep.obtained, driveBadges);
        let episodeNumber = 0;
        try {
          episodeNumber = episodePartsFromCode(ep.episodeCode).episodeNumber;
        } catch {
          episodeNumber = 0;
        }
        const progressLabel =
          episodeNumber > 0
            ? formatPlaybackProgressLabel(progressBySeasonEp.get(`${seasonNumber}::${episodeNumber}`))
            : null;
        const embyItemId =
          hasPlayableFile && episodeNumber > 0
            ? buildEmbyItemId({
                kind: "episode",
                mediaType: resolvedMediaType,
                tmdbId,
                seasonNumber,
                episodeNumber,
              })
            : undefined;
        return {
          ...ep,
          obtained,
          ...(driveBadges.length > 0 ? { driveBadges } : {}),
          ...(embyItemId ? { embyItemId } : {}),
          ...(allMissingOnDrive ? { allMissingOnDrive: true } : {}),
          ...(progressLabel ? { progressLabel } : {}),
        };
      });
      const totalEpisodes = Math.max(targetSeason?.totalEpisodes ?? 0, view?.totalEpisodes ?? 0, ...seasonGroup.map(s => s.season.totalEpisodes));
      const latestAiredEpisode = tracked.season.latestAiredEpisode;
      const airedCount = Math.min(latestAiredEpisode, totalEpisodes);
      const { count: obtainedCount, missing } = seriesCoverage(episodesWithBadges.filter(ep => !ep.allMissingOnDrive), seasonNumber, airedCount);
      const allAiredObtained = totalEpisodes > 0 && latestAiredEpisode >= totalEpisodes && !missing;
      const allCompleted = seasonGroup.every((s) => s.season.status === "completed");
      seasons.push({
        seasonNumber,
        totalEpisodes,
        latestAiredEpisode,
        tracked: true,
        status: allCompleted || allAiredObtained ? "completed" : "active",
        obtainedCount,
        missingAiredCount: missing,
        trackedSeasonId: tracked.season.id,
        episodes: episodesWithBadges,
      });
    } else if (targetSeason) {
      seasons.push({
        seasonNumber,
        totalEpisodes: targetSeason.totalEpisodes,
        latestAiredEpisode: targetSeason.latestAiredEpisode,
        tracked: false,
        status: null,
        obtainedCount: 0,
        missingAiredCount: 0,
        trackedSeasonId: null,
        episodes: [],
      });
    }
  }

  const untrackedSeasonNumbers = seasons
    .filter((season) => !season.tracked)
    .map((season) => season.seasonNumber);
  const aggregate = aggregateStateFromSeasons(seasons);
  const airing = aggregateAiring(seasons);

  const acquisitionStatus = activeAcquisitionStatus(await repository.listActiveWorkflowRuns(scope), tmdbId, "tv");

  return {
    kind: "tv",
    ...(resolvedMediaType === "anime" ? { mediaType: "anime" as const } : {}),
    tmdbId,
    ...meta,
    aggregate,
    airing,
    seasons,
    untrackedSeasonNumbers,
    acquiring: Boolean(acquisitionStatus),
    ...(acquisitionStatus ? { acquisitionStatus } : {}),
  };
}

/** A typed link identifies one TMDB namespace. Only old links without a
 * namespace can fall through from a missing series to a movie. */
export async function getDetailView(
  tmdbId: number,
  storageId?: string,
  typeHint?: "movie" | "tv" | "anime",
  options?: DetailOptions,
): Promise<DetailView | null> {
  const allowProxyStreams = options?.allowProxyStreams ?? true;
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();

  if (typeHint === "tv" || typeHint === "anime") return getTitleHubView(tmdbId, storageId, options);

  const trackedForTitle = (await repository.listTrackedSeasonStates(scope)).filter(
    (state) => state.title.tmdbId === tmdbId,
  );
  const movieStates = trackedForTitle.filter((state) => state.title.type === "movie");
  if (movieStates.length > 0) {
    const movieState = movieStates[0]!;
    const acquisitionStatus = activeAcquisitionStatus(await repository.listActiveWorkflowRuns(scope), tmdbId, "movie");
    const inventory = await detailSourceInventory(repository, scope.accountId, movieStates, allowProxyStreams, true);
    const driveBadges = inventory.badgesFor("MOVIE");
    const { obtained, hasPlayableFile, allMissingOnDrive } = detailPlaybackAvailability(
      movieStates.some((s) => s.episodes.some((episode) => episode.obtained)) ||
        driveBadges.some((badge) => badge.fileStatus === "missing_on_drive"),
      driveBadges,
    );
    const movieProgress = repository.getPlaybackProgress
      ? await repository.getPlaybackProgress({
          accountId: scope.accountId,
          tmdbId,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
        })
      : null;
    const progressLabel = formatPlaybackProgressLabel(movieProgress);
    const embyItemId =
      obtained && hasPlayableFile
        ? buildEmbyItemId({ kind: "movie", tmdbId })
        : undefined;
    const reserved = isMovieUnreleased(movieState.title.releaseDate, now);
    const state = acquisitionStatus ? "acquiring" : reserved ? "reserved" : obtained ? "acquired" : "missing";
    return movieHubViewFromTitle(movieState.title, state, acquisitionStatus, obtained, driveBadges, {
      ...(embyItemId ? { embyItemId } : {}),
      ...(allMissingOnDrive ? { allMissingOnDrive: true } : {}),
      ...(progressLabel ? { progressLabel } : {}),
    });
  }

  const untrackedMovie = async (): Promise<DetailView | null> => {
    if (options?.playbackOnly) return null;
    const movieTarget = await movieTargetFromTmdbId(tmdbId);
    if (!movieTarget) {
      return null;
    }
    // Untracked stays untracked even if unreleased — `reserved` means tracked + waiting.
    return { ...movieHubViewFromTitle(movieTarget.title, "untracked", undefined, false),
      canReserve: isMovieUnreleased(movieTarget.title.releaseDate, now) };
  };

  if (typeHint === "movie") return untrackedMovie();
  return await getTitleHubView(tmdbId, storageId, options) ?? untrackedMovie();
}

function movieHubViewFromTitle(
  title: MediaTitle,
  state: MovieHubView["state"],
  acquisitionStatus: AcquisitionStatus | undefined,
  obtained: boolean,
  driveBadges?: EpisodeDriveBadge[],
  playback?: {
    embyItemId?: string;
    allMissingOnDrive?: boolean;
    progressLabel?: string;
  },
): MovieHubView {
  return {
    kind: "movie",
    tmdbId: title.tmdbId,
    title: title.title,
    originalTitle: title.originalTitle,
    year: title.year,
    overview: title.overview ?? "",
    posterPath: title.posterPath ?? null,
    backdropPath: title.backdropPath ?? null,
    releaseDate: title.releaseDate ?? null,
    state,
    acquiring: Boolean(acquisitionStatus),
    ...(acquisitionStatus ? { acquisitionStatus } : {}),
    obtained,
    ...(driveBadges && driveBadges.length > 0 ? { driveBadges } : {}),
    ...(playback?.embyItemId ? { embyItemId: playback.embyItemId } : {}),
    ...(playback?.allMissingOnDrive ? { allMissingOnDrive: true } : {}),
    ...(playback?.progressLabel ? { progressLabel: playback.progressLabel } : {}),
  };
}

export async function queueSeasonTracking(
  tmdbId: number,
  seasonNumber: number,
  storageId?: string,
  details?: { title: string },
): Promise<CandidateTrackingRequestResult> {
  const scope = await getActiveWorkspaceScope(storageId);
  return queueCandidateTracking(`tmdb_tv_${tmdbId}_s${seasonNumber}`, storageId, scope.accountId, details);
}

/**
 * "获取剩余": series initialization scoped to the seasons that have no
 * tracking state yet. Already-tracked seasons stay owned by their own
 * lifecycle (Type 3 for active ones); the reconcile step makes any
 * resource overlap harmless.
 */
export async function queueRemainingSeasons(tmdbId: number, storageId?: string): Promise<CandidateTrackingRequestResult> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const { routeMediarySyncAcquisition } = await import("./sync");
  return routeMediarySyncAcquisition({ repo: repository, accountId: scope.accountId, ...(storageId !== undefined ? { storageId } : {}),
    prepare: async () => {
      const target = await seriesTargetFor(tmdbId, scope.accountId);
      if (!target) return null;
      const { remaining } = await remainingTarget(tmdbId, scope, target);
      return { op: "track_remaining", target: { tmdbId, mediaType: target.title.type, title: target.title.title,
        candidateId: `tmdb_tv_${tmdbId}_s1`, seasonNumbers: remaining.map(season => season.seasonNumber) } };
    },
    runLocal: () => queueRemainingSeasonsLocal(tmdbId, storageId, scope.accountId, undefined, scope),
  });
}

async function remainingTarget(tmdbId: number, scope: WorkflowScope, target: PreparedSeriesTarget, seasonNumbers?: readonly number[]) {
  const tracked = new Set((await getWorkflowRepository().listTrackedSeasonStates(scope))
    .filter(state => state.title.tmdbId === tmdbId && state.title.type !== "movie").map(state => state.season.seasonNumber));
  return { remaining: target.seasons.filter(season => !tracked.has(season.seasonNumber) &&
    (seasonNumbers === undefined || seasonNumbers.includes(season.seasonNumber))) };
}

export async function queueRemainingSeasonsLocal(tmdbId: number, storageId: string | undefined, accountId: string,
  seasonNumbers?: readonly number[], resolvedScope?: WorkflowScope): Promise<Exclude<CandidateTrackingRequestResult, import("./sync/acquisition-router").RemoteAcquisitionReceipt>> {
  const repository = getWorkflowRepository();
  const scope = resolvedScope ?? { accountId, connectedStorageId: (await resolveQueueStorage(accountId, storageId, repository)).id };
  const llmError = await acquireLlmPreflightError(accountId);
  if (llmError) return { status: "unsupported", code: "llm_not_configured", message: llmError };
  await ensureDemoSeeded(repository);
  const target = await seriesTargetFor(tmdbId, accountId);
  if (!target) {
    return { status: "unsupported", message: "无法获取该剧的季信息。" };
  }
  const { remaining } = await remainingTarget(tmdbId, scope, target, seasonNumbers);
  if (remaining.length === 0) {
    return {
      status: "already_tracked",
      workflowRunId: null,
      trackedSeasonId: `tmdb_tv_${tmdbId}_s${target.seasons[0]?.seasonNumber ?? 1}`,
    };
  }
  const pinnedStorage = Boolean(storageId && storageId.trim());
  const queueWorkspace = await resolveQueueStorage(scope.accountId, storageId, repository);
  const blocked = await checkQueueDiscovery(repository, scope.accountId, queueWorkspace, storageId);
  if (blocked) return blocked;
  const request = await queueSeriesInitialization({
    title: target.title,
    seasons: remaining,
    keyword: target.keyword,
    repository,
    accountId: scope.accountId,
    connectedStorageId: queueWorkspace.id,
    ...(pinnedStorage ? { pinnedStorage: true } : {}),
  });
  return {
    status: request.status === "queued" ? "queued" : request.status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: `tmdb_tv_${tmdbId}_s${remaining[0]?.seasonNumber ?? 1}`,
  };
}

/** Count a numbered episode once across drives. Extra, unaired files are part
 * of the library, but cannot fill a different slot in this season or another. */
function seriesCoverage(episodes: readonly { episodeCode: string; obtained: boolean }[], season: number, aired: number) {
  const numbers = new Set<number>();
  let covered = 0;
  for (const ep of episodes) {
    if (!ep.obtained) continue;
    const n = episodeInSeason(ep.episodeCode, season);
    if (n === null || numbers.has(n)) continue;
    numbers.add(n);
    if (n <= aired) covered++;
  }
  return { count: numbers.size, missing: Math.max(0, aired - covered) };
}

export interface LibraryWallEntry {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
  seasonCount: number;
  obtainedEpisodes: number;
  totalAiredEpisodes: number;
  missingAiredCount?: number;
  /** Full season episode count (sum across seasons) — the "9" in 已获取/已播/共 6/6/9. */
  totalEpisodes: number;
  /** Set for an unreleased (reserved) movie; drives the 预定 badge + air date. */
  releaseDate: string | null;
  state: LibraryWallStateValue;
  /** Orthogonal to `state`: still releasing. A `partial` + `airing` card shows
   *  both ⚠️有缺集 and 追更中. */
  airing: boolean;
}

export interface LibraryTypeCounts {
  movie: number;
  tv: number;
  anime: number;
}

/** Poster-wall view of every tracked title. */
export async function getLibraryWall(storageId?: string, loaded?: {
  states: TrackedSeasonState[]; copies: EpisodeCopy[];
}): Promise<LibraryWallEntry[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();
  const states = loaded?.states ?? await repository.listTrackedSeasonStates(scope);
  const copies = loaded?.copies ?? await loadDetailEpisodeCopies(repository, states.map(s=>s.season.id));
  const bySeason = new Map<string, EpisodeCopy[]>();
  for (const copy of copies) {
    if (scope.connectedStorageId && copy.storageId !== scope.connectedStorageId) continue;
    const list = bySeason.get(copy.trackedSeasonId) ?? [];
    list.push(copy);
    bySeason.set(copy.trackedSeasonId, list);
  }
  const byTitle = new Map<string, typeof states>();
  for (const state of states) {
    const key = titleLogicalKey(toMediaNamespace(state.title.type), state.title.tmdbId);
    const list = byTitle.get(key) ?? [];
    list.push(state);
    byTitle.set(key, list);
  }

  const entries: LibraryWallEntry[] = [];
  for (const titleStates of byTitle.values()) {
    const title = titleStates[0]!.title;
    const { tmdbId } = title;
    let posterPath = title.posterPath ?? null;
    if (posterPath === null) {
      // Titles tracked before artwork persistence landed: enrich lazily
      // (cached 6h); future runs persist the poster with the title itself.
      // Movies and series resolve through different TMDB endpoints — routing a
      // movie id through the series resolver 404s, leaving the card blank.
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(tmdbId))?.title.posterPath ?? null;
    }
    let obtained = 0;
    let aired = 0;
    let missing = 0;
    let total = 0;
    let anyActive = false;
    // Group by seasonNumber so a season split across multiple drives is counted once,
    // with its obtained episodes unioned across drives.
    const bySeasonNum = new Map<number, typeof titleStates>();
    for (const state of titleStates) {
      const list = bySeasonNum.get(state.season.seasonNumber) ?? [];
      list.push(state);
      bySeasonNum.set(state.season.seasonNumber, list);
    }
    for (const seasonStates of bySeasonNum.values()) {
      const primary = seasonStates.reduce((best, cur) =>
        cur.season.latestAiredEpisode > best.season.latestAiredEpisode ? cur : best,
      );
      const seasonAired = Math.min(primary.season.latestAiredEpisode, primary.season.totalEpisodes);
      aired += seasonAired;
      total += primary.season.totalEpisodes;
      const rows = [...new Set(seasonStates.map(s => s.season.id))].flatMap(id => bySeason.get(id) ?? []);
      const episodes = seasonStates.flatMap(state => state.episodes);
      const inventory = currentEpisodeCodes(seasonStates, rows);
      const visible = episodes.filter(ep => inventory.has(ep.episodeCode));
      const coverage = title.type === "movie"
        ? { count: Number(visible.some(ep => ep.obtained)), missing: 0 }
        : seriesCoverage(visible, primary.season.seasonNumber, seasonAired);
      obtained += coverage.count;
      missing += coverage.missing;
      const allAiredObtained = primary.season.totalEpisodes > 0 &&
        primary.season.latestAiredEpisode >= primary.season.totalEpisodes &&
        (title.type === "movie" ? coverage.count >= seasonAired : !coverage.missing);
      if (!allAiredObtained && seasonStates.some((s) => s.season.status === "active")) {
        anyActive = true;
      }
    }
    // An unreleased movie is 预定 (reserved), not 有缺集 — its anchor reads aired=1
    // but it simply hasn't come out yet.
    const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, now);
    entries.push({
      tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      posterPath,
      seasonCount: bySeasonNum.size,
      obtainedEpisodes: obtained,
      totalAiredEpisodes: aired,
      totalEpisodes: total,
      releaseDate: title.releaseDate ?? null,
      ...(title.type !== "movie" ? { missingAiredCount: missing } : {}),
      state: libraryWallState({ obtained: title.type === "movie" ? obtained : aired - missing, aired, anyActive, unreleased }),
      airing: libraryWallAiring({ anyActive, unreleased }),
    });
  }
  return entries.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
}

export interface InProgressTitle {
  status?: "queued" | "running";
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
}

/**
 * Titles with an acquisition run still queued/running — they surface in the
 * library as non-clickable "获取中" poster placeholders until the run finishes
 * and the title materializes as a real card. A replace_request run is not one:
 * its title is already in the library, and those runs queue last and pile up
 * after each sweep — the card must still open the page, where the user edits or
 * withdraws the message (design §1 G2).
 */
export async function getInProgressTitles(storageId?: string, { fetchPosters = true } = {}): Promise<InProgressTitle[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const active = (await repository.listActiveWorkflowRuns(scope)).filter(
    (snapshot) => snapshot.workflowRun.kind !== "replace_request" && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );
  const byTmdb = new Map<string, InProgressTitle>();
  for (const snapshot of active) {
    const title = snapshot.title;
    const key = titleLogicalKey(toMediaNamespace(title.type), title.tmdbId);
    const previous = byTmdb.get(key);
    if (previous) {
      if (snapshot.workflowRun.status === "running") previous.status = "running";
      continue;
    }
    let posterPath = title.posterPath ?? null;
    if (posterPath === null && fetchPosters) {
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(title.tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(title.tmdbId))?.title.posterPath ?? null;
    }
    byTmdb.set(key, {
      status: snapshot.workflowRun.status === "running" ? "running" : "queued",
      tmdbId: title.tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      posterPath,
    });
  }
  return [...byTmdb.values()];
}

/** Get count of each media type in the library. */
export function getLibraryTypeCounts(entries: LibraryWallEntry[]): LibraryTypeCounts {
  return {
    movie: entries.filter((entry) => entry.type === "movie").length,
    tv: entries.filter((entry) => entry.type === "tv").length,
    anime: entries.filter((entry) => entry.type === "anime").length,
  };
}
