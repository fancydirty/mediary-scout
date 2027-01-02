import { airDateParts, broadcastMetadataStatus, isEpisodeAired, todayInShanghai } from "./episode-airing.js";
import { normalizeGenreIds } from "./sync/genres.js";
import type { MergedSourceHealth } from "./resource-source-health.js";
import type { DiscoveryObservation, DiscoveryOrigin } from "./discovery-evidence.js";

/**
 * The implicit account that owns all data in a single-user (multi-user disabled)
 * deployment, and the fail-closed default everywhere an account is not explicitly
 * supplied. §7 multi-account scopes tracking data by account_id; single-user is
 * simply "one account, auto-logged-in" — there is no separate code path.
 */
export const DEFAULT_ACCOUNT_ID = "acct_default";

/** Hides rows the previous janitor wrote (`staging-janitor:<storageId>` inbox runs). */
export function isStagingJanitorId(id: string): boolean {
  return id.startsWith("staging-janitor");
}

export type MediaType = "movie" | "tv" | "anime";
export type SeasonStatus = "active" | "completed";
/** The broadcast boundary, independent of which files the account owns. */
export type SeasonBroadcastStatus = "ongoing" | "ended";
export type LatestAiredSource = "metadata" | "manual" | "unknown";
export type AirStatus = "aired" | "unaired" | "unknown";
export type MetadataStatus = "confirmed" | "provider_ahead" | "storage_only";
/** `replace_request` = a user message asking the agent to swap a bad resource
 *  (packages/workflow/src/replace-request.ts); it covers every tracked season. */
/** `staging_recovery` = a silent janitor run that judges one leftover staging dir.
 *  Users never see it (no notification, no activity row). */
export type WorkflowKind =
  | "type1_package_init"
  | "type2_init"
  | "type3_monitor"
  | "movie_init"
  | "replace_request"
  | "staging_recovery";

/** Runs of this kind stay off every user-facing list (activity, library, show page). */
export function isUserVisibleWorkflowKind(kind: WorkflowKind): boolean {
  return kind !== "staging_recovery";
}

/** Notice kinds a user must never see. Applied inside the notification queries,
 *  before the limit, so a leftover row cannot crowd out a real one. */
export const HIDDEN_NOTIFICATION_KINDS = ["staging_leftover", "staging_recovery"] as const;

export function isUserVisibleNotificationKind(kind: string): boolean {
  return !(HIDDEN_NOTIFICATION_KINDS as readonly string[]).includes(kind);
}
export type WorkflowStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "partial"
  | "no_coverage"
  /** A reserved (未上映) movie: tracked so the daily patrol can collect it when it
   *  releases, but NOT queued/running — the worker never claims it and it is not an
   *  "active" run (see isActiveWorkflowStatus). The air-time gate runs the agent. */
  | "reserved";
export type ResourceType = "115" | "magnet" | "manual" | "quark" | "uc" | "tianyi" | "123" | "guangya" | "pikpak";
export type TransferStatus = "succeeded" | "failed" | "no_target_change";
export type Confidence = "low" | "medium" | "high";

export interface MediaTitle {
  id: string;
  tmdbId: number;
  type: MediaType;
  title: string;
  originalTitle: string;
  year: number;
  aliases: string[];
  /** TMDB origin_country (e.g. ["JP"], ["CN"]) — drives the per-media-type search
   *  recipe (searchProfile) for tv/anime, and lets the movie agent skip the 中文
   *  subtitle floor for 国产片 (CN-origin). Set for tv/anime AND movies (movie
   *  search itself stays origin-independent); absent only for demo titles. */
  originCountries?: string[];
  /** Portable TMDB genre IDs. Absent = unknown; [] = explicitly none. */
  genres?: number[];
  /** TMDB release date (YYYY-MM-DD) for a movie — the air-time gate for reserve:
   *  an unreleased film (date in the future) is reserved, not acquired, until it
   *  releases. Absent/null for TV and for movies TMDB has no date for. */
  releaseDate?: string | null;
  /** Scraped artwork/metadata — durable product state, read straight from the DB. */
  posterPath?: string | null;
  backdropPath?: string | null;
  overview?: string;
}

export interface TrackedSeason {
  id: string;
  mediaTitleId: string;
  seasonNumber: number;
  status: SeasonStatus;
  /** Absent on older rows and providers without season boundary evidence. */
  broadcastStatus?: SeasonBroadcastStatus;
  qualityPreference: string;
  storageDirectoryId: string;
  /** Last calibrated directory assignment. An empty ID in this epoch is intentional. */
  directoryEpoch?: string;
  totalEpisodes: number;
  latestAiredEpisode: number;
  /** Undated episodes use the actual summary, never the highest dated episode. */
  summaryAiredEpisode?: number;
  /** Last authoritative season lookup, used to fence older cached dates. */
  scheduleCheckedAt?: string;
  latestAiredSource: LatestAiredSource;
}

export interface EpisodeState {
  trackedSeasonId: string;
  airDateCheckedAt?: string;
  episodeCode: string;
  airDate: string | null;
  title: string;
  airStatus: AirStatus;
  obtained: boolean;
  metadataStatus: MetadataStatus;
  verifiedFileIds: string[];
}

/** Live, cleaned agent progress written mid-run for the activity page's ticker +
 *  rough bar. Absent until the run starts producing work; `percent` is clamped
 *  monotonic on write. Not authoritative for anything — purely a display signal. */
export interface WorkflowRunProgress {
  /** Cleaned 中文 line of what the agent is doing now (no ids/paths). */
  activity: string;
  /** Coarse pipeline phase (AgentPhase): search/pick/transfer/verify/organize/mark/finalize. */
  phase: string;
  /** Rough 0–100 progress, phase-weighted + monotonic. */
  percent: number;
  updatedAt: string;
  /** Real sub-fraction headline when known (episodes obtained / needed this run). */
  obtained?: number;
  needed?: number;
}

export interface WorkflowRun {
  /** A manual gap fill owns no tracking rows, even when it is cancelled. */
  repair?: { seasonNumber?: number };
  id: string;
  kind: WorkflowKind;
  status: WorkflowStatus;
  trackedSeasonId: string;
  startedAt: string;
  finishedAt: string | null;
  auditEvents: AuditEvent[];
  progress?: WorkflowRunProgress;
  /** Count of automatic retries already performed for a transient failure.
   *  Absent/0 = never auto-requeued. Capped at AUTO_REQUEUE_MAX. */
  autoRequeueCount?: number;
  /** Earliest ISO time the worker may re-claim this run. Set when auto-requeued
   *  (backoff); absent = immediately claimable. */
  nextAttemptAt?: string;
  /** How many times crash recovery has requeued this run from `running`→`queued`
   *  on worker start. Absent/0 = never orphan-recovered. Capped at
   *  ORPHAN_REQUEUE_MAX so a poison run cannot crash-loop the worker forever. */
  orphanRequeueCount?: number;
}

export interface AuditEvent {
  type: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface ResourceCandidate {
  id: string;
  snapshotId: string;
  index: number;
  title: string;
  type: ResourceType;
  source: string;
  /** All installations that supplied this link, including non-selected duplicates. */
  origins?: DiscoveryOrigin[];
  providerPayload: Record<string, unknown>;
}

export interface ResourceSnapshot {
  id: string;
  provider: string;
  keyword: string;
  candidates: ResourceCandidate[];
  createdAt: string;
  /** 本次搜索各源的健康态。可选：老快照与不关心健康态的 provider 不带此字段。
   *  缺失时按 healthy 处理（向后兼容），因此新增判定必须显式检查而非假设存在。 */
  sourceHealth?: MergedSourceHealth;
  searches?: DiscoveryObservation[];
  /** Optional pre-agent filter trace (see SnapshotPrefilter). Absent when no filter ran. */
  prefilter?: SnapshotPrefilter;
}

/** Result of an optional pre-agent candidate filter (today: Jev). Rides the jsonb
 *  snapshot payload so dropped candidates stay auditable and future evals can be
 *  replayed from production data. `skipped` = fail-open (nothing was dropped). */
export interface SnapshotPrefilter {
  provider: "jev";
  model: string;
  /** applied = filtered; skipped = not attempted (nothing judgeable); failed = attempted and errored → fail-open, nothing dropped. */
  status: "applied" | "skipped" | "failed";
  /** Why the filter was not applied: skipped (nothing judgeable) or failed (judge
   *  error/timeout/circuit-open). Never contains secrets. */
  reason?: string;
  /** candidateId → P(refers to target) for every judged candidate, dropped ones included. */
  scores: Record<string, number>;
  dropped: Array<{ id: string; title: string; score: number }>;
  /** Candidates the judge scored below dropBelow but that were KEPT because their title
   *  contains the target title/alias verbatim (structural floor — the one unacceptable
   *  failure is dropping the right pack). Only present when non-empty. */
  floored?: Array<{ id: string; title: string; score: number }>;
  thresholds: { dropBelow: number; uncertainBelow: number };
  durationMs: number;
  inputTokens?: number;
  cost?: number;
  /** Chunks the judge could not answer (their candidates were kept unjudged). Only
   *  present when > 0; status stays "applied". */
  failedChunks?: number;
  /** candidateId → P(adult content) for every judged candidate. Only present when the
   *  judge answered the nsfw question. */
  nsfw?: Record<string, number>;
  /** Candidates removed as adult content (see isNsfwDrop) — a separate bucket from
   *  `dropped` (identity) so an audit can tell "wrong work" from "porn". `score` is the
   *  nsfw probability. Wins over the containment floor. Only present when non-empty. */
  nsfwDropped?: Array<{ id: string; title: string; score: number }>;
}

export interface AgentDecision {
  node: string;
  snapshotId: string;
  selectedCandidateIds: string[];
  episodeMapping: Record<string, string[]>;
  providerAheadEpisodeMapping: Record<string, string[]>;
  rejectedCandidateIds: string[];
  confidence: Confidence;
  reason: string;
}

/**
 * One agent tool call, captured live (pre-execution) for post-mortem复盘. Appended
 * incrementally so a run that crashes or aborts on a 115 budget throw still leaves its trace behind.
 * `phase` mirrors AgentPhase in acquisition-v2/activity.ts (inlined here to avoid a
 * domain→acquisition-v2 dependency).
 */
export interface AgentStep {
  ordinal: number;
  toolName: string;
  args: Record<string, unknown>;
  activity: string;
  phase: "search" | "pick" | "transfer" | "verify" | "organize" | "mark" | "finalize";
  /** Cumulative 115 API calls before this step ran (real 115 runs only; omitted otherwise). */
  apiCalls?: number;
  at: string;
}

export type CandidateDispositionKind = "selected" | "rejected" | "uncertain";

export interface CandidateDisposition {
  candidateId: string;
  disposition: CandidateDispositionKind;
  /** Episode codes this candidate covers; required non-empty for "selected". */
  episodes: string[];
  reason: string;
}

export interface AcquisitionPlan {
  node: string;
  /** Snapshot id observed in this planning run, or null when nothing covers the need. */
  selectedSnapshotId: string | null;
  searchedKeywords: string[];
  candidateDispositions: CandidateDisposition[];
  confidence: Confidence;
  reason: string;
}

export interface AcquisitionFailureEvidence {
  candidateId: string;
  candidateTitle: string;
  transferStatus: TransferStatus;
  providerMessage: string;
  episodesStillMissing: string[];
}

export interface TransferAttempt {
  id: string;
  workflowRunId: string;
  candidateId: string;
  status: TransferStatus;
  providerMessage: string;
  materializedFileIds: string[];
  /**
   * What became of the files this transfer materialized, counted at the end of
   * its run: kept = moved into a target dir (or landed in the movie dir) and
   * still there; thrownAway = deleted, discarded with staging, or left in
   * staging. Absent = not recorded (older runs, or nothing materialized).
   */
  fate?: { kept: number; thrownAway: number };
  /** The names those files actually landed under, parallel to materializedFileIds —
   *  set only by an executor that knows them and whose landing name can differ from
   *  the requested one (123 lands a taken name as `name(1).ext`). Absent = the
   *  requested name. */
  materializedNames?: string[];
}

export interface VerifiedFile {
  id: string;
  /** Provider content hash, e.g. PikPak GCID, not a whole-file SHA-1. */
  hash?: string;
  storageDirectoryId: string;
  name: string;
  sizeBytes: number;
  /**
   * The parsed episode code, or null for videos whose name exposes none (e.g.
   * movies). A file is a video by virtue of its media EXTENSION; the episode
   * code is optional metadata layered on top — TV coverage/dedup ignore nulls.
   */
  episodeCode: string | null;
  providerFileId: string;
}

/** Where a notification's run was triggered from — drives feed grouping. */
export type NotificationTrigger = "user" | "scheduled";

/**
 * Semantic state of an acquisition, surfaced to the user without the internal
 * Type 1/2/3 taxonomy. Crucially, `partial` means an AIRED episode is still
 * missing — unaired episodes never make a report look incomplete.
 */
export type NotificationReportStatus =
  | "complete" // completed series/season, fully obtained — graduated, no longer tracking
  | "acquired" // movie / one-off fully acquired
  | "airing" // still airing; obtained up to the latest aired episode, future auto-tracked
  | "partial" // a genuine aired gap remains
  | "no_coverage" // nothing found yet
  | "failed" // acquisition failed terminally (transient retries exhausted, or a hard error)
  | "retrying" // transient failure; an automatic retry is scheduled
  | "replaced"; // a user-requested replacement landed (the old file stays beside it)

/**
 * Structured acquisition report. The single source of wording: the web feed
 * renders it as native UI (status pill + chips) and the push channels render it
 * as emoji text — both are pure functions of this object.
 */
export interface NotificationReport {
  /** The workflow carrier does not imply a user pin. */
  intent?: "explicit" | "replace";
  requestedAt?: number;
  targetSeasons?: readonly number[];
  titleName: string;
  /** "第 1 季" for a single season; null for a whole-series rollup or a movie. */
  seasonLabel: string | null;
  status: NotificationReportStatus;
  /** 1–2 concise summary lines, e.g. ["已获取至最新第 12 集 · 后续更新自动追踪"]. */
  lines: string[];
  /** Episodes obtained THIS run (the daily-sweep additions). */
  newlyObtained: string[];
  /** Aired-but-not-obtained genuine gaps. Never includes unaired episodes. */
  realMissing: string[];
  /** TMDB poster path (e.g. "/abc.jpg"); rendered as an image in rich pushes via
   *  the TMDB CDN — no self-hosting. Null/absent → no poster. */
  posterPath?: string | null;
  /** For the tap-through link `{webBaseUrl}/show/{tmdbId}` (only when a public
   *  base URL is configured). */
  tmdbId?: number;
  mediaType?: MediaType;
  /** Movie release year, shown in the title as "标题 (年份)". */
  year?: number;
  /** Optional landing facts, shown when readily available. */
  fileCount?: number;
  totalBytes?: number;
  /** Size of ONLY the files newly obtained in this run (so daily digests don't
   *  display the whole-season average next to "新增 E04"). */
  newlyObtainedFileCount?: number;
  newlyObtainedBytes?: number;
  landingDir?: string;
  /** Short drive labels where files landed during this run (e.g. ["115"] or ["115", "123"]). */
  driveLabels?: string[];
  /** Standing selection preference text that was active when the agent searched/picked for this run. */
  selectionPreference?: string;
  /** Explicit causal metadata for replace-request continuations (R6.10).
   *  Never guess causality by title/day alone when linking a failed replace to a later copy. */
  replaceContext?: {
    requestedAt?: number;
    episodeTags?: readonly string[];
    requestId?: string;
    messageId?: string;
    originRunId?: string;
    originalDriveLabel?: string;
    originalSizeBytes?: number;
    originalStatus?: "present" | "missing" | "unverified";
    newDriveLabel?: string;
    newSizeBytes?: number;
    hasPending?: boolean;
    withdrawn?: boolean;
    whenLabel?: string;
  };
}

export interface NotificationEvent {
  id: string;
  workflowRunId: string;
  kind: string;
  title: string;
  body: string;
  createdAt: string;
  /** Absent on legacy/foreign-work events; generators set it going forward. */
  trigger?: NotificationTrigger;
  report?: NotificationReport;
  /** Connected storage ID of the workflow run that generated this notification (populated on read). */
  connectedStorageId?: string | null;
}

export function episodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
}

export function episodeNumberFromCode(code: string): number {
  const match = /^S\d{2}E(\d{2,})$/.exec(code);
  if (!match) {
    throw new Error(`Invalid episode code: ${code}`);
  }
  return Number(match[1]);
}

export function episodePartsFromCode(code: string): { seasonNumber: number; episodeNumber: number } {
  const match = /^S(\d{2,})E(\d{2,})$/.exec(code);
  if (!match) {
    throw new Error(`Invalid episode code: ${code}`);
  }
  return {
    seasonNumber: Number(match[1]),
    episodeNumber: Number(match[2]),
  };
}

/**
 * A movie persists as a degenerate single-"episode" season anchor so it reuses
 * the whole tracked-season machinery (repository, library wall, notifications)
 * with no parallel type system. The user never sees the anchor — only "已入库".
 * status is `completed` (no monitoring) and there is no real airing concept.
 */
/**
 * The reserve air-time gate. A movie is "unreleased" (→ reserve, don't run the
 * agent yet) only when it has a release date still in the FUTURE relative to now.
 * Missing/empty/null date → released (we never gate on the unknown; the patrol's
 * no_coverage retry already covers 已上映无源). Compared by calendar date
 * (YYYY-MM-DD lexicographic), so the day it releases it counts as released.
 */
export function isMovieUnreleased(releaseDate: string | null | undefined, now: string): boolean {
  if (!releaseDate) {
    return false;
  }
  const release = releaseDate.slice(0, 10);
  const today = now.slice(0, 10);
  return release > today;
}

export function movieAnchorSeason(input: {
  titleId: string;
  qualityPreference: string;
  storageDirectoryId: string;
}): TrackedSeason {
  return {
    id: `${input.titleId}_movie`,
    mediaTitleId: input.titleId,
    seasonNumber: 1,
    status: "completed",
    qualityPreference: input.qualityPreference,
    storageDirectoryId: input.storageDirectoryId,
    totalEpisodes: 1,
    latestAiredEpisode: 1,
    latestAiredSource: "manual",
  };
}

export function createEpisodeStates(input: {
  trackedSeasonId: string;
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
}): EpisodeState[] {
  return Array.from({ length: input.totalEpisodes }, (_, index) => {
    const episodeNumber = index + 1;
    return {
      trackedSeasonId: input.trackedSeasonId,
      episodeCode: episodeCode(input.seasonNumber, episodeNumber),
      airDate: null,
      title: `Episode ${episodeNumber}`,
      airStatus: episodeNumber <= input.latestAiredEpisode ? "aired" : "unaired",
      obtained: false,
      metadataStatus: "confirmed",
      verifiedFileIds: [],
    };
  });
}

/** A confirmed broadcast retires an earlier "ahead" marker even if no
 * files changed during this scan. Never mutate the persisted drive snapshot. */
export function reconcileEpisodeAiring(episode: EpisodeState, season: TrackedSeason, today: string): EpisodeState {
  if (episode.episodeCode === "MOVIE") return episode;
  const { seasonNumber, episodeNumber } = episodePartsFromCode(episode.episodeCode);
  if (seasonNumber !== season.seasonNumber) return episode;
  const aired = isEpisodeAired(episode.airDate, today, episodeNumber <= season.latestAiredEpisode);
  let airStatus: AirStatus = aired ? "aired" : "unaired";
  if (!aired && episodeNumber > season.totalEpisodes && !airDateParts(episode.airDate)) airStatus = "unknown";
  const metadataStatus = broadcastMetadataStatus(episode.metadataStatus, episode.obtained, aired);
  return { ...episode, airStatus, metadataStatus };
}

export function reconcileVerifiedFiles(input: {
  season: TrackedSeason;
  episodes: EpisodeState[];
  files: VerifiedFile[];
}): EpisodeState[] {
  const byCode = new Map(input.episodes.map((episode) => [episode.episodeCode, { ...episode }]));

  for (const file of input.files) {
    if (file.storageDirectoryId !== input.season.storageDirectoryId) {
      continue;
    }
    // Episode-less videos (movies, unparsed names) are real files but cannot map
    // to a TV episode — coverage tracking ignores them.
    if (file.episodeCode === null) {
      continue;
    }

    const existing = byCode.get(file.episodeCode);
    const episodeNumber = episodeNumberFromCode(file.episodeCode);
    const next: EpisodeState = existing ?? {
      trackedSeasonId: input.season.id,
      episodeCode: file.episodeCode,
      airDate: null,
      title: file.episodeCode,
      airStatus: episodeNumber <= input.season.latestAiredEpisode ? "aired" : "unknown",
      obtained: false,
      metadataStatus: "storage_only",
      verifiedFileIds: [],
    };

    byCode.set(file.episodeCode, {
      ...next,
      obtained: true,
      verifiedFileIds: Array.from(new Set([...next.verifiedFileIds, file.id])),
    });
  }

  const today = todayInShanghai();
  return Array.from(byCode.values(), ep => reconcileEpisodeAiring(ep, input.season, today)).sort((a, b) => {
    const aParts = episodePartsFromCode(a.episodeCode);
    const bParts = episodePartsFromCode(b.episodeCode);
    return aParts.seasonNumber - bParts.seasonNumber || aParts.episodeNumber - bParts.episodeNumber;
  });
}

/**
 * Per-season acquisition scope (which seasons, and how much of each, are in
 * play for a series/title-level acquisition). Relocated from the retired
 * pre-V2 `workflow.ts`; consumed by the V2 runner, queue commands, and worker.
 */
export interface AcquisitionSeasonScope {
  seasonNumber: number;
  broadcastStatus?: SeasonBroadcastStatus;
  totalEpisodes: number;
  latestAiredEpisode: number;
}

/** A file in a (recursively listed) provider package tree: path + handle + size. */
export interface PackageTreeFile {
  path: string;
  hash?: string;
  providerFileId: string;
  sizeBytes: number;
}

/** Identity + lifecycle timestamps a runner threads through a persisted workflow run. */
export interface WorkflowRunMetadata {
  pinned?: boolean;
  id: string;
  startedAt: string;
  finishedAt: string | null;
}

/**
 * Facts produced by a movie acquisition run. Relocated from the retired
 * pre-V2 `movie-workflow.ts`; the V2 movie path (`movie-workflow-v2.ts`,
 * `runner-v2.ts`) emits exactly this shape so runner/web/UI are unchanged.
 */
export interface MovieWorkflowResult {
  status: WorkflowStatus;
  title: MediaTitle;
  season: TrackedSeason;
  episodes: EpisodeState[];
  resourceSnapshots: ResourceSnapshot[];
  transferAttempts: TransferAttempt[];
  decisions: AgentDecision[];
  notification: NotificationEvent;
  notifications: NotificationEvent[];
  auditEvents: AuditEvent[];
}

export interface DriveSpaceCacheEntry {
  storageId: string;
  totalBytes: number;
  usedBytes: number;
  probedAt: string;
}

/** Physical availability of one drive copy, decoupled from `EpisodeState.obtained`
 *  (user intent / acquisition history). Marking a copy `missing_on_drive` hides it
 *  from Virtual Emby playback and triggers cross-drive failover WITHOUT causing
 *  daily patrol to re-download user-deleted files. */
export type EpisodeCopyFileStatus = "present" | "missing_on_drive";

/** One physical copy of an episode on a specific connected drive (`episode_copies`). */
export interface EpisodeCopySubtitleFile {
  fileId: string;
  name: string;
  sizeBytes: number;
}

export interface EpisodeCopy {
  trackedSeasonId: string;
  episodeCode: string;
  storageId: string;
  fileIds: string[];
  sizeBytes: number | null;
  quality: string | null;
  runId: string;
  recordedAt: string;
  /** Physical availability on this drive; legacy rows without it default to "present". */
  fileStatus?: EpisodeCopyFileStatus;
  /** ISO timestamp when physical availability was last verified/updated. */
  verifiedAt?: string | null;
  /** Bound same-directory external subtitle files. Legacy rows default to []. */
  subtitleFiles?: EpisodeCopySubtitleFile[];
  /** Source of the file-to-episode association; absent legacy rows behave as null. */
  bindingSource?: import("./episode-binding.js").EpisodeCopyBindingSource | null;
}

/** Legacy IDs can supplement an old partial receipt, but cannot override
 * a verified replacement, a file-level prune or a confirmed missing copy. */
export function supersedesLegacyFiles(copy: Pick<EpisodeCopy, "fileIds" | "fileStatus" | "verifiedAt">): boolean {
  return copy.fileStatus === "missing_on_drive" || Boolean(copy.verifiedAt && copy.fileIds.some(Boolean));
}

export function ownershipFileIds(copy: EpisodeCopy | undefined, episode: EpisodeState): string[] {
  return copy && (copy.fileStatus === "missing_on_drive" || copy.fileIds.length)
    ? [...copy.fileIds] : [...episode.verifiedFileIds];
}

/** Explicit video bindings form one ordered edition. Old unbound directory
 * backfills can instead contain several independent candidate videos. */
export function isMultipartBinding(copy: Pick<EpisodeCopy, "fileIds" | "bindingSource">) {
  return copy.fileIds.length > 1 && (copy.bindingSource === "agent" || copy.bindingSource === "directory_mapper");
}

/** Compute a file-level invalidation from the current row, never the
 * player's stale candidate list. A last-file tombstone retains its ID so a
 * later restoration can be confirmed without parsing a new filename. */
export function pruneMissingFile(
  copy: Pick<EpisodeCopy, "fileIds" | "fileStatus" | "verifiedAt" | "bindingSource"> | undefined,
  episode: EpisodeState | undefined,
  fileId: string,
): { fileIds: string[]; fileStatus: EpisodeCopyFileStatus } | null {
  if (copy?.fileStatus === "missing_on_drive") return null;
  const ids = new Set(copy?.fileIds ?? []);
  if (episode?.obtained && !ids.size) {
    for (const id of episode.verifiedFileIds ?? []) if (id) ids.add(id);
  }
  if (!ids.delete(fileId)) return null;
  if (copy && isMultipartBinding(copy)) return { fileIds: [...copy.fileIds], fileStatus: "missing_on_drive" };
  return ids.size ? { fileIds: [...ids], fileStatus: "present" } : { fileIds: [fileId], fileStatus: "missing_on_drive" };
}

/** Per-account watch progress & played state, synced by Virtual Emby and shown in the UI. */
export interface PlaybackProgress {
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  /** 1 for movies, 1..N for tv/anime. */
  seasonNumber: number;
  /** 1 for movies, 1..N for tv/anime. */
  episodeNumber: number;
  /** Playback position in Emby ticks (10,000,000 ticks = 1 second). */
  positionTicks: number;
  /** Total media duration in Emby ticks (0 when unknown). */
  durationTicks: number;
  played: boolean;
  playCount: number;
  lastPlayedAt: string;
  /** Hybrid logical clock of the last explicit watch-progress reset. */
  resetAt?: string | null;
}

export type LocalSubtitleSource = "assrt" | "subdl" | "xunlei" | "upload" | "connector";
export type LocalSubtitleExt = "srt" | "ass" | "ssa" | "vtt" | "sup";
export type LocalSubtitleCodec = "subrip" | "ass" | "ssa" | "vtt" | "pgssub";

/** An external subtitle stored on the server's local persistent volume (shared across all 6 drives). */
export interface LocalSubtitle {
  id: string;
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  /** 0 for movies, >=1 for tv/anime. */
  seasonNumber: number;
  /** "MOVIE" for movies, "S01E01" etc. for tv/anime. */
  episodeCode: string;
  /** Sanitized display basename (e.g. "Breaking.Bad.S01E01.chs.ass"). */
  fileName: string;
  /** Safe relative path under the local subtitles root directory. */
  storageKey: string;
  ext: LocalSubtitleExt;
  codec: LocalSubtitleCodec;
  /** ISO-639-2 language code (e.g. "chi", "eng", "jpn", "und"). */
  language: string;
  /** Human-readable track title (e.g. "简英双语", "简体中文", "外挂字幕"). */
  title: string;
  isForced: boolean;
  isHearingImpaired: boolean;
  sizeBytes: number;
  sha256: string;
  source: LocalSubtitleSource;
  sourceRef?: string;
  createdAt: string;
}

export type MuseChannel = "web" | "telegram" | "wechat";

/** Persistent rolling summary & compaction cursor for an account's single continuous Muse thread. */
export interface MuseThreadRecord {
  accountId: string;
  /** Structured Chinese rolling summary of older compacted turns (goals, constraints, decisions, titles). */
  summary: string;
  /** ID of the newest `muse_messages` row folded into `summary` (empty string when none compacted yet). */
  compactedThroughId: string;
  /** Timestamp of `compactedThroughId` for monotonic `(createdAt, id)` cursor pagination past 200+ messages. */
  compactedThroughCreatedAt?: string;
  /** Last reported real prompt input token count from LLM usage for hybrid token budgeting. */
  lastPromptTokens?: number;
  /** Total count of historical turns condensed into `summary`. */
  compactedCount: number;
  updatedAt: string;
}

/** One persisted turn in an account's single continuous Muse main timeline. */
export interface MuseMessageRecord {
  id: string;
  accountId: string;
  role: "user" | "assistant";
  /** JSON-encoded array of AI SDK v6 UIMessage parts (text, tool invocations, outputs). */
  partsJson: string;
  channel: MuseChannel;
  createdAt: string;
}

export type MuseSpaceKind = "tonight" | "schedule" | "health" | "custom" | "collection";

/** A declarative living Space composed strictly from pre-built UI blocks + filter rules. */
export interface MuseSpaceRecord {
  id: string;
  accountId: string;
  slug: string;
  title: string;
  kind: MuseSpaceKind;
  /** Validated JSON recipe (filters + @json-render spec). */
  specJson: string;
  pinned: boolean;
  status: "active" | "archived";
  updatedAt: string;
}

/** Transparent, user-editable viewing taste / habit memory remembered by Muse. */
export interface UserMemoryRecord {
  id: string;
  accountId: string;
  key: string;
  content: string;
  updatedAt: string;
}

export type TmdbEnrichmentKind = "movie" | "tv";

export interface TmdbEnrichedPerson {
  id: number;
  name: string;
  role: string;
  type: "Actor" | "Director" | "Writer";
  profilePath: string | null;
}

export interface TmdbPersonKnownWork {
  tmdbId: number;
  mediaType: "movie" | "tv";
  title: string;
  year: number | null;
  character: string | null;
  posterPath: string | null;
}

export interface TmdbPersonDetail {
  id: number;
  name: string;
  originalName: string | null;
  biography: string | null;
  birthday: string | null;
  placeOfBirth: string | null;
  knownForDepartment: string | null;
  profilePath: string | null;
  knownFor: TmdbPersonKnownWork[];
}

export interface TmdbTitleEnrichment {
  /** Public season list from the same TV details response as the credits. */
  seasonSummaries?: AcquisitionSeasonScope[];
  /** Exact last broadcast from the title endpoint, independent of a season's schedule. */
  lastEpisodeToAir?: { seasonNumber: number; episodeNumber: number; airDate: string } | null;
  overview?: string;
  backdropPath?: string | null;
  tagline?: string;
  voteAverage?: number;
  runtimeMinutes?: number;
  releaseDate?: string;
  /** Raw TMDB status (e.g. "Returning Series", "Ended", "Canceled", "Released"). */
  status?: string;
  genres: string[];
  /** Numeric IDs from the same response, never inferred from display names. */
  genreIds?: number[];
  studios: string[];
  people: TmdbEnrichedPerson[];
}

export interface TmdbEpisodeEnrichment {
  episodeNumber: number;
  name: string;
  overview: string;
  airDate: string | null;
  runtimeMinutes: number | null;
  stillPath: string | null;
  voteAverage: number | null;
}

export interface TmdbSeasonEnrichment {
  /** Former dates of changed or withdrawn listings within the recent calendar. */
  priorAirDates?: Array<{ episodeNumber: number; airDate: string }>;
  seasonNumber: number;
  name: string;
  overview: string;
  airDate: string | null;
  posterPath: string | null;
  episodes: TmdbEpisodeEnrichment[];
}

/** Cached TMDB cinema metadata persisted in Postgres/SQLite for Virtual Emby DTOs & artwork.
 *  `seasonNumber === 0` stores title-level details + credits (`titleData`);
 *  `seasonNumber >= 1` stores TV/anime season poster/overview + per-episode metadata (`seasonData`). */
export type TmdbEnrichmentRecord =
  | {
      tmdbKind: TmdbEnrichmentKind;
      tmdbId: number;
      seasonNumber: 0;
      titleData: TmdbTitleEnrichment;
      seasonData?: undefined;
      fetchedAt: string;
    }
  | {
      tmdbKind: "tv";
      tmdbId: number;
      seasonNumber: number;
      seasonData: TmdbSeasonEnrichment;
      titleData?: undefined;
      fetchedAt: string;
    };

/** Lightweight freshness projection for progressive background warming (avoids deserializing full payloads). */
export interface TmdbEnrichmentMeta {
  /** Cached title-level genre IDs, when the row was parsed from a current response. */
  genreIds?: number[];
  broadcastChecked?: boolean;
  tmdbKind: TmdbEnrichmentKind;
  tmdbId: number;
  seasonNumber: number;
  status?: string;
  fetchedAt: string;
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (m[8] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) {
    return false;
  }
  // Verify exact calendar date (rejects rolled dates like Feb 30).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTitleEnrichmentPayload(value: unknown): value is TmdbTitleEnrichment {
  if (!isPlainObject(value)) return false;
  if (value.seasonSummaries !== undefined && (!Array.isArray(value.seasonSummaries) ||
      !value.seasonSummaries.every(s => isPlainObject(s) && Number.isSafeInteger(s.seasonNumber) &&
        Number(s.seasonNumber) > 0 && Number.isSafeInteger(s.totalEpisodes) && Number(s.totalEpisodes) > 0 &&
        Number.isSafeInteger(s.latestAiredEpisode) && Number(s.latestAiredEpisode) >= 0 &&
        (s.broadcastStatus === undefined || s.broadcastStatus === "ongoing" || s.broadcastStatus === "ended")))) return false;
  const last = value["lastEpisodeToAir"];
  if (last != null && (!isPlainObject(last) || !Number.isSafeInteger(last.seasonNumber) ||
      !Number.isSafeInteger(last.episodeNumber) || typeof last.airDate !== "string")) return false;
  for (const key of ["overview", "tagline", "releaseDate", "status"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  for (const key of ["voteAverage", "runtimeMinutes"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) return false;
  }
  if (value["backdropPath"] != null && typeof value["backdropPath"] !== "string") return false;
  if (!Array.isArray(value["genres"]) || !value["genres"].every((g) => typeof g === "string")) return false;
  if (value.genreIds !== undefined && !normalizeGenreIds(value.genreIds)) return false;
  if (!Array.isArray(value["studios"]) || !value["studios"].every((s) => typeof s === "string")) return false;
  if (!Array.isArray(value["people"])) return false;
  for (const p of value["people"]) {
    if (
      !isPlainObject(p) ||
      typeof p["id"] !== "number" ||
      !Number.isInteger(p["id"]) ||
      p["id"] <= 0 ||
      typeof p["name"] !== "string" ||
      typeof p["role"] !== "string" ||
      (p["type"] !== "Actor" && p["type"] !== "Director" && p["type"] !== "Writer") ||
      (p["profilePath"] !== null && typeof p["profilePath"] !== "string")
    ) {
      return false;
    }
  }
  return true;
}

function isValidSeasonEnrichmentPayload(value: unknown): value is TmdbSeasonEnrichment {
  if (!isPlainObject(value)) return false;
  if (
    typeof value["seasonNumber"] !== "number" ||
    !Number.isInteger(value["seasonNumber"]) ||
    value["seasonNumber"] < 1 ||
    typeof value["name"] !== "string" ||
    typeof value["overview"] !== "string"
  ) {
    return false;
  }
  if (value["airDate"] !== null && typeof value["airDate"] !== "string") return false;
  if (value["posterPath"] !== null && typeof value["posterPath"] !== "string") return false;
  const prior = value["priorAirDates"];
  if (prior !== undefined && (!Array.isArray(prior) || !prior.every(p => isPlainObject(p) &&
    Number.isSafeInteger(p.episodeNumber) && typeof p.airDate === "string"))) return false;
  if (!Array.isArray(value["episodes"])) return false;
  for (const ep of value["episodes"]) {
    if (
      !isPlainObject(ep) ||
      typeof ep["episodeNumber"] !== "number" ||
      !Number.isInteger(ep["episodeNumber"]) ||
      ep["episodeNumber"] < 1 ||
      typeof ep["name"] !== "string" ||
      typeof ep["overview"] !== "string" ||
      (ep["airDate"] !== null && typeof ep["airDate"] !== "string") ||
      (ep["runtimeMinutes"] !== null &&
        (typeof ep["runtimeMinutes"] !== "number" || !Number.isFinite(ep["runtimeMinutes"]))) ||
      (ep["stillPath"] !== null && typeof ep["stillPath"] !== "string") ||
      (ep["voteAverage"] !== null &&
        (typeof ep["voteAverage"] !== "number" || !Number.isFinite(ep["voteAverage"])))
    ) {
      return false;
    }
  }
  return true;
}

/** Validate and normalize a persisted `tmdb_enrichment_cache` row payload; returns null on corrupt shapes. */
export function decodeTmdbEnrichmentRow(input: {
  tmdbKind: unknown;
  tmdbId: unknown;
  seasonNumber: unknown;
  payload: unknown;
  fetchedAt: unknown;
}): TmdbEnrichmentRecord | null {
  if (input.tmdbKind !== "movie" && input.tmdbKind !== "tv") return null;
  const tmdbId = Number(input.tmdbId);
  const seasonNumber = Number(input.seasonNumber);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
    return null;
  }
  if (!isValidIsoTimestamp(input.fetchedAt)) {
    return null;
  }
  let parsed: unknown = input.payload;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (seasonNumber === 0) {
    if (!isValidTitleEnrichmentPayload(parsed)) return null;
    return {
      tmdbKind: input.tmdbKind,
      tmdbId,
      seasonNumber: 0,
      titleData: parsed,
      fetchedAt: input.fetchedAt,
    };
  }
  if (
    input.tmdbKind !== "tv" ||
    !isValidSeasonEnrichmentPayload(parsed) ||
    parsed.seasonNumber !== seasonNumber
  ) {
    return null;
  }
  return {
    tmdbKind: "tv",
    tmdbId,
    seasonNumber,
    seasonData: parsed,
    fetchedAt: input.fetchedAt,
  };
}

/** Reject malformed or mismatched `TmdbEnrichmentRecord` writes across all repository backends. */
export function assertValidTmdbEnrichmentRecord(record: TmdbEnrichmentRecord): void {
  const { tmdbId, seasonNumber } = record;
  if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
    throw new Error("INVALID_TMDB_ENRICHMENT_KEY: tmdbId must be a positive integer and seasonNumber >= 0");
  }
  if (!isValidIsoTimestamp(record.fetchedAt)) {
    throw new Error("INVALID_TMDB_ENRICHMENT_PAYLOAD: fetchedAt must be a valid ISO timestamp");
  }
  if (seasonNumber === 0) {
    if (record.seasonData !== undefined || !record.titleData || !isValidTitleEnrichmentPayload(record.titleData)) {
      throw new Error("INVALID_TMDB_ENRICHMENT_PAYLOAD: seasonNumber=0 requires valid titleData and no seasonData");
    }
  } else {
    if (
      record.tmdbKind !== "tv" ||
      record.titleData !== undefined ||
      !record.seasonData ||
      !isValidSeasonEnrichmentPayload(record.seasonData) ||
      record.seasonData.seasonNumber !== seasonNumber
    ) {
      throw new Error(
        "INVALID_TMDB_ENRICHMENT_PAYLOAD: seasonNumber>=1 requires tmdbKind='tv', matching seasonData, and no titleData",
      );
    }
  }
}

/** Cross-drive union summary for one episode of a tracked season (C9). */
export interface CrossDriveEpisodeOwnership {
  /** A drive can know a scheduled episode without owning a file. */
  schedule?: Pick<EpisodeState, "airDate" | "airDateCheckedAt" | "title">;
  episodeCode: string;
  obtained: boolean;
  metadataStatus: MetadataStatus;
  drives: Array<{
    storageId: string;
    fileIds: string[];
    sizeBytes: number | null;
    quality: string | null;
    fileStatus?: EpisodeCopyFileStatus;
    verifiedAt?: string | null;
  }>;
}

/** 30-minute TTL for cached drive space numbers (`drive_space_cache`). */
export const DRIVE_SPACE_CACHE_TTL_MS = 30 * 60 * 1000;

/** Account-setting key storing the user's preferred drive order (JSON `string[]` of storageIds). */
export const DRIVE_ORDER_SETTING_KEY = "drive_order";

/** Order a list of drives by a user-configured `drive_order` array. Any drive not
 *  named in `order` keeps its relative `createdAt` (connection-order) position after
 *  the ordered ones. Pure & deterministic. */
export function sortDrivesByOrder<T extends { id: string; createdAt?: string }>(
  drives: readonly T[],
  order: readonly string[] | null | undefined,
): T[] {
  const rank = new Map<string, number>();
  order?.forEach((id, idx) => {
    if (typeof id === "string" && id && !rank.has(id)) {
      rank.set(id, idx);
    }
  });
  return [...drives].sort((a, b) => {
    const rA = rank.get(a.id);
    const rB = rank.get(b.id);
    if (rA !== undefined && rB !== undefined) return rA - rB;
    if (rA !== undefined) return -1;
    if (rB !== undefined) return 1;
    if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
      return a.createdAt.localeCompare(b.createdAt);
    }
    return 0;
  });
}

/** Format drive space into a concise human-readable Chinese string for settings cards
 *  and agent context. Negative remaining bytes (over-quota) are preserved explicitly,
 *  never clamped to zero. */
export function formatDriveSpaceSummary(
  space: { totalBytes: number; usedBytes: number } | null | undefined,
): {
  remainingBytes: number | null;
  overQuota: boolean;
  badgeText: string;
  agentText: string;
} {
  if (space?.totalBytes === -1 && Number.isFinite(space.usedBytes) && space.usedBytes >= 0) {
    const text = `已用 ${formatByteSize(space.usedBytes)}（不限容量）`;
    return { remainingBytes: null, overQuota: false, badgeText: text, agentText: text };
  }
  if (!space || !Number.isFinite(space.totalBytes) || !Number.isFinite(space.usedBytes) || space.totalBytes <= 0) {
    return {
      remainingBytes: null,
      overQuota: false,
      badgeText: "容量未知",
      agentText: "容量未知",
    };
  }
  const remainingBytes = space.totalBytes - space.usedBytes;
  const overQuota = remainingBytes <= 0;
  if (overQuota) {
    const exceededLabel = formatByteSize(Math.abs(remainingBytes));
    return {
      remainingBytes,
      overQuota: true,
      badgeText: remainingBytes < 0
        ? `已超额 ${exceededLabel}（共 ${formatByteSize(space.totalBytes)}）`
        : `空间已满（共 ${formatByteSize(space.totalBytes)}）`,
      agentText: remainingBytes < 0
        ? `已超配额 ${exceededLabel}（总额 ${formatByteSize(space.totalBytes)}，已用 ${formatByteSize(space.usedBytes)}）— 禁止写入`
        : `剩余 0 B（已满）— 禁止写入`,
    };
  }
  return {
    remainingBytes,
    overQuota: false,
    badgeText: `剩余 ${formatByteSize(remainingBytes)} / ${formatByteSize(space.totalBytes)}`,
    agentText: `剩余 ${formatByteSize(remainingBytes)}（总额 ${formatByteSize(space.totalBytes)}）`,
  };
}

/** Strict finite number coercion for JSON API responses: accepts only finite
 *  numbers or non-empty numeric strings (rejects null, booleans, "", whitespace). */
export function parseFiniteMetric(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : Number.NaN;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

export function formatByteSize(bytes: number): string {
  const abs = Math.abs(bytes);
  const sign = bytes < 0 ? "-" : "";
  const TB = 1024 ** 4;
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  if (abs >= TB) {
    return `${sign}${(abs / TB).toFixed(2)} TB`;
  }
  if (abs >= GB) {
    return `${sign}${(abs / GB).toFixed(1)} GB`;
  }
  if (abs >= MB) {
    return `${sign}${(abs / MB).toFixed(1)} MB`;
  }
  return `${sign}${Math.round(abs)} B`;
}

/** Compare episode codes numerically by (season, episode) when possible,
 *  falling back to lexicographic comparison for non-standard codes. */
export function compareEpisodeCodes(a: string, b: string): number {
  const mA = /^S(\d+)E(\d+)$/.exec(a);
  const mB = /^S(\d+)E(\d+)$/.exec(b);
  if (mA && mB) {
    const sDiff = Number(mA[1]) - Number(mB[1]);
    if (sDiff !== 0) return sDiff;
    return Number(mA[2]) - Number(mB[2]);
  }
  return a.localeCompare(b);
}

/** Build the cross-drive union of episode ownership from per-drive episode_states
 *  buckets and `episode_copies` rows.
 *  - `episode_states` is authoritative for drives that have a tracked bucket for
 *    this season under the account: an episode is obtained on that drive iff
 *    `ep.obtained === true`.
 *  - `episode_copies` provides `fileIds`, `sizeBytes`, and `quality` for those
 *    obtained episodes, and also contributes obtained episodes on drives owned by
 *    the account that do not have a separate `episode_states` bucket (unless the
 *    season was untracked across all buckets). */
export function buildCrossDriveEpisodeOwnership(input: {
  driveEpisodeBuckets: ReadonlyArray<{
    storageId: string;
    episodes: readonly EpisodeState[];
  }>;
  copies: readonly EpisodeCopy[];
  ownedStorageIds?: ReadonlySet<string>;
  unscopedStorageSentinel?: string;
}): CrossDriveEpisodeOwnership[] {
  const unscoped = input.unscopedStorageSentinel ?? "";
  const copyByEpisodeAndDrive = new Map<string, EpisodeCopy>();
  for (const c of input.copies) {
    copyByEpisodeAndDrive.set(`${c.episodeCode}::${c.storageId}`, c);
  }
  const latestRecordedAtByDrive = new Map<string, string>();
  for (const c of input.copies) {
    if (!c.recordedAt) continue;
    const prev = latestRecordedAtByDrive.get(c.storageId);
    if (!prev || c.recordedAt > prev) {
      latestRecordedAtByDrive.set(c.storageId, c.recordedAt);
    }
  }

  const byEpisode = new Map<string, CrossDriveEpisodeOwnership>();
  const bucketsSeen = new Set<string>();

  for (const bucket of input.driveEpisodeBuckets) {
    bucketsSeen.add(bucket.storageId);
    for (const ep of bucket.episodes) {
      let entry = byEpisode.get(ep.episodeCode);
      if (!entry) {
        entry = {
          episodeCode: ep.episodeCode,
          obtained: false,
          metadataStatus: ep.metadataStatus,
          drives: [],
        };
        byEpisode.set(ep.episodeCode, entry);
      }
      // Date evidence is independent of ownership. A newer checked date
      // supersedes an older one. Keep bucket order for equal freshness.
      const schedule = entry.schedule ??= { airDate: null, title: ep.title };
      const previousCheck = Date.parse(schedule.airDateCheckedAt ?? "");
      const checked = Date.parse(ep.airDateCheckedAt ?? "");
      if (ep.airDate && airDateParts(ep.airDate) && (!schedule.airDate ||
          (Number.isFinite(checked) && (!Number.isFinite(previousCheck) || checked > previousCheck)))) {
        schedule.airDate = ep.airDate;
        if (ep.airDateCheckedAt && Number.isFinite(checked)) schedule.airDateCheckedAt = ep.airDateCheckedAt;
        schedule.title = ep.title;
      }
      if (ep.obtained) {
        entry.obtained = true;
        if (ep.metadataStatus === "provider_ahead") {
          entry.metadataStatus = "provider_ahead";
        }
        if (bucket.storageId && bucket.storageId !== unscoped) {
          const copy = copyByEpisodeAndDrive.get(`${ep.episodeCode}::${bucket.storageId}`);
          if (!entry.drives.some((d) => d.storageId === bucket.storageId)) {
            entry.drives.push({
              storageId: bucket.storageId,
              fileIds: ownershipFileIds(copy, ep),
              sizeBytes: copy?.sizeBytes ?? null,
              quality: copy?.quality ?? null,
              ...(copy?.fileStatus === "missing_on_drive"
                ? {
                    fileStatus: copy.fileStatus,
                    ...(copy.verifiedAt ? { verifiedAt: copy.verifiedAt } : {}),
                  }
                : {}),
            });
          }
        }
      }
    }
  }

  // Only fold in episode_copies from drives that do NOT have an authoritative
  // episode_states bucket (or when no bucket listed that drive) AND belong to
  // the account, provided the season has at least one tracked bucket for the account.
  if (input.driveEpisodeBuckets.length > 0) {
    for (const c of input.copies) {
      if (input.ownedStorageIds && !input.ownedStorageIds.has(c.storageId)) {
        continue;
      }
      if (bucketsSeen.has(c.storageId)) {
        // Authoritative bucket already processed above: if ep.obtained was false
        // in that drive's episode_states, do NOT resurrect it from episode_copies.
        continue;
      }
      let entry = byEpisode.get(c.episodeCode);
      if (!entry) {
        entry = {
          episodeCode: c.episodeCode,
          obtained: true,
          metadataStatus: "confirmed",
          drives: [],
        };
        byEpisode.set(c.episodeCode, entry);
      } else {
        entry.obtained = true;
      }
      if (!entry.drives.some((d) => d.storageId === c.storageId)) {
        entry.drives.push({
          storageId: c.storageId,
          fileIds: [...c.fileIds],
          sizeBytes: c.sizeBytes,
          quality: c.quality,
          ...(c.fileStatus === "missing_on_drive"
            ? {
                fileStatus: c.fileStatus,
                ...(c.verifiedAt ? { verifiedAt: c.verifiedAt } : {}),
              }
            : {}),
        });
      }
    }
  }

  return [...byEpisode.values()]
    .map((entry) => {
      if (entry.drives.length <= 1 || latestRecordedAtByDrive.size === 0) {
        return entry;
      }
      const sortedDrives = [...entry.drives].sort((a, b) => {
        const recA =
          copyByEpisodeAndDrive.get(`${entry.episodeCode}::${a.storageId}`)?.recordedAt ??
          (byEpisode.size === 1 ? latestRecordedAtByDrive.get(a.storageId) : undefined) ??
          "";
        const recB =
          copyByEpisodeAndDrive.get(`${entry.episodeCode}::${b.storageId}`)?.recordedAt ??
          (byEpisode.size === 1 ? latestRecordedAtByDrive.get(b.storageId) : undefined) ??
          "";
        if (recA !== recB) {
          return recB.localeCompare(recA);
        }
        return 0;
      });
      return { ...entry, drives: sortedDrives };
    })
    .sort((a, b) => compareEpisodeCodes(a.episodeCode, b.episodeCode));
}

