import { normalizeGenreIds, withTitleGenres } from "./sync/genres.js";
import { siblingSchedule } from "./season-sync.js";
import { isSyncDriveProvider } from "./sync/drive.js";
import {
  DEFAULT_ACCOUNT_ID,
  assertValidTmdbEnrichmentRecord,
  buildCrossDriveEpisodeOwnership,
  pruneMissingFile,
  compareEpisodeCodes,
  isStagingJanitorId,
  isUserVisibleNotificationKind,
  isUserVisibleWorkflowKind,
  type AgentDecision,
  type AgentStep,
  type CrossDriveEpisodeOwnership,
  type DriveSpaceCacheEntry,
  type EpisodeCopy,
  type EpisodeCopyFileStatus,
  type EpisodeState,
  type LocalSubtitle,
  type MediaTitle,
  type MediaType,
  type MuseMessageRecord,
  type MuseSpaceKind,
  type MuseSpaceRecord,
  type MuseThreadRecord,
  type NotificationEvent,
  type PlaybackProgress,
  type ResourceSnapshot,
  type TmdbEnrichmentKind,
  type TmdbEnrichmentMeta,
  type TmdbEnrichmentRecord,
  type TrackedSeason,
  type TransferAttempt,
  type UserMemoryRecord,
  type WorkflowKind,
  type WorkflowRun,
  type WorkflowRunProgress,
  type WorkflowStatus,
} from "./domain.js";
import { MAGNET_DEAD_LINK_TTL_MS } from "./acquisition-v2/dead-links.js";
import {
  distinctPlaybackEpisodes,
  evaluatePlaybackReportDecision,
  normalizePlaybackWriterKey,
  playbackReportSessionId,
  playbackWriterKeyString,
  type PlaybackEpisodeMark,
  type PlaybackReportResult,
  type PlaybackReportWriteInput,
  type PlaybackWriterRecord,
  type PlaybackWriterSessionRecord,
} from "./playback-report.js";
import type { DeadLink, DeadLinkStore } from "./acquisition-v2/dead-links.js";
import {
  memoryDriveAllows,
  memoryFullError,
  memoryOtherDriveError,
  requireMemoryTitleKey,
  type AgentMemory,
  type AgentMemoryStore,
  type AgentMemorySummary,
} from "./agent-memory.js";
import {
  compareUserMessagesCreated,
  type EpisodeSource,
  type LandingSource,
  type LinkHistoryRow,
  type PendingReplacement,
  type RejectedResource,
  type UserMessage,
  type UserMessageScope,
  type UserRequestStore,
  readTransferFate,
  userMessageDrive,
} from "./user-requests.js";
import { LAN_AUTH_SETTING_KEY, type BrowserAccessChange } from "./account-credentials.js";
import type {
  Account,
  ConnectedStorage,
  Session,
  UpsertConnectedStorageInput,
} from "./account-credentials.js";
import { normalizeScope, scopeMatches, type ScopeArg, type WorkflowScope } from "./workflow-scope.js";

/**
 * Tree model: the value stored in `connected_storage_id` for the degenerate
 * "no concrete drive" case — a legacy single-drive write that passed null, or an
 * account with zero drives. Real tree-model writes always carry a real drive id
 * (queue resolves the active workspace / primary drive; the worker threads the
 * claimed run's drive), so this sentinel is a contained backstop, NEVER shown in
 * UI. Keeping the column non-null lets `connected_storage_id` join the primary key
 * so the SAME title can be tracked independently on multiple drives.
 */
export const UNSCOPED_STORAGE = "__unscoped__";
export const CUE_POSTER_PREVIEW_LIMIT = 3;

/** Which queued runs the worker may claim while others are running. */
export interface QueuedRunDriveFilter {
  /** Skip runs on these drives: they already have a run going. Never hides a run
   *  with no bound drive (that one is excludeUnbound's job). */
  excludeConnectedStorageIds?: readonly string[];
  /** Skip runs with no bound drive: they land on their account's default drive,
   *  which is not known here, so the worker only starts one when nothing else runs. */
  excludeUnbound?: boolean;
}

/** How the worker claims when several queued runs may go side by side. */
export interface QueueClaimOptions extends QueuedRunDriveFilter {
  /** Told the claimed run and its drive right after the claim, before the run starts,
   *  so the worker counts that drive as busy for its next claim. */
  onClaimed?: (claimed: { workflowRunId: string; connectedStorageId: string | null }) => void;
}

/** claimNextQueuedWorkflowRun with the worker's claim options. Every queued runner
 *  claims through this, so the options reach the repository whatever the kind. */
export async function claimNextQueuedRun(
  repository: Pick<WorkflowRepository, "claimNextQueuedWorkflowRun">,
  kind: WorkflowKind,
  now: string,
  claim: QueueClaimOptions | undefined,
): Promise<PersistedWorkflowRunSnapshot | null> {
  const claimed = await repository.claimNextQueuedWorkflowRun({
    kind,
    now,
    ...(claim?.excludeConnectedStorageIds === undefined ? {} : { excludeConnectedStorageIds: claim.excludeConnectedStorageIds }),
    ...(claim?.excludeUnbound === undefined ? {} : { excludeUnbound: claim.excludeUnbound }),
  });
  if (claimed) {
    claim?.onClaimed?.({ workflowRunId: claimed.workflowRun.id, connectedStorageId: claimed.connectedStorageId });
  }
  return claimed;
}

/** Whether `recordRunId` is run `runId` itself or one of its per-season records
 *  (`${runId}_s${n}`, written by the series/replace/recovery runners). A queued run's
 *  notifications ride on either. */
export function isRunOrItsSeasonRecord(recordRunId: string, runId: string): boolean {
  if (recordRunId === runId) return true;
  const prefix = `${runId}_s`;
  return recordRunId.startsWith(prefix) && /^\d+$/.test(recordRunId.slice(prefix.length));
}

/** Whether a queued run on `connectedStorageId` (null or the unscoped sentinel =
 *  no bound drive) passes the worker's drive filter. */
export function passesQueuedRunDriveFilter(connectedStorageId: string | null, filter: QueuedRunDriveFilter): boolean {
  const drive = connectedStorageId === UNSCOPED_STORAGE ? null : connectedStorageId;
  if (drive === null) return filter.excludeUnbound !== true;
  return !(filter.excludeConnectedStorageIds ?? []).includes(drive);
}

/**
 * Composite key for per-(season, drive) episode buckets / lookups. A season's
 * episodes belong to a specific drive; keying only by season id would let one
 * drive's episodes clobber or shadow another's. The NUL separator cannot appear
 * in ids; a null/undefined storage collapses to the sentinel so a key always exists.
 */
export function seasonScopeKey(seasonId: string, connectedStorageId: string | null | undefined): string {
  return `${seasonId}\u0000${connectedStorageId ?? UNSCOPED_STORAGE}`;
}

/** Which active runs of the same title refuse a reservation, or null when the
 *  reservation is not title-exclusive at all (see ReserveWorkflowRunInput).
 *  `blockIfTitleHasActiveRun` ignores `staging_recovery`: a leftover-staging run
 *  must not pin the title against a user action. Callers that must also wait
 *  for one (the janitor) pass it in `blockIfTitleHasActiveKinds`. */
export function titleBlockFilter(
  input: Pick<ReserveWorkflowRunInput, "blockIfTitleHasActiveRun" | "blockIfTitleHasActiveKinds">,
): ((run: Pick<WorkflowRun, "kind">) => boolean) | null {
  if (input.blockIfTitleHasActiveRun === true) return (run) => run.kind !== "staging_recovery";
  const kinds = input.blockIfTitleHasActiveKinds;
  if (kinds && kinds.length > 0) return (run) => kinds.includes(run.kind);
  return null;
}

/** Whether a reservation or a save refuses a (season, drive) that is no longer
 *  tracked: asked for directly, or implied by keepCurrentEpisodes (nothing to keep). */
export function reservationRequiresTrackedSeason(
  input: Pick<ReserveWorkflowRunInput, "requireTrackedSeason" | "keepCurrentEpisodes">,
): boolean {
  return input.requireTrackedSeason === true || input.keepCurrentEpisodes === true;
}

export interface PersistWorkflowRunSnapshotInput {
  /** Owning account. Optional at the call site (single-user = implicit
   *  acct_default); the repository stamps it onto the account_id column. */
  accountId?: string;
  /** Owning connected storage (workspace/drive). Optional at the call site
   *  (single-drive = null until backfill/binding); stamped onto the
   *  connected_storage_id column. The tree model isolates data by (account,
   *  storage). */
  connectedStorageId?: string | null;
  title: MediaTitle;
  season: TrackedSeason;
  workflowRun: WorkflowRun;
  episodes: EpisodeState[];
  resourceSnapshots: ResourceSnapshot[];
  decisions: AgentDecision[];
  transferAttempts: TransferAttempt[];
  notifications: NotificationEvent[];
}

type WorkflowRunReservationVersion = Pick<WorkflowRun, "startedAt" | "auditEvents">;

export function isSameRunningReservation(run: WorkflowRun | null | undefined, expected: WorkflowRunReservationVersion): boolean {
  // A queue claim can reuse both id and startedAt. Every reclaim appends audit events.
  return run?.status === "running" && run.startedAt === expected.startedAt &&
    run.auditEvents.length === expected.auditEvents.length;
}

export class WorkflowRunReservationLostError extends Error {
  override name = "WorkflowRunReservationLostError";
}

export interface SaveWorkflowRunSnapshotInput extends PersistWorkflowRunSnapshotInput {
  /** Write only the run, preserving existing title/season/episodes. Implies requireTrackedSeason. */
  keepCurrentEpisodes?: boolean;
  /** Write nothing if this (season, drive) is no longer tracked. */
  requireTrackedSeason?: boolean;
  /** Fence the write to this reservation. Throws WorkflowRunReservationLostError on mismatch. */
  expectedRunning?: WorkflowRunReservationVersion;
}

export interface PersistedWorkflowRunSnapshot extends PersistWorkflowRunSnapshotInput {
  /** Resolved owning account (always set — the worker uses it to load per-run
   *  credentials when it claims the run). */
  accountId: string;
  /** Resolved owning connected storage (workspace/drive); null for legacy/
   *  single-drive rows before backfill. The worker resolves the run's 网盘
   *  credentials from this. */
  connectedStorageId: string | null;
  obtainedEpisodes: string[];
  providerAheadEpisodes: string[];
}

export interface WorkflowRunActivity {
  workflowRun: WorkflowRun;
  title: MediaTitle;
  seasonNumber: number;
  connectedStorageId: string | null;
}

export interface WorkflowRunActivityQuery {
  accountId: string;
  finishedSince: string;
  limit: number;
}

/** The feed needs run/title/season headers, not full episode and agent snapshots. */
export function workflowRunActivitySql(sqlite: boolean): string {
  const param = (index: number) => sqlite ? "?" : `$${index}`;
  const field = (name: string) => sqlite ? `json_extract(w.payload, '$.${name}')` : `(w.payload->>'${name}')`;
  const active = `${field("status")} IN ('queued', 'running')`;
  const seasonNumber = sqlite ? "json_extract(s.payload, '$.seasonNumber')" : "(s.payload->>'seasonNumber')::integer";
  return `SELECT w.payload, w.connected_storage_id, t.payload AS title, ${seasonNumber} AS season_number
    FROM workflow_runs w
    JOIN tracked_seasons s ON s.id = w.tracked_season_id AND s.connected_storage_id = w.connected_storage_id AND s.account_id = w.account_id
    JOIN media_titles t ON t.id = s.media_title_id
    WHERE w.account_id = ${param(1)} AND ${field("kind")} <> 'staging_recovery'
    AND w.id NOT LIKE 'staging-janitor%' AND w.tracked_season_id NOT LIKE 'staging-janitor%'
    AND (${active} OR (${field("status")} IN ('succeeded', 'partial', 'failed', 'no_coverage') AND ${field("finishedAt")} >= ${param(2)}))
    ORDER BY CASE WHEN ${active} THEN 0 ELSE 1 END, COALESCE(${field("finishedAt")}, ${field("startedAt")}) DESC, w.id
    LIMIT ${param(3)}`;
}

export type GenreIndexTarget = Pick<MediaTitle, "id" | "type" | "tmdbId">;
export type GenreIndexFill = GenreIndexTarget & { accountId: string; genres: readonly number[] };

export interface TrackedSeasonState {
  /** Wider declared schedule on another drive. Keep the selected drive's
   * persisted season intact for callers that write it back. */
  maxTotalEpisodes?: number;
  /** Resolved owning account of this tracking record. */
  accountId: string;
  /** Resolved owning connected storage (workspace/drive); null for legacy rows.
   *  The cross-(account,storage) patrol resolves per-drive credentials from it. */
  connectedStorageId: string | null;
  title: MediaTitle;
  season: TrackedSeason;
  episodes: EpisodeState[];
}

export type PlaybackSeasonScope = Pick<PlaybackProgress, "accountId" | "mediaType" | "tmdbId"> & {
  seasonNumber?: number;
};
export type PlaybackSeason = Pick<TrackedSeasonState, "connectedStorageId" | "season" | "episodes">;

export interface ReserveWorkflowRunInput extends PersistWorkflowRunSnapshotInput {
  /** Commit a fresh patrol schedule to existing sibling drives in the same transaction. */
  refreshSiblingSchedules?: boolean;
  blockIfEpisodeStatesExist?: boolean;
  /**
   * Title-level mutual exclusion: refuse the reservation if any user-visible run
   * for the same media title is already active, regardless of season. A
   * `staging_recovery` does not count, queued or running, so a leftover-staging run
   * cannot pin the title against something the user asked for. That holds for
   * queue-drained user runs because the worker runs one job at a time: the user's
   * run starts after the recovery finishes, and a replace reservation writes no
   * episodes. Patrols are not queue-drained; they keep themselves out via
   * blockIfTitleHasActiveKinds. All seasons
   * of a title share one `Title (Year)/` show directory
   * and staging parent, so two concurrent acquisition runs would race on directory
   * creation, staging, and dedup. User-triggered acquisitions set this so a user
   * clicking "get S1", "get S2", "get S3" in quick succession can never spawn
   * overlapping writers on the same title.
   */
  blockIfTitleHasActiveRun?: boolean;
  /**
   * Narrower title-level exclusion: refuse only if an active run of one of these
   * kinds exists for the same (account, drive, title). The patrol sets
   * ["replace_request", "staging_recovery"]: either works the title's directories,
   * so a patrol beside it would race it, while patrol runs of other seasons must
   * not block each other. Checked under the same lock as blockIfTitleHasActiveRun.
   */
  blockIfTitleHasActiveKinds?: WorkflowKind[];
  /**
   * Refuse — `not_tracked`, nothing written — unless the (season, drive) is still
   * tracked when the reservation decides. For a caller that reserves from states it
   * read earlier (queueReplaceRequest, the patrol): the season may have been untracked
   * in between, and writing the run would track it again. Postgres checks it under the
   * title lock, which untrackTitle takes too; SQLite and InMemory decide synchronously.
   */
  requireTrackedSeason?: boolean;
  /**
   * Write ONLY the new run: the title, the season record and its episode states stay
   * exactly as stored when the reservation decides (the passed copies are not written).
   * For a caller that reserves from states it read earlier (queueReplaceRequest): a run
   * of that season that saved in between (an episode landed) must not be rolled back to
   * the stale copy. Decided in the same atomic section as the other checks. Implies
   * requireTrackedSeason: a season that is not tracked has nothing to keep.
   */
  keepCurrentEpisodes?: boolean;
  staleActiveRunStartedBefore?: string;
  staleFinishedAt?: string;
}

export type WorkflowRunReservationResult =
  | {
      status: "reserved";
      snapshot: PersistedWorkflowRunSnapshot;
    }
  | {
      status: "already_active";
      snapshot: PersistedWorkflowRunSnapshot;
    }
  | {
      status: "already_has_episode_state";
      episodes: EpisodeState[];
    }
  | {
      /** requireTrackedSeason was set and the (season, drive) is no longer tracked. */
      status: "not_tracked";
    };

export interface SyncStateKey { accountId: string; coll: string; logicalKey: string }
export interface SyncStateRow extends SyncStateKey {
  remoteRev: number;
  localHash: string;
  pushedHash: string | null;
  envelopeJson: string;
  updatedAt: string;
  /** Hash of materialized application data, which can differ from the wire projection. */
  projectionHash?: string | null;
}
export type SyncStateWrite = SyncStateRow & { expectedLocalHash?: string | null };
export type SyncStateReceipt = SyncStateKey & Pick<SyncStateRow, "remoteRev" | "pushedHash"> & { expectedConfig?: string };

export const syncStateKey = ({ accountId, coll, logicalKey }: SyncStateKey) => JSON.stringify([accountId, coll, logicalKey]);

// Only this explicitly enumerated projection can be read/written by the sync adapter.
// It uses DB-shaped rows so the same diff/transaction works on both SQL engines.
export const SYNC_PROJECTION_TABLES = {
  media_titles: ["id", "payload"],
  tracked_seasons: ["id connected_storage_id", "account_id media_title_id payload"],
  episode_states: ["tracked_season_id connected_storage_id episode_code", "payload"],
  episode_copies: ["tracked_season_id episode_code storage_id", "file_ids size_bytes quality run_id recorded_at file_status verified_at subtitle_files binding_source"],
  connected_storages: ["id", "account_id provider provider_uid label payload root_cid movies_cid tv_cid anime_cid status frozen_reason frozen_at created_at"],
  playback_progress: ["account_id tmdb_id media_type season_number episode_number", "position_ticks duration_ticks played play_count last_played_at reset_at"],
  local_subtitles: ["id", "account_id tmdb_id media_type season_number episode_code file_name storage_key ext codec language title is_forced is_hearing_impaired size_bytes sha256 source source_ref created_at"],
  account_settings: ["account_id key", "value"],
  muse_spaces: ["account_id slug", "id title kind spec_json pinned status updated_at"],
  agent_memories: ["account_id scope title_key name", "id description kind body provider created_at updated_at last_used_at source_run_id"],
  user_memories: ["account_id key", "id content updated_at"],
  rejected_resources: ["id", "account_id title_key episode link_key label size_bytes reason message_id created_at"],
  episode_sources: ["account_id drive title_key episode", "link_key label size_bytes run_id recorded_at"],
  dead_links: ["key", "kind reason permanent expires_at recorded_at"],
  user_messages: ["id", "account_id drive title_key body episode_tags status urgent run_id reply created_at updated_at processed_at"],
} as const;
export const SYNC_LOCAL_CONFIG_KEY = "sync:v1:local_config";
export const SYNC_DRIVE_ALIASES_KEY = "sync:v1:drive_aliases";
/** The persisted alias is local; only this portable identity goes on the wire. */
export function syncPortableDriveKey(provider: string, uid: string): string | undefined {
  if (!uid.trim()) return undefined;
  const brand = provider === "pan115" ? "115" : provider === "pan123" ? "123" : provider;
  return isSyncDriveProvider(brand) ? `${brand}:${uid.trim()}` : undefined;
}
export interface SyncStateResetGuard {
  expectedConfig: string | null;
  settings?: ReadonlyArray<{ key: string; value: string }>;
}
export const SYNC_PREFERENCE_KEYS = ["quality_preference", "preferred_language", "selection_preference",
  "patrol_paused_tv_ids", "agent_memory_enabled", "drive_order", "cue:feed:edition", "cue_auto_recommendations"] as const;
export type SyncProjectionTable = keyof typeof SYNC_PROJECTION_TABLES;
export type SyncProjectionRow = Record<string, unknown>;
export type SyncProjection = Record<SyncProjectionTable, SyncProjectionRow[]>;
export interface SyncProjectionCommit {
  accountId: string;
  expected: SyncProjection;
  /** Optional local operation lease, checked in the same transaction. Never replicated. */
  guard?: { key: string; value: string };
  /** Canonical playback writer target keys whose active local writers must NOT be retired (e.g. local `resetAt` metadata backfill). */
  preservePlaybackWriterKeys?: readonly string[];
  changes: readonly { table: SyncProjectionTable; before?: SyncProjectionRow; after?: SyncProjectionRow }[];
  states: readonly SyncStateWrite[];
}

export const syncProjectionTables = Object.keys(SYNC_PROJECTION_TABLES) as SyncProjectionTable[];
// Exit copy needs only these two flags. Never materialize the old library or login payloads for a viewer join.
export const SYNC_LOCAL_PRESENCE_SQL = `SELECT
  (EXISTS (SELECT 1 FROM tracked_seasons s JOIN media_titles t ON t.id = s.media_title_id WHERE s.account_id = $1)
    OR EXISTS (SELECT 1 FROM playback_progress WHERE account_id = $1)) AS "localLibrary",
  EXISTS (SELECT 1 FROM connected_storages WHERE account_id = $1) AS "localDrives"`;

export function syncProjectionColumns(table: SyncProjectionTable, prefix: string): string {
  const columns = SYNC_PROJECTION_TABLES[table].join(" ").split(" ");
  return columns.map(c => ["position_ticks", "duration_ticks", "size_bytes"].includes(c)
    ? `CAST(${prefix}${c} AS TEXT) AS ${c}` : prefix + c).join(", ");
}

export function readSyncProjectionSql(table: SyncProjectionTable, param: string): string {
  const select = syncProjectionColumns(table, "t.");
  const seasonScope = `s.account_id = ${param}`;
  const where = table === "media_titles" ? `EXISTS (SELECT 1 FROM tracked_seasons s WHERE s.media_title_id = t.id AND ${seasonScope})`
    : table === "episode_states" || table === "episode_copies" ? `EXISTS (SELECT 1 FROM tracked_seasons s WHERE s.id = t.tracked_season_id AND s.connected_storage_id = t.${table === "episode_states" ? "connected_storage_id" : "storage_id"} AND ${seasonScope})`
    // dead_links is instance-global; only the owner/default vault may export it.
    : table === "dead_links" ? `${param} = 'acct_default'` : `t.account_id = ${param}`;
  const settingFilter = table !== "account_settings" ? "" : ` AND (t.key IN (${[...SYNC_PREFERENCE_KEYS,
    SYNC_LOCAL_CONFIG_KEY, SYNC_DRIVE_ALIASES_KEY, "sync:v1:drive_modes", "muse:brain:proactive", "discovery:v1:registry", "cue:ws:index", "cue:ws:v2_migrated"].map(key => `'${key}'`).join(", ")})
    OR t.key LIKE 'cue:ws:root:%' OR t.key LIKE 'cue:ws:mem:%' OR t.key LIKE 'discovery:v1:secret:%')`;
  return `SELECT ${select} FROM ${table} t WHERE ${where}${settingFilter} ORDER BY ${SYNC_PROJECTION_TABLES[table][0].split(" ").join(", ")}`;
}

export interface SyncProjectionStatement { sql: string; values: unknown[]; guardEmpty?: boolean }
export function syncProjectionStatements(change: SyncProjectionCommit["changes"][number], sqlite: boolean): SyncProjectionStatement[] {
  const { table, before, after } = change;
  const [keys, fields] = SYNC_PROJECTION_TABLES[table].map(s => s.split(" ")) as [string[], string[]];
  const param = (i: number) => sqlite ? `?${i + 1}` : `$${i + 1}`;
  const where = (cols: string[]) => cols.map((c, i) => `${c} = ${param(i)}`).join(" AND ");
  const value = (c: string, row: SyncProjectionRow) => {
    const val = row[c];
    return sqlite && typeof val === "boolean" ? Number(val) : val ?? null;
  };
  if (after) {
    const cols = [...keys, ...fields];
    if (before) {
      const changed = fields.filter(c => before[c] !== after[c]);
      if (!changed.length) return [];
      return [{ sql: `UPDATE ${table} SET ${changed.map((c, i) => `${c} = ${param(keys.length + i)}`).join(", ")} WHERE ${where(keys)}`,
        values: [...keys.map(c => value(c, before)), ...changed.map(c => value(c, after))] }];
    }
    const conflict = table === "media_titles" ? " ON CONFLICT (id) DO NOTHING" : "";
    return [{ sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => param(i)).join(", ")})${conflict}`,
      values: cols.map(c => value(c, after)) }];
  }
  if (!before) return [];
  const removal = { sql: `DELETE FROM ${table} WHERE ${where(keys)}`, values: keys.map(c => value(c, before)) };
  if (table === "media_titles") {
    removal.sql += " AND NOT EXISTS (SELECT 1 FROM tracked_seasons s WHERE s.media_title_id = media_titles.id)";
  }
  if (table !== "tracked_seasons") return [removal];
  const json = (field: string) => sqlite ? `json_extract(payload, '$.${field}')` : `payload->>'${field}'`;
  const work = `account_id = ${param(0)} AND connected_storage_id = ${param(1)}`;
  const scope = `${work} AND tracked_season_id = ${param(2)}`;
  const values = [before.account_id, before.connected_storage_id, before.id];
  const title = before.media_title_id;
  const messageDrive = before.connected_storage_id === UNSCOPED_STORAGE ? "" : before.connected_storage_id;
  const remaining = `EXISTS (SELECT 1 FROM tracked_seasons s WHERE s.account_id = ${param(0)} AND s.media_title_id = ${param(2)} AND s.connected_storage_id = ${param(3)})`;
  const request = `account_id = ${param(0)} AND drive = ${param(1)} AND title_key = ${param(2)}`;
  const season = (typeof before.payload === "string" ? JSON.parse(before.payload) : before.payload) as TrackedSeason;
  return [
    { sql: `SELECT id FROM workflow_runs WHERE ${scope} AND ${json("status")} = 'running'`, values, guardEmpty: true },
    { sql: `SELECT id FROM workflow_runs WHERE ${work} AND ${json("kind")} = 'replace_request' AND ${json("status")} IN ('queued', 'running')
      AND tracked_season_id IN (SELECT id FROM tracked_seasons WHERE ${work} AND media_title_id = ${param(2)})`,
      values: [before.account_id, before.connected_storage_id, title], guardEmpty: true },
    ...["notifications", "transfer_attempts", "agent_decisions", "agent_steps", "resource_snapshots"].map(child => ({
      sql: `DELETE FROM ${child} WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE ${scope})`, values,
    })),
    { sql: `DELETE FROM workflow_runs WHERE ${scope}`, values },
    removal,
    { sql: `DELETE FROM pending_replacements WHERE ${request} AND (NOT ${remaining} OR episode LIKE ${param(4)})`,
      values: [before.account_id, messageDrive, title, before.connected_storage_id, `S${String(season.seasonNumber).padStart(2, "0")}E%`] },
    { sql: `UPDATE user_messages SET status = 'withdrawn' WHERE ${request} AND status = 'pending' AND NOT ${remaining}`,
      values: [before.account_id, messageDrive, title, before.connected_storage_id] },
    { sql: `DELETE FROM media_titles WHERE id = ${param(0)} AND NOT EXISTS (SELECT 1 FROM tracked_seasons WHERE media_title_id = ${param(0)})`, values: [title] },
  ];
}

export const SYNC_STATE_COLUMNS = "account_id, coll, logical_key, remote_rev, local_hash, pushed_hash, envelope_json, updated_at, projection_hash";
export const SYNC_STATE_SELECT = `SELECT account_id AS "accountId", coll, logical_key AS "logicalKey",
  remote_rev AS "remoteRev", local_hash AS "localHash", pushed_hash AS "pushedHash", envelope_json AS "envelopeJson",
  updated_at AS "updatedAt", projection_hash AS "projectionHash" FROM sync_state`;
export function syncStateWriteStatement(row: SyncStateWrite, sqlite: boolean): SyncProjectionStatement {
  const p = (i: number) => sqlite ? `?${i}` : `$${i}`;
  const keys = [row.accountId, row.coll, row.logicalKey];
  const fields = [row.remoteRev, row.localHash, row.pushedHash, row.envelopeJson, row.updatedAt, row.projectionHash ?? null];
  const columns = SYNC_STATE_COLUMNS.split(", ").slice(3);
  if (typeof row.expectedLocalHash === "string") return {
    sql: `UPDATE sync_state SET ${columns.map((c, i) => `${c} = ${p(i + 4)}`).join(", ")} WHERE account_id = ${p(1)} AND coll = ${p(2)} AND logical_key = ${p(3)} AND local_hash = ${p(10)}`,
    values: [...keys, ...fields, row.expectedLocalHash],
  };
  return { sql: `INSERT INTO sync_state (${SYNC_STATE_COLUMNS}) VALUES (${[...keys, ...fields].map((_, i) => p(i + 1)).join(", ")}) ON CONFLICT (account_id, coll, logical_key) DO ${row.expectedLocalHash === null ? "NOTHING" : `UPDATE SET ${columns.map(c => `${c} = excluded.${c}`).join(", ")}`}`,
    values: [...keys, ...fields] };
}

/** Preserve the legacy value format for the worker and Agent API. All
 * writers advance the revision, even when restoring an earlier value. */
export const DAILY_SWEEP_TIMES_SETTING_KEY = "daily_sweep_times";
export const PATROL_CONCURRENCY_SETTING_KEY = "patrol_max_concurrent_runs";
export interface SettingRevision { expected: string | null; revision: string }
export function patrolRevisionKey(key: string) {
  return key === DAILY_SWEEP_TIMES_SETTING_KEY || key === PATROL_CONCURRENCY_SETTING_KEY ? key + ":revision" : null;
}
export function assertPatrolRevisionGuard(revisionKey: string | null, guard: SettingRevision): void {
  if (!revisionKey || guard.revision === guard.expected) throw new Error("setting_conflict");
}

/** Only credential-bearing fields participate in startup rewrapping. SQL
 * compares their original representation, including SQLite's exact JSON text. */
export interface CredentialRow {
  scope: "app" | "account" | "drive" | "state";
  accountId: string | null;
  name: string;
  uid: string | null;
  value: string;
}
export function credentialRowsSql(count: number, sqlite: boolean) {
  const args = Array.from({ length: count }, (_, i) => (sqlite ? "?" : "$") + (i + 1));
  const filter = `key IN (${args.join(",")}) OR key LIKE 'discovery:v1:secret:%'`;
  return `SELECT 'app' AS scope, NULL AS "accountId", key AS name, NULL AS uid, value FROM app_settings WHERE ${filter}
    UNION ALL SELECT 'account', account_id, key, NULL, value FROM account_settings WHERE ${filter}
    UNION ALL SELECT 'drive', account_id, provider, provider_uid, CAST(payload AS TEXT) FROM connected_storages
    UNION ALL SELECT 'state', account_id, coll, logical_key, envelope_json FROM sync_state
      WHERE coll IN ('drive', 'connector_secret', 'setting')`;
}

export function credentialUpdate(row: CredentialRow, next: string, sqlite: boolean) {
  const { scope, accountId, name, uid, value } = row;
  const [table, column, identity] = {
    app: ["app_settings", "value", { key: name }],
    account: ["account_settings", "value", { account_id: accountId, key: name }],
    drive: ["connected_storages", "payload", { account_id: accountId, provider: name, provider_uid: uid }],
    state: ["sync_state", "envelope_json", { account_id: accountId, coll: name, logical_key: uid }],
  }[scope] as [string, string, Record<string, string | null>];
  const param = (i: number) => sqlite ? "?" : "$" + i;
  const match = Object.keys(identity).map((key, i) => key + " = " + param(i + 3)).join(" AND ");
  return { sql: `UPDATE ${table} SET ${column} = ${param(1)} WHERE ${column} = ${param(2)} AND ${match}`,
    values: [next, value, ...Object.values(identity)] };
}

export interface WorkflowRepository extends DeadLinkStore, AgentMemoryStore, UserRequestStore {
  /** Raw SQL repositories only. A null result leaves the row untouched. */
  migrateCredentials?(
    names: readonly string[],
    transform: (row: CredentialRow) => string | null,
    options?: { dryRun?: boolean },
  ): Promise<void>;
  getSyncStateRecord?(input: SyncStateKey): Promise<SyncStateRow | null>;
  listSyncStateRecords?(accountId: string): Promise<SyncStateRow[]>;
  listSyncAcquisitionTickets?(accountId: string): Promise<SyncStateRow[]>;
  upsertSyncStateRecord?(row: SyncStateWrite): Promise<boolean>;
  markSyncStatePushed?(input: SyncStateReceipt): Promise<boolean>;
  /** Optionally replace the local vault config atomically with dropping its receipts. */
  clearSyncState?(accountId: string, replacementConfig?: string, guard?: SyncStateResetGuard): Promise<boolean>;
  readSyncProjection?(accountId: string): Promise<SyncProjection>;
  readSyncLocalPresence?(accountId: string): Promise<{ localLibrary: boolean; localDrives: boolean }>;
  commitSyncProjection?(batch: SyncProjectionCommit): Promise<SyncProjection | null>;
  listAllLocalSubtitles?(accountId: string): Promise<LocalSubtitle[]>;
  saveWorkflowRunSnapshot(input: SaveWorkflowRunSnapshotInput): Promise<void>;
  reserveWorkflowRun(input: ReserveWorkflowRunInput): Promise<WorkflowRunReservationResult>;
  /** (account, storage)-scoped: returns null if the run belongs to a different
   *  account, or to a different storage when the scope pins one. Accepts a bare
   *  accountId (account-only, legacy) or a WorkflowScope. fail-closed. */
  getWorkflowRunSnapshot(
    workflowRunId: string,
    scope?: ScopeArg,
  ): Promise<PersistedWorkflowRunSnapshot | null>;
  /** Cross-account: the single-instance worker drains every account's queue.
   *  The returned snapshot carries `accountId` so the worker can load that
   *  account's credentials. The drive filter (see QueuedRunDriveFilter) lets the
   *  worker run several queued runs side by side without two on one drive. */
  claimNextQueuedWorkflowRun(input: {
    kind: WorkflowKind;
    now: string;
  } & QueuedRunDriveFilter): Promise<PersistedWorkflowRunSnapshot | null>;
  /**
   * Crash recovery on worker start. Each `running` run takes ONE of three exits,
   * checked in this order — an implementer of a new backend must preserve it:
   *  1. Kind with no queue claimer (`isQueueClaimableKind`) — terminal-failed.
   *     Takes precedence over the cap: `queued` counts as active, so parking such
   *     a run there strands it AND blocks that season forever.
   *  2. Under the cap — requeued with orphanRequeueCount++.
   *  3. At/over ORPHAN_REQUEUE_MAX — terminal-failed (poison-run crash-loop guard).
   * Returns how many were REQUEUED only (exit 2) — not the failed-out ones.
   */
  requeueRunningWorkflowRuns(now?: string): Promise<number>;
  /**
   * Drop finished runs (and their child rows) older than `olderThan` ISO time.
   * Keeps queued/running/reserved. Returns how many runs were deleted.
   */
  pruneFinishedWorkflowRuns(olderThan: string): Promise<number>;
  findActiveWorkflowRun(input: {
    trackedSeasonId: string;
    kind: WorkflowKind;
    accountId?: string;
    connectedStorageId?: string | null;
  }): Promise<PersistedWorkflowRunSnapshot | null>;
  /** Every queued/running run for the (account, storage) scope, newest first —
   *  drives the library "获取中" placeholders. Accepts accountId or WorkflowScope. */
  listActiveWorkflowRuns(scope?: ScopeArg): Promise<PersistedWorkflowRunSnapshot[]>;
  /** Visible queued/running and recently finished headers, active first. */
  listWorkflowRunActivity(input: WorkflowRunActivityQuery): Promise<WorkflowRunActivity[]>;
  /** Queued or running `staging_recovery` for this exact leftover dir, or null.
   *  The janitor uses it so one staging dir is not queued twice. */
  findActiveStagingRecovery(input: {
    accountId: string;
    connectedStorageId: string | null;
    stagingDirectoryId: string;
  }): Promise<PersistedWorkflowRunSnapshot | null>;
  /** Lightweight mid-run update of the live agent progress shown on the activity
   *  page; `percent` is clamped monotonic so retries never rewind the bar. No-op
   *  for an unknown run. */
  updateWorkflowRunProgress(workflowRunId: string, progress: WorkflowRunProgress, accountId?: string): Promise<void>;
  /** Append one live agent tool-call step to the run's durable trace. Best-effort,
   *  fire-and-forget at the call site (a trace write must never fail an acquisition). */
  appendAgentStep(workflowRunId: string, step: AgentStep): Promise<void>;
  /** The run's ordered step trace for post-mortem复盘. When a scope is given it is
   *  fail-closed (returns [] if the run isn't visible to that scope); no scope =
   *  raw read (psql-style复盘 / autonomous diagnosis). */
  listAgentSteps(workflowRunId: string, scope?: ScopeArg): Promise<AgentStep[]>;
  /** Drop a run's existing step trace. Called once when a (re)run's trace sink
   *  starts: manual retry / auto-requeue reuse the SAME run id, so the prior
   *  attempt's steps must be cleared before the fresh attempt appends from ordinal 0. */
  clearAgentSteps(workflowRunId: string): Promise<void>;
  /**
   * Cancel a still-QUEUED run (user changed their mind). Deletes the run AND the
   * tracking it created (the run snapshot is the title/season's only source until
   * the worker runs it), so the title vanishes from the library too — like the
   * 获取 click never happened. Refuses (not_cancellable) once the worker has
   * claimed it (running) or it is otherwise non-queued; that race is expected.
   * Pure DB: a queued run has created no 115 directories yet.
   *
   * A replace_request owns no tracking: only the run goes, and every pending message
   * of its work (those it held included) ends up pending and NOT urgent, so the idle
   * scan does not queue it right back — it waits for the patrol.
   */
  cancelQueuedWorkflowRun(
    workflowRunId: string,
    scope?: ScopeArg,
  ): Promise<{ status: "cancelled" | "not_cancellable" }>;
  /** Tree-model 取消追踪:删本盘(scope)下该 (tmdbId, mediaKind) 的追踪记录(级联
   *  runs/子表/episodes/season,条件删全局 title)。`mediaKind` 区分 TMDB 的
   *  movie/tv id 命名空间(同一数字 id 可同时是 movie 和 tv);"tv" 同时覆盖 tv 与
   *  anime(同一 tv 命名空间)。seasonNumber 给定=只删该季。任一目标季有 running run
   *  时拒绝(in_flight);这部作品在本盘有排队中或进行中的 replace_request 时也拒绝
   *  (它记在最低一季上,结束时会给覆盖到的每一季写记录,中途取消的季会被写回来)。
   *  与换源预留互斥(Postgres 共用作品锁;预留带 requireTrackedSeason 复核季仍在追踪):
   *  先预留的让这里 in_flight,先取消的让预留 not_tracked,不会两边都成功。
   *  不碰网盘文件。 */
  untrackTitle(
    tmdbId: number,
    scope: WorkflowScope,
    mediaKind: "movie" | "tv",
    seasonNumber?: number,
  ): Promise<{ status: "untracked" | "not_found" | "in_flight"; removedSeasons: number }>;
  /** Manual retry of a terminally `failed` run: reset it to immediately-claimable
   *  queued (counters cleared) so the worker re-runs it. Refuses (not_retriable)
   *  for any non-failed run. */
  retryFailedWorkflowRun(
    workflowRunId: string,
    scope?: ScopeArg,
  ): Promise<{ status: "retried" | "not_retriable" }>;
  getTrackedSeasonState(trackedSeasonId: string, scope?: ScopeArg): Promise<TrackedSeasonState | null>;
  /** Mark only the unchanged, still-tracked row read before a legacy probe.
   * Never create a season, run, notification or episode binding. */
  confirmCompletedSeasonEnd(state: TrackedSeasonState): Promise<void>;
  /** Bounded artwork preview, without episode or drive payloads. */
  listCuePosterPaths(accountId: string): Promise<string[]>;
  listAgentMemoryWorks(accountId: string): Promise<Array<{ key: string; title: string | null; count: number }>>;
  listTrackedSeasonStates(scope?: ScopeArg): Promise<TrackedSeasonState[]>;
  /** EVERY account's tracked seasons (cross-account), each carrying its own
   *  accountId — drives the daily sweep, which patrols all users' shows and runs
   *  each under its owner's credentials. */
  listAllTrackedSeasonStates(): Promise<TrackedSeasonState[]>;
  /** 只取仍有有效追踪记录的作品图片，不读取分集和网盘数据。 */
  getTrackedArtwork?(type: MediaType, tmdbId: number): Promise<Pick<MediaTitle, "posterPath" | "backdropPath"> | null>;
  listEpisodeStates(trackedSeasonId: string, scope?: ScopeArg): Promise<EpisodeState[]>;
  /**
   * Whether this account has ever published 追完 for the season, on any drive.
   * Used to reconcile lagging per-drive completed rows silently. Optional for
   * lightweight repository fakes; absence must fail open (keep the notification).
   */
  hasSeasonCompletionNotification?(trackedSeasonId: string, accountId: string): Promise<boolean>;
  /** Most-recent-first notification feed for the (account, storage) scope. */
  listNotifications(input?: {
    trackedSeasonId?: string;
    limit?: number;
    accountId?: string;
    connectedStorageId?: string | null;
    /** ISO cutoff: only notifications with createdAt >= since (e.g. last 7 days). */
    since?: string;
  }): Promise<NotificationEvent[]>;
  /** Cross-account recent notifications, each tagged with its run's owning account
   *  — drives the worker's outbound push, which must deliver each user's events to
   *  THAT user's channels. Newest first. */
  listRecentNotificationsWithAccount(input?: {
    limit?: number;
    /** ISO cutoff applied BEFORE the limit so a flood of newer events cannot
     *  crowd out earlier post-cutoff notifications (push path uses this). */
    since?: string;
  }): Promise<Array<{ accountId: string; connectedStorageId: string | null; notification: NotificationEvent }>>;
  /** Instance-level (global) settings, e.g. the multi-account migration marker. */
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string, guard?: SettingRevision): Promise<void>;
  /** Remove an instance-level setting (no-op if missing). */
  deleteSetting(key: string): Promise<void>;
  /** Per-account settings: LLM/TMDB/Prowlarr/connectors/画质/语言/push, etc. */
  getAccountSetting(accountId: string, key: string): Promise<string | null>;
  setAccountSetting(accountId: string, key: string, value: string): Promise<void>;
  /** Atomically persist multiple per-account settings inside a single transaction. */
  setAccountSettingsBatch?(
    accountId: string,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<void>;
  /**
   * Atomically verify `guardKey` equals `expectedValue` and persist all `entries` inside one
   * single transaction (returns `true` iff the guard matched and every entry was written).
   */
  compareAndSetAccountSettingsBatch?(
    accountId: string,
    guardKey: string,
    expectedValue: string | null,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean>;
  /**
   * Atomically verify every guard equals its expected value and persist all `entries` in one
   * transaction. Returns `false` if any guard changed before commit.
   */
  compareAndSetAccountSettingsGuarded?(
    accountId: string,
    guards: ReadonlyArray<{ key: string; expectedValue: string | null }>,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean>;
  /**
   * Garbage-collect expired `done`/`in_progress` and `released` `muse:tool_call:*` records for an
   * account using value-guarded deletion. Strictly preserves `aborted_uncertain`, active leases,
   * active `done` entries, and any malformed non-JSON values (fail-closed).
   */
  pruneExpiredMuseToolCallSettings?(accountId: string, nowMs: number): Promise<number>;
  /** Atomically compare-and-set an account setting. When `expectedValue === null`, inserts
   *  ONLY if no row exists; otherwise updates ONLY if the stored value matches `expectedValue`
   *  and differs from `nextValue` (same-value CAS returns false). Returns true iff this caller
   *  won the transition. */
  compareAndSetAccountSetting(
    accountId: string,
    key: string,
    expectedValue: string | null,
    nextValue: string,
  ): Promise<boolean>;
  /** One-shot idempotent migration: pin legacy tracked_seasons/workflow_runs rows
   *  whose connected_storage_id is null to their account's earliest (primary)
   *  drive. Accounts with no drive are skipped. Returns how many rows were filled. */
  backfillConnectedStorageId(): Promise<number>;
  /** Connected network drives owned by the account (§7 multi-account). */
  listConnectedStorages(accountId: string): Promise<ConnectedStorage[]>;
  /** True if any account has at least one connected drive (cheap EXISTS). */
  hasAnyConnectedStorage(): Promise<boolean>;
  upsertConnectedStorage(row: UpsertConnectedStorageInput): Promise<void>;
  /** Hard-remove a drive from an account (frees the physical drive + drops its
   *  cookie). fail-closed on accountId. Tracking data (keyed by (account, cs_id),
   *  no FK to connected_storages) is untouched, so re-binding restores it. */
  deleteConnectedStorage(accountId: string, storageId: string): Promise<void>;
  /**
   * Atomically refuse unbind when the drive still has queued/running runs, else
   * delete the connected_storage row. Closes the TOCTOU between listActive and
   * deleteConnectedStorage. Returns the deleted row (for cookie cleanup) or
   * `{ ok:false, reason:"active_runs"|"not_found" }`.
   */
  tryUnbindConnectedStorage(
    accountId: string,
    storageId: string,
  ): Promise<
    | { ok: true; storage: ConnectedStorage }
    | { ok: false; reason: "active_runs" | "not_found" }
  >;
  /** Instance-wide lookup enforcing UNIQUE(provider, provider_uid) ownership. */
  findConnectedStorageByUid(provider: string, providerUid: string): Promise<ConnectedStorage | null>;
  /** Set a drive's status. `frozen` (cookie died → no acquisition/patrol) carries
   *  a reason + timestamp; `active` (re-bound/healthy) clears them. No-op if the
   *  storage id is unknown. */
  setConnectedStorageStatus(
    storageId: string,
    status: "active" | "frozen",
    frozenReason: string | null,
    frozenAt: string | null,
  ): Promise<void>;
  /** Accounts + sessions (§7 P1 auth). createAccount throws on a duplicate
   *  username (UNIQUE), surfaced to the register route as "用户名已存在". */
  createAccount(account: Account): Promise<void>;
  getAccountByUsername(username: string): Promise<Account | null>;
  getAccountById(id: string): Promise<Account | null>;
  listAccounts(): Promise<Account[]>;
  /** Issue only if the hash observed before scrypt still matches. */
  createSession(session: Session, expectedHash?: string): Promise<boolean>;
  listRemoteSessions(accountId: string, now: string): Promise<Session[]>;
  /** Atomic initial setup. Never replace an operator's existing password. */
  setInitialPassword(accountId: string, hash: string): Promise<boolean>;
  getSession(id: string): Promise<Session | null>;
  deleteSession(id: string): Promise<void>;
  /** §7 bootstrap: claim the seeded acct_default in place (set username+hash);
   *  is_owner stays true. Used when the first user adopts an existing instance. */
  adoptDefaultAccount(input: { username: string; passwordHash: string }): Promise<void>;
  /** Change the password and revoke all web sessions atomically. */
  setAccountPassword(accountId: string, passwordHash: string): Promise<void>;
  /** Check the verified hash, revoke old sessions and issue the replacement in one transaction. */
  updateBrowserAccess(accountId: string, change: BrowserAccessChange): Promise<boolean>;
  /** Revoke an account's sessions (after reset/change); optionally keep one. */
  deleteSessionsForAccount(accountId: string, exceptSessionId?: string): Promise<void>;
  /** Cache a drive's probed space numbers (`drive_space_cache`). */
  upsertDriveSpaceCache?(entry: DriveSpaceCacheEntry): Promise<void>;
  /** Read cached space for one drive, or null if never probed. */
  getDriveSpaceCache?(storageId: string): Promise<DriveSpaceCacheEntry | null>;
  /** Atomically set an app-level setting only if absent, returning the winning stored value. */
  setSettingIfAbsent?(key: string, value: string): Promise<string>;
  /** Atomically set an account-scoped setting only if absent, returning the winning stored value. */
  setAccountSettingIfAbsent?(accountId: string, key: string, value: string): Promise<string>;
  /** Indexed exact lookup, optionally including a 64-character blind index in the same duplicate check. */
  findAccountBySetting?(key: string, value: string, blindIndex?: string): Promise<Account | null>;
  /** Record or update physical episode copies landed on a drive (`episode_copies`, C8). */
  upsertEpisodeCopies?(copies: readonly EpisodeCopy[]): Promise<void>;
  /** Insert missing copies or heal only present rows whose file_ids are empty. */
  upsertIndexedEpisodeCopies?(copies: readonly EpisodeCopy[]): Promise<number>;
  /** Atomically insert episode copies ONLY when `(tracked_season_id, episode_code, storage_id)`
   *  does not already exist — never overwrites existing rows or `missing_on_drive` tombstones.
   *  Returns the count of newly inserted rows. */
  insertEpisodeCopiesIfAbsent(copies: readonly EpisodeCopy[]): Promise<number>;
  /** Lazily update physical file status of one drive copy (e.g. `missing_on_drive` on 404)
   *  WITHOUT mutating `episode_states.obtained`, so patrol never resurrects user-deleted files. */
  verifyCopyStatus?(expected: EpisodeCopy, status: EpisodeCopyFileStatus, verifiedAt: string, nextFileIds?: readonly string[]): Promise<boolean>;
  setEpisodeCopyFileStatus?(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileStatus: EpisodeCopyFileStatus;
    verifiedAt: string;
  }): Promise<void>;
  /** Lazily record that a specific `fileId` on a drive copy is missing. If sibling fileIds
   *  remain on the same `(trackedSeasonId, episodeCode, storageId)` row, only the dead fileId
   *  is pruned; once no live fileIds remain, the row is tombstoned `missing_on_drive`. */
  markEpisodeCopyFileMissing?(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileId: string;
    verifiedAt: string;
  }): Promise<boolean | void>;
  /** List recorded episode copies for a tracked season (`episode_copies`, C8). */
  listEpisodeCopies?(trackedSeasonId: string): Promise<EpisodeCopy[]>;
  /** Batch-list episode copies for multiple tracked seasons (used by Virtual Emby). */
  listEpisodeCopiesForSeasons?(trackedSeasonIds: readonly string[]): Promise<EpisodeCopy[]>;
  /** Cross-drive union of obtained episodes + drive ownership for a season (C9). */
  obtainedEpisodesForSeason?(
    trackedSeasonId: string,
    accountId?: string,
  ): Promise<CrossDriveEpisodeOwnership[]>;
  /** Upsert per-account watch progress / played state (`playback_progress`). */
  upsertPlaybackProgress?(entry: PlaybackProgress): Promise<void>;
  /** Atomically lock/validate the durable local playback writer and persist progress + session state. */
  commitPlaybackReport?(report: PlaybackReportWriteInput): Promise<PlaybackReportResult>;
  /** Per-drive inventory for a movie, series or season, without library metadata or progress. */
  listPlaybackSeasons?(scope: PlaybackSeasonScope): Promise<PlaybackSeason[]>;
  /** Atomically mark and retire writers for exactly these episodes, for either played state. */
  markPlaybackEpisodes?(input: PlaybackEpisodeMark): Promise<void>;
  /** Retire active local playback writer sessions for one item (or entire TV/anime title) after external sync/manual bulk updates. */
  invalidatePlaybackWriters?(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    seasonNumber?: number;
    episodeNumber?: number;
    now: string;
  }): Promise<void>;
  /** Atomically apply a title-level watched/unwatched change and retire all writer sessions for the title. */
  markTitlePlaybackProgress?(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    played: boolean;
    targets?: ReadonlyArray<{ seasonNumber: number; episodeNumber: number }>;
    now: string;
  }): Promise<{ changed: boolean }>;
  /** Read one episode/movie's playback progress for an account, or null if unseen. */
  getPlaybackProgress?(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeNumber: number;
  }): Promise<PlaybackProgress | null>;
  /** List playback progress rows for an account (most recently played first), optionally filtered by title. */
  listPlaybackProgress?(
    accountId: string,
    filter?: { tmdbId?: number; mediaType?: MediaType },
  ): Promise<PlaybackProgress[]>;
  /** Persist a local-volume external subtitle row, deduplicated by `(accountId, tmdbId, mediaType, seasonNumber, episodeCode, sha256)`.
   *  When `options.maxPerEpisode` is provided, rejects inserts that would exceed the per-episode cap atomically. */
  upsertLocalSubtitle?(
    entry: LocalSubtitle,
    options?: { maxPerEpisode?: number },
  ): Promise<{ subtitle: LocalSubtitle; deduplicated: boolean }>;
  /** List local-volume subtitles for an account + title, optionally narrowed to season and/or episode. */
  listLocalSubtitles?(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber?: number;
    episodeCode?: string;
  }): Promise<LocalSubtitle[]>;
  /** Fetch one local subtitle row owned by `accountId`. */
  getLocalSubtitleById?(input: { accountId: string; id: string }): Promise<LocalSubtitle | null>;
  /** Delete one local subtitle row owned by `accountId` and return the deleted row (for disk unlink), or null if absent. */
  deleteLocalSubtitle?(input: { accountId: string; id: string }): Promise<LocalSubtitle | null>;
  /** Fetch one persisted TMDB enrichment cache row (`seasonNumber === 0` for title, `>= 1` for season). */
  getTmdbEnrichment?(input: {
    tmdbKind: TmdbEnrichmentKind;
    tmdbId: number;
    seasonNumber: number;
  }): Promise<TmdbEnrichmentRecord | null>;
  /** Batch-load persisted TMDB enrichment rows (title + all cached seasons) for a set of titles in one pass. */
  listTmdbEnrichments?(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentRecord[]>;
  /** Current-account tracked title rows with the genre field genuinely absent. */
  listTitlesMissingGenreIndex?(accountId: string): Promise<GenreIndexTarget[]>;
  /** CAS-only genre fill; false means the title was untracked, removed or concurrently updated. */
  compareAndSetTitleGenres?(input: GenreIndexFill): Promise<boolean>;
  /** Lightweight freshness-only projection for the progressive background warmer (omits heavy payloads). */
  listTmdbEnrichmentMeta?(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentMeta[]>;
  /** Upsert one persisted TMDB enrichment cache row keyed by `(tmdbKind, tmdbId, seasonNumber)`. */
  upsertTmdbEnrichment?(record: TmdbEnrichmentRecord): Promise<void>;
  /** Append or replace one message in an account's single continuous Muse timeline. */
  appendMuseMessage?(entry: MuseMessageRecord): Promise<void>;
  /** Exact primary-key lookup of a single Muse message scoped to `accountId` (no newest-N cap). */
  getMuseMessageById?(accountId: string, messageId: string): Promise<MuseMessageRecord | null>;
  /** Locate the newest assistant Muse message containing a tool part with exact `toolCallId` (no newest-N cap). */
  findMuseMessageByToolCallId?(accountId: string, toolCallId: string): Promise<MuseMessageRecord | null>;
  /**
   * Conditionally update a Muse message's `partsJson` ONLY when the stored value still
   * matches `expectedPartsJson` (scoped to `accountId` + `messageId`). Prevents concurrent
   * confirm/tool updates on sibling parts from clobbering each other.
   */
  compareAndUpdateMuseMessageParts?(
    accountId: string,
    messageId: string,
    expectedPartsJson: string,
    nextPartsJson: string,
  ): Promise<boolean>;
  /** List messages in chronological order (oldest → newest), supporting bidirectional cursor pagination. */
  listMuseMessages?(
    accountId: string,
    options?: {
      limit?: number;
      after?: { createdAt: string; id: string };
      before?: { createdAt: string; id: string };
    },
  ): Promise<MuseMessageRecord[]>;
  /** Search historical Muse messages for episodic recall (account-scoped, newest first, excluding active window IDs). */
  searchMuseMessages?(
    accountId: string,
    query: string,
    options?: { excludeMessageIds?: readonly string[]; limit?: number },
  ): Promise<MuseMessageSearchHit[]>;
  /** Delete a single message from an account's Muse timeline. */
  deleteMuseMessage?(accountId: string, messageId: string): Promise<void>;
  /** Clear an account's Muse message timeline and rolling thread summary. */
  clearMuseMessages?(accountId: string): Promise<void>;
  /** Read an account's rolling Muse thread summary & compaction cursor. */
  getMuseThread?(accountId: string): Promise<MuseThreadRecord | null>;
  /** Upsert an account's rolling Muse thread summary & compaction cursor. */
  upsertMuseThread?(entry: MuseThreadRecord): Promise<void>;
  /**
   * Atomically compare-and-upsert a rolling Muse thread summary/cursor.
   * When `expectedCompactedThroughId === null`, inserts ONLY if no row exists; otherwise
   * updates ONLY if the stored `compacted_through_id` matches `expectedCompactedThroughId`.
   * When `expectedEpoch` is provided, also verifies the account's `muse:thread_epoch`
   * inside the same atomic transaction/lock as `clearMuseMessages` so a concurrent clear
   * can NEVER have its deleted summary resurrected.
   * Returns `true` iff this caller won the transition.
   */
  compareAndUpsertMuseThread?(
    entry: MuseThreadRecord,
    expectedCompactedThroughId: string | null,
    expectedEpoch?: string | null,
  ): Promise<boolean>;
  /** Upsert a declarative living Space keyed by `(accountId, slug)`. */
  upsertMuseSpace?(entry: MuseSpaceRecord): Promise<void>;
  /** List all active/archived Spaces for an account. */
  listMuseSpaces?(accountId: string): Promise<MuseSpaceRecord[]>;
  /** Delete a custom Space by slug. */
  deleteMuseSpace?(accountId: string, slug: string): Promise<void>;
  /** Upsert one transparent viewing preference memory keyed by `(accountId, key)`. */
  upsertUserMemory?(entry: UserMemoryRecord): Promise<void>;
  /** List all user viewing memories for an account (newest updated first). */
  listUserMemories?(accountId: string): Promise<UserMemoryRecord[]>;
  /** Delete one user viewing memory by key. */
  deleteUserMemory?(accountId: string, key: string): Promise<void>;
  // recordDeadLink + listDeadLinkKeys come from DeadLinkStore.
}

export const MUSE_THREAD_EPOCH_SETTING_KEY = "muse:thread_epoch";

export interface MuseMessageSearchHit {
  id: string;
  role: "user" | "assistant";
  snippet: string;
  createdAt: string;
}

export function normalizeMuseSpaceKind(raw: string): MuseSpaceKind {
  return raw === "tonight" || raw === "schedule" || raw === "health" || raw === "collection"
    ? raw
    : "custom";
}

export function parseMuseSearchTokens(query: string): string[] {
  const trimmed = query.trim().slice(0, 200);
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter(Boolean).slice(0, 6);
}

export function escapeSqlLike(token: string): string {
  return token.replace(/[\\%_]/g, "\\$&");
}

const UNTRUSTED_WEB_SEARCH_TOOLS = new Set(["webSearchMedia", "readWebPage"]);

export function extractSearchableMuseMessageText(partsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(partsJson);
    if (!Array.isArray(parsed)) return "";
    const chunks: string[] = [];
    for (const part of parsed) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
        chunks.push(p.text.trim());
        continue;
      }
      if (p.type === "file") {
        const name = typeof p.filename === "string" && p.filename.trim() ? p.filename.trim() : "";
        if (name) chunks.push(`[附件：${name}]`);
        continue;
      }
      if (typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool")) {
        const toolName =
          typeof p.toolName === "string" ? p.toolName : p.type.replace(/^tool-/, "");
        if (UNTRUSTED_WEB_SEARCH_TOOLS.has(toolName)) continue;

        const state = typeof p.state === "string" ? p.state : "";
        const input =
          p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : null;
        const out =
          p.output && typeof p.output === "object" ? (p.output as Record<string, unknown>) : null;

        if (state === "output-denied") {
          const title = typeof input?.title === "string" ? `《${input.title}》` : "";
          const approval =
            p.approval && typeof p.approval === "object"
              ? (p.approval as Record<string, unknown>)
              : null;
          const reason =
            (typeof approval?.reason === "string" && approval.reason.trim()) ||
            (typeof input?.reason === "string" && input.reason.trim()) ||
            "";
          chunks.push(`用户暂不执行${title}${reason ? `（${reason}）` : ""}`);
          continue;
        }

        const titleText =
          (typeof out?.title === "string" && out.title.trim()) ||
          (typeof input?.title === "string" && input.title.trim()) ||
          "";
        const reasonText = typeof input?.reason === "string" ? input.reason.trim() : "";
        const msgText = typeof out?.message === "string" ? out.message.trim() : "";
        const descText =
          (typeof out?.description === "string" && out.description.trim()) ||
          (typeof input?.description === "string" && input.description.trim()) ||
          "";

        if (toolName === "presentMediaChoices" && out && Array.isArray(out.choices)) {
          const names = out.choices
            .map((c) =>
              c && typeof c === "object" && typeof (c as Record<string, unknown>).title === "string"
                ? `《${(c as Record<string, unknown>).title}》`
                : "",
            )
            .filter(Boolean)
            .join("、");
          if (names) chunks.push(`候选影片：${names}`);
          continue;
        }
        if (toolName === "proposeCollection") {
          const src = out ?? input;
          const items = Array.isArray(src?.items) ? src.items : [];
          const names = items
            .map((c) =>
              c && typeof c === "object" && typeof (c as Record<string, unknown>).title === "string"
                ? `《${(c as Record<string, unknown>).title}》`
                : "",
            )
            .filter(Boolean)
            .join("、");
          chunks.push(
            [titleText ? `片单「${titleText}」` : "", descText, names].filter(Boolean).join(" "),
          );
          continue;
        }
        if (toolName === "askUserChoice") {
          const question = typeof input?.question === "string" ? input.question.trim() : "";
          const selected =
            typeof out?.selectedLabel === "string" ? `已选：${out.selectedLabel.trim()}` : "";
          if (question || selected) chunks.push([question, selected].filter(Boolean).join(" "));
          continue;
        }
        if (titleText || reasonText || msgText) {
          chunks.push(
            [titleText ? `《${titleText}》` : "", reasonText, msgText].filter(Boolean).join(" "),
          );
        }
      }
    }
    return chunks.join(" ").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

export function matchesMuseSearchTokens(text: string, tokens: readonly string[]): boolean {
  if (!text || tokens.length === 0) return false;
  const lower = text.toLowerCase();
  return tokens.every((tok) => lower.includes(tok.toLowerCase()));
}

export function buildMuseMessageSearchSnippet(
  text: string,
  tokens: readonly string[],
  maxLen = 240,
): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let matchIdx = -1;
  let matchLen = 0;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx >= 0 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
      matchLen = tok.length;
    }
  }
  if (matchIdx <= 0) {
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }
  const half = Math.max(20, Math.floor((maxLen - matchLen) / 2));
  let start = Math.max(0, matchIdx - half);
  let end = Math.min(clean.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  const bodyBudget = Math.max(16, maxLen - prefix.length - suffix.length);
  const body = clean.slice(start, start + bodyBudget).trim();
  return `${prefix}${body}${suffix}`;
}

export const VALID_MUSE_ROLES_LIST = ["user", "assistant"] as const;
export const VALID_MUSE_CHANNELS_LIST = ["web", "telegram", "wechat"] as const;
const VALID_MUSE_ROLES = new Set<string>(VALID_MUSE_ROLES_LIST);
const VALID_MUSE_CHANNELS = new Set<string>(VALID_MUSE_CHANNELS_LIST);
export const MUSE_VALID_SQL_PREDICATE = `role IN (${VALID_MUSE_ROLES_LIST.map((r) => `'${r}'`).join(", ")}) AND channel IN (${VALID_MUSE_CHANNELS_LIST.map((c) => `'${c}'`).join(", ")})`;

function normalizeMuseListLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return 60;
  return Math.max(1, Math.min(500, Math.trunc(limit)));
}

/** Thrown by createAccount when the username is already taken. */
export class DuplicateUsernameError extends Error {
  constructor(username: string) {
    super(`Username already exists: ${username}`);
    this.name = "DuplicateUsernameError";
  }
}

export const MUSE_TOOL_CALL_SETTING_PREFIX = "muse:tool_call:";

export interface DurableMuseToolCallResult {
  ok: boolean;
  status: string;
  httpStatus: number;
  message: string;
  landedCount?: number | undefined;
  deduplicated?: boolean | undefined;
}

export interface DurableMuseToolCallUncertainResult {
  ok: false;
  status: "aborted_in_flight";
  httpStatus: 503;
  message: string;
}

export type DurableMuseToolCallRecord =
  | { state: "in_progress"; token: string; expiresAt: number }
  | { state: "done"; token: string; result: DurableMuseToolCallResult; expiresAt: number }
  | { state: "aborted_uncertain"; result: DurableMuseToolCallUncertainResult }
  | { state: "released"; token: string };

const DURABLE_TOOL_CALL_UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidDurableToolCallToken(value: unknown): value is string {
  return typeof value === "string" && DURABLE_TOOL_CALL_UUID_V4_RE.test(value);
}

function isValidHttpStatusCode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 200 && value <= 599;
}

function parseDurableMuseToolCallResult(raw: unknown): DurableMuseToolCallResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ok !== "boolean") return null;
  if (typeof r.status !== "string" || r.status.length === 0) return null;
  if (!isValidHttpStatusCode(r.httpStatus)) return null;
  if (typeof r.message !== "string") return null;
  if (
    r.landedCount !== undefined &&
    (typeof r.landedCount !== "number" || !Number.isInteger(r.landedCount) || r.landedCount < 0)
  ) {
    return null;
  }
  if (r.deduplicated !== undefined && typeof r.deduplicated !== "boolean") return null;
  return {
    ok: r.ok,
    status: r.status,
    httpStatus: r.httpStatus,
    message: r.message,
    ...(r.landedCount !== undefined ? { landedCount: r.landedCount } : {}),
    ...(r.deduplicated !== undefined ? { deduplicated: r.deduplicated } : {}),
  };
}

/**
 * Single canonical parser shared by both claim verification (`execute-action.ts`) and
 * expired-record pruning (InMemory/SQLite/Postgres repositories). Any record rejected here
 * (empty string, invalid JSON, missing `token`/`result`, invalid `httpStatus`, etc.) is
 * treated as malformed fail-closed and NEVER pruned.
 */
export function parseDurableMuseToolCallSetting(raw: string): DurableMuseToolCallRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.state === "released") {
    if (!isValidDurableToolCallToken(obj.token)) return null;
    return { state: "released", token: obj.token };
  }
  if (obj.state === "in_progress") {
    if (
      !isValidDurableToolCallToken(obj.token) ||
      typeof obj.expiresAt !== "number" ||
      !Number.isFinite(obj.expiresAt)
    ) {
      return null;
    }
    return { state: "in_progress", token: obj.token, expiresAt: obj.expiresAt };
  }
  if (obj.state === "done") {
    if (
      !isValidDurableToolCallToken(obj.token) ||
      typeof obj.expiresAt !== "number" ||
      !Number.isFinite(obj.expiresAt)
    ) {
      return null;
    }
    const result = parseDurableMuseToolCallResult(obj.result);
    if (!result) return null;
    return { state: "done", token: obj.token, result, expiresAt: obj.expiresAt };
  }
  if (obj.state === "aborted_uncertain") {
    const result = parseDurableMuseToolCallResult(obj.result);
    if (
      !result ||
      result.ok !== false ||
      result.status !== "aborted_in_flight" ||
      result.httpStatus !== 503 ||
      result.message.length === 0
    ) {
      return null;
    }
    return {
      state: "aborted_uncertain",
      result: {
        ok: false,
        status: "aborted_in_flight",
        httpStatus: 503,
        message: result.message,
      },
    };
  }
  return null;
}

/**
 * Pure predicate deciding whether a `muse:tool_call:*` account setting is safe to delete.
 * Uses the exact same validator as the claim path so malformed records (e.g. expired `done`
 * missing `result`, expired `in_progress` missing `token`, invalid `httpStatus`) are NEVER pruned.
 */
export function isPrunableMuseToolCallSetting(raw: string, nowMs: number, key?: string): boolean {
  const parsed = parseDurableMuseToolCallSetting(raw);
  if (!parsed) return false;
  if (parsed.state === "released") return true;
  if (parsed.state === "in_progress") {
    if (key?.startsWith(`${MUSE_TOOL_CALL_SETTING_PREFIX}cue-intent:`)) return false;
    return parsed.expiresAt <= nowMs;
  }
  if (parsed.state === "done") {
    return parsed.expiresAt <= nowMs;
  }
  return false;
}

export class InMemoryWorkflowRepository implements WorkflowRepository {
  private readonly workflowRuns = new Map<string, PersistWorkflowRunSnapshotInput>();
  private readonly episodesBySeason = new Map<string, EpisodeState[]>();
  private readonly settings = new Map<string, string>();
  private readonly accountSettings = new Map<string, Map<string, string>>();
  private readonly connectedStorages = new Map<string, ConnectedStorage>();
  private readonly accounts = new Map<string, Account>();
  private readonly sessions = new Map<string, Session>();
  private readonly deadLinks = new Map<string, DeadLink>();
  private readonly agentSteps = new Map<string, AgentStep[]>();
  private readonly agentMemories = new Map<string, AgentMemory>();
  private readonly userMessages = new Map<string, UserMessage>();
  private readonly pendingReplacements = new Map<string, PendingReplacement>();
  private readonly rejectedResources: RejectedResource[] = [];
  private readonly episodeSources = new Map<string, EpisodeSource>();
  private readonly driveSpaceCache = new Map<string, DriveSpaceCacheEntry>();
  private readonly episodeCopies = new Map<string, EpisodeCopy>();
  private readonly playbackProgress = new Map<string, PlaybackProgress>();
  private readonly playbackWriters = new Map<string, PlaybackWriterRecord>();
  private readonly playbackWriterSessions = new Map<string, PlaybackWriterSessionRecord>();
  private readonly localSubtitles = new Map<string, LocalSubtitle>();
  private readonly syncStates = new Map<string, SyncStateRow>();

  async getSyncStateRecord(key: SyncStateKey): Promise<SyncStateRow | null> {
    const row = this.syncStates.get(syncStateKey(key));
    return row ? { ...row } : null;
  }

  async listSyncStateRecords(accountId: string): Promise<SyncStateRow[]> {
    return [...this.syncStates.values()].filter(row => row.accountId === accountId).map(row => ({ ...row }));
  }

  async listSyncAcquisitionTickets(accountId: string): Promise<SyncStateRow[]> {
    return [...this.syncStates.values()].filter(row => row.accountId === accountId &&
      row.coll === "lease" && row.logicalKey.startsWith("acquire:")).map(row => ({ ...row }));
  }

  async upsertSyncStateRecord({ expectedLocalHash, ...row }: SyncStateWrite): Promise<boolean> {
    const key = syncStateKey(row);
    if (expectedLocalHash !== undefined && (this.syncStates.get(key)?.localHash ?? null) !== expectedLocalHash) return false;
    this.syncStates.set(key, row);
    return true;
  }

  async markSyncStatePushed(input: SyncStateReceipt): Promise<boolean> {
    if (input.expectedConfig !== undefined && await this.getAccountSetting(input.accountId, SYNC_LOCAL_CONFIG_KEY) !== input.expectedConfig) return false;
    const key = syncStateKey(input);
    const row = this.syncStates.get(key);
    if (!row || (input.expectedConfig !== undefined && row.localHash !== input.pushedHash)) return false;
    this.syncStates.set(key, { ...row, remoteRev: input.remoteRev, pushedHash: input.pushedHash });
    return true;
  }

  async clearSyncState(accountId: string, replacementConfig?: string, guard?: SyncStateResetGuard): Promise<boolean> {
    if (guard && !await this.compareAndSetAccountSettingsBatch(accountId, SYNC_LOCAL_CONFIG_KEY, guard.expectedConfig,
      [...(guard.settings ?? []), ...(replacementConfig === undefined ? [] : [{ key: SYNC_LOCAL_CONFIG_KEY, value: replacementConfig }])])) return false;
    for (const [key, row] of this.syncStates) if (row.accountId === accountId) this.syncStates.delete(key);
    if (!guard && replacementConfig !== undefined) await this.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, replacementConfig);
    return true;
  }

  async listAllLocalSubtitles(accountId: string): Promise<LocalSubtitle[]> {
    return [...this.localSubtitles.values()].filter(row => row.accountId === accountId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(row => ({ ...row }));
  }
  private readonly tmdbEnrichments = new Map<string, TmdbEnrichmentRecord>();
  private readonly museMessages = new Map<string, MuseMessageRecord>();
  private readonly museThreads = new Map<string, MuseThreadRecord>();
  private readonly museSpaces = new Map<string, MuseSpaceRecord>();
  private readonly userMemories = new Map<string, UserMemoryRecord>();

  async getSetting(key: string): Promise<string | null> {
    return this.settings.get(key) ?? null;
  }

  async setSetting(key: string, value: string, guard?: SettingRevision): Promise<void> {
    const revisionKey = patrolRevisionKey(key);
    if (guard) {
      assertPatrolRevisionGuard(revisionKey, guard);
      if ((this.settings.get(revisionKey!) ?? null) !== guard.expected) throw new Error("setting_conflict");
    }
    if (revisionKey) this.settings.set(revisionKey, guard?.revision ?? crypto.randomUUID());
    this.settings.set(key, value);
  }

  async setSettingIfAbsent(key: string, value: string): Promise<string> {
    const existing = this.settings.get(key);
    if (existing !== undefined && existing.trim().length > 0) {
      return existing;
    }
    this.settings.set(key, value);
    const revisionKey = patrolRevisionKey(key);
    if (revisionKey) this.settings.set(revisionKey, crypto.randomUUID());
    return value;
  }

  async deleteSetting(key: string): Promise<void> {
    const deleted = this.settings.delete(key);
    const revisionKey = patrolRevisionKey(key);
    if (deleted && revisionKey) this.settings.set(revisionKey, crypto.randomUUID());
  }

  async getAccountSetting(accountId: string, key: string): Promise<string | null> {
    return this.accountSettings.get(accountId)?.get(key) ?? null;
  }

  async setAccountSetting(accountId: string, key: string, value: string): Promise<void> {
    let bucket = this.accountSettings.get(accountId);
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    bucket.set(key, value);
  }

  async setAccountSettingsBatch(
    accountId: string,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<void> {
    let bucket = this.accountSettings.get(accountId);
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    for (const entry of entries) {
      bucket.set(entry.key, entry.value);
    }
  }

  async compareAndSetAccountSettingsBatch(
    accountId: string,
    guardKey: string,
    expectedValue: string | null,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean> {
    return this.compareAndSetAccountSettingsGuarded(
      accountId,
      [{ key: guardKey, expectedValue }],
      entries,
    );
  }

  async compareAndSetAccountSettingsGuarded(
    accountId: string,
    guards: ReadonlyArray<{ key: string; expectedValue: string | null }>,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean> {
    let bucket = this.accountSettings.get(accountId);
    for (const guard of guards) {
      const current = bucket?.get(guard.key) ?? null;
      if (current !== guard.expectedValue) {
        return false;
      }
    }
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    for (const entry of entries) {
      bucket.set(entry.key, entry.value);
    }
    return true;
  }

  async pruneExpiredMuseToolCallSettings(accountId: string, nowMs: number): Promise<number> {
    const bucket = this.accountSettings.get(accountId);
    if (!bucket) return 0;
    const MAX_DELETES = 100;
    let removed = 0;
    for (const [key, value] of [...bucket.entries()]) {
      if (removed >= MAX_DELETES) break;
      if (key.startsWith(MUSE_TOOL_CALL_SETTING_PREFIX) && isPrunableMuseToolCallSetting(value, nowMs, key)) {
        bucket.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async compareAndSetAccountSetting(
    accountId: string,
    key: string,
    expectedValue: string | null,
    nextValue: string,
  ): Promise<boolean> {
    if (expectedValue === nextValue) {
      return false;
    }
    let bucket = this.accountSettings.get(accountId);
    const current = bucket?.get(key) ?? null;
    if (current !== expectedValue) {
      return false;
    }
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    bucket.set(key, nextValue);
    return true;
  }

  async setAccountSettingIfAbsent(accountId: string, key: string, value: string): Promise<string> {
    let bucket = this.accountSettings.get(accountId);
    const existing = bucket?.get(key);
    if (existing !== undefined && existing.trim().length > 0) {
      return existing;
    }
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    bucket.set(key, value);
    return value;
  }

  async findAccountBySetting(key: string, value: string): Promise<Account | null> {
    let matched: Account | null = null;
    for (const [accountId, bucket] of this.accountSettings) {
      if (bucket.get(key) === value) {
        const account = this.accounts.get(accountId);
        if (!account) continue;
        // Fail closed if duplicate setting values match multiple accounts.
        if (matched) return null;
        matched = { ...account };
      }
    }
    return matched;
  }

  async backfillConnectedStorageId(): Promise<number> {
    // Earliest-created drive per account = its primary (root) workspace.
    const primaryByAccount = new Map<string, string>();
    for (const storage of [...this.connectedStorages.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )) {
      if (!primaryByAccount.has(storage.accountId)) {
        primaryByAccount.set(storage.accountId, storage.id);
      }
    }
    let filled = 0;
    for (const [id, snapshot] of this.workflowRuns) {
      if (snapshot.connectedStorageId != null) {
        continue;
      }
      const primary = primaryByAccount.get(snapshot.accountId ?? DEFAULT_ACCOUNT_ID);
      if (!primary) {
        continue; // account has no drive — leave the legacy row untouched
      }
      this.workflowRuns.set(id, { ...snapshot, connectedStorageId: primary });
      // Move this season's episode bucket from the null/sentinel key to the
      // primary-drive key so scoped reads still find them after backfill.
      const oldKey = seasonScopeKey(snapshot.season.id, snapshot.connectedStorageId);
      const newKey = seasonScopeKey(snapshot.season.id, primary);
      if (oldKey !== newKey) {
        const bucket = this.episodesBySeason.get(oldKey);
        if (bucket !== undefined) {
          this.episodesBySeason.set(newKey, bucket);
          this.episodesBySeason.delete(oldKey);
        }
      }
      filled += 1;
    }
    return filled;
  }

  async listConnectedStorages(accountId: string): Promise<ConnectedStorage[]> {
    return [...this.connectedStorages.values()]
      .filter((storage) => storage.accountId === accountId)
      .map((storage) => ({ ...storage }));
  }

  async hasAnyConnectedStorage(): Promise<boolean> {
    return this.connectedStorages.size > 0;
  }

  async upsertConnectedStorage(row: UpsertConnectedStorageInput): Promise<void> {
    // Refuse the multi-user unauthenticated sentinel — binds must never land on a ghost account.
    if (row.accountId === "acct_unauthenticated") {
      throw new Error("cannot bind storage to unauthenticated account");
    }
    const key = connectedStorageKey(row.provider, row.providerUid);
    const existing = this.connectedStorages.get(key);
    // Instance-wide UNIQUE(provider, provider_uid) ownership: a different account
    // can NEVER take over (or overwrite) a 网盘 already bound to someone else.
    // The binding path (resolveStorageBinding) rejects first; this is the DB-level
    // backstop so the primitive itself can't be used to steal ownership.
    if (existing && existing.accountId !== row.accountId) {
      return;
    }
    this.connectedStorages.set(key, {
      id: row.id,
      accountId: row.accountId,
      provider: row.provider,
      providerUid: row.providerUid,
      label: row.label ?? null,
      payload: row.payload,
      rootCid: row.rootCid ?? null,
      moviesCid: row.moviesCid ?? null,
      tvCid: row.tvCid ?? null,
      animeCid: row.animeCid ?? null,
      // Mirror Postgres: ON CONFLICT refresh does NOT touch status, so a re-scan
      // (refresh) keeps an existing frozen state until an explicit unfreeze.
      status: existing?.status ?? "active",
      frozenReason: existing?.frozenReason ?? null,
      frozenAt: existing?.frozenAt ?? null,
      createdAt: row.createdAt,
    });
  }

  async deleteConnectedStorage(accountId: string, storageId: string): Promise<void> {
    // The map is keyed by provider+uid, so find the entry by id (fail-closed on
    // account) and drop its key. Tracking data (keyed by (account, cs_id)) is
    // untouched — re-binding the same physical drive restores the same cs_id.
    for (const [key, storage] of this.connectedStorages) {
      if (storage.id === storageId && storage.accountId === accountId) {
        this.connectedStorages.delete(key);
        return;
      }
    }
  }

  async tryUnbindConnectedStorage(
    accountId: string,
    storageId: string,
  ): Promise<
    | { ok: true; storage: ConnectedStorage }
    | { ok: false; reason: "active_runs" | "not_found" }
  > {
    let found: ConnectedStorage | undefined;
    let foundKey: string | undefined;
    for (const [key, storage] of this.connectedStorages) {
      if (storage.id === storageId && storage.accountId === accountId) {
        found = storage;
        foundKey = key;
        break;
      }
    }
    if (!found || foundKey === undefined) {
      return { ok: false, reason: "not_found" };
    }
    const active = await this.listActiveWorkflowRuns({ accountId, connectedStorageId: storageId });
    if (active.length > 0) {
      return { ok: false, reason: "active_runs" };
    }
    this.connectedStorages.delete(foundKey);
    return { ok: true, storage: { ...found } };
  }

  async findConnectedStorageByUid(
    provider: string,
    providerUid: string,
  ): Promise<ConnectedStorage | null> {
    const found = this.connectedStorages.get(connectedStorageKey(provider, providerUid));
    return found ? { ...found } : null;
  }

  async setConnectedStorageStatus(
    storageId: string,
    status: "active" | "frozen",
    frozenReason: string | null,
    frozenAt: string | null,
  ): Promise<void> {
    for (const [key, storage] of this.connectedStorages) {
      if (storage.id === storageId) {
        this.connectedStorages.set(key, { ...storage, status, frozenReason, frozenAt });
        return;
      }
    }
  }

  async createAccount(account: Account): Promise<void> {
    for (const existing of this.accounts.values()) {
      if (existing.username === account.username) {
        throw new DuplicateUsernameError(account.username);
      }
    }
    this.accounts.set(account.id, { ...account });
  }

  async getAccountByUsername(username: string): Promise<Account | null> {
    for (const account of this.accounts.values()) {
      if (account.username === username) {
        return { ...account };
      }
    }
    return null;
  }

  async getAccountById(id: string): Promise<Account | null> {
    const found = this.accounts.get(id);
    return found ? { ...found } : null;
  }

  async listAccounts(): Promise<Account[]> {
    return [...this.accounts.values()].map((account) => ({ ...account }));
  }

  async listRemoteSessions(accountId: string, now: string): Promise<Session[]> {
    return Array.from(this.sessions.values())
      .filter(s => s.accountId === accountId && s.remoteDevice && s.expiresAt > now)
      .sort((a,b) => b.createdAt.localeCompare(a.createdAt))
      .map(s => ({ ...s }));
  }

  async setInitialPassword(accountId: string, hash: string): Promise<boolean> {
    return !!hash && this.updateBrowserAccess(accountId, { expectedHash: "", passwordHash: hash });
  }

  async createSession(session: Session, expectedHash?: string): Promise<boolean> {
    if (expectedHash !== undefined && this.accounts.get(session.accountId)?.passwordHash !== expectedHash) return false;
    this.sessions.set(session.id, { ...session });
    return true;
  }

  async getSession(id: string): Promise<Session | null> {
    const found = this.sessions.get(id);
    return found ? { ...found } : null;
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async adoptDefaultAccount(input: { username: string; passwordHash: string }): Promise<void> {
    const acct = this.accounts.get(DEFAULT_ACCOUNT_ID);
    if (!acct) {
      throw new Error("acct_default missing");
    }
    for (const other of this.accounts.values()) {
      if (other.id !== DEFAULT_ACCOUNT_ID && other.username === input.username) {
        throw new DuplicateUsernameError(input.username);
      }
    }
    this.accounts.set(DEFAULT_ACCOUNT_ID, {
      ...acct,
      username: input.username,
      passwordHash: input.passwordHash,
    });
  }

  async setAccountPassword(accountId: string, passwordHash: string): Promise<void> {
    await this.updateBrowserAccess(accountId, { passwordHash });
  }

  async updateBrowserAccess(accountId: string, change: BrowserAccessChange): Promise<boolean> {
    const acct = this.accounts.get(accountId);
    if (!acct || (change.expectedHash !== undefined && acct.passwordHash !== change.expectedHash)) return false;
    const toggle = "requireLanAuth" in change;
    if (toggle && (accountId !== DEFAULT_ACCOUNT_ID || !acct.passwordHash)) return false;
    if (!toggle) this.accounts.set(accountId, { ...acct, passwordHash: change.passwordHash });
    if (toggle && change.requireLanAuth) this.settings.set(LAN_AUTH_SETTING_KEY, "1");
    else if (accountId === DEFAULT_ACCOUNT_ID && (toggle || !change.passwordHash)) this.settings.delete(LAN_AUTH_SETTING_KEY);
    for (const [id, row] of this.sessions) {
      if (row.accountId === accountId && (!toggle || row.remoteEntry === "lan")) this.sessions.delete(id);
    }
    if (change.replacement) this.sessions.set(change.replacement.id, { ...change.replacement, accountId });
    return true;
  }

  async deleteSessionsForAccount(accountId: string, exceptSessionId?: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.accountId === accountId && id !== exceptSessionId) {
        this.sessions.delete(id);
      }
    }
  }

  async upsertDriveSpaceCache(entry: DriveSpaceCacheEntry): Promise<void> {
    if (!Number.isFinite(entry.totalBytes) || !Number.isFinite(entry.usedBytes)) return;
    this.driveSpaceCache.set(entry.storageId, { ...entry });
  }

  async getDriveSpaceCache(storageId: string): Promise<DriveSpaceCacheEntry | null> {
    const entry = this.driveSpaceCache.get(storageId);
    return entry ? { ...entry } : null;
  }

  private episodeCopyKey(trackedSeasonId: string, episodeCode: string, storageId: string): string {
    return JSON.stringify([trackedSeasonId, episodeCode, storageId]);
  }

  /** Normalize an EpisodeCopy to match SqliteWorkflowRepository and PostgresWorkflowRepository
   *  readback semantics (`fileStatus` is omitted when "present"; `verifiedAt` is omitted when null/empty). */
  private normalizeEpisodeCopy(
    copy: EpisodeCopy,
    resolvedStatus: EpisodeCopyFileStatus | undefined,
    resolvedVerifiedAt: string | null | undefined,
    overrides?: { fileIds?: string[]; sizeBytes?: number | null; quality?: string | null },
  ): EpisodeCopy {
    const rawSize = overrides?.sizeBytes !== undefined ? overrides.sizeBytes : copy.sizeBytes;
    const sizeBytes = rawSize !== null && Number.isFinite(rawSize) ? Math.trunc(rawSize) : null;
    const next: EpisodeCopy = {
      trackedSeasonId: copy.trackedSeasonId,
      episodeCode: copy.episodeCode,
      storageId: copy.storageId,
      fileIds: overrides?.fileIds ? [...overrides.fileIds] : [...copy.fileIds],
      sizeBytes,
      quality: overrides?.quality !== undefined ? overrides.quality : (copy.quality ?? null),
      runId: copy.runId,
      recordedAt: copy.recordedAt,
    };
    if (copy.subtitleFiles && copy.subtitleFiles.length > 0) next.subtitleFiles = copy.subtitleFiles.map((file) => ({ ...file }));
    if (copy.bindingSource) next.bindingSource = copy.bindingSource;
    if (resolvedStatus === "missing_on_drive") {
      next.fileStatus = "missing_on_drive";
    }
    if (typeof resolvedVerifiedAt === "string" && resolvedVerifiedAt.length > 0) {
      next.verifiedAt = resolvedVerifiedAt;
    }
    return next;
  }

  async upsertEpisodeCopies(copies: readonly EpisodeCopy[]): Promise<void> {
    for (const copy of copies) {
      const key = this.episodeCopyKey(copy.trackedSeasonId, copy.episodeCode, copy.storageId);
      const existing = this.episodeCopies.get(key);
      const sizeBytes =
        copy.sizeBytes !== null && Number.isFinite(copy.sizeBytes) ? Math.trunc(copy.sizeBytes) : null;
      const mergedFileIds = copy.fileIds.length > 0 || !existing ? [...copy.fileIds] : [...existing.fileIds];
      const samePhysicalFiles =
        existing !== undefined &&
        (copy.fileIds.length === 0 ||
          (existing.fileIds.length === mergedFileIds.length &&
            existing.fileIds.every((id, idx) => id === mergedFileIds[idx])));
      let resolvedStatus: EpisodeCopyFileStatus | undefined;
      if (copy.fileStatus !== undefined) {
        resolvedStatus = copy.fileStatus;
      } else if (samePhysicalFiles) {
        resolvedStatus = existing?.fileStatus;
      }
      let resolvedVerifiedAt: string | null | undefined;
      if (copy.verifiedAt !== undefined) {
        resolvedVerifiedAt = copy.verifiedAt;
      } else if (copy.fileStatus === undefined && samePhysicalFiles) {
        resolvedVerifiedAt = existing?.verifiedAt;
      }
      const filesChanged = Boolean(existing && copy.fileIds.length > 0 &&
        (existing.fileIds.length !== copy.fileIds.length || existing.fileIds.some((id, index) => id !== copy.fileIds[index])));
      const next = this.normalizeEpisodeCopy(copy, resolvedStatus, resolvedVerifiedAt, {
        fileIds: mergedFileIds,
        sizeBytes: sizeBytes ?? existing?.sizeBytes ?? null,
        quality: (filesChanged && existing?.fileIds.length) || existing?.runId === "virtual_emby_backfill"
          ? copy.quality : copy.quality ?? existing?.quality ?? null,
      });
      const nextSubtitleFiles = filesChanged || !existing
        ? (copy.subtitleFiles ?? [])
        : copy.subtitleFiles && copy.subtitleFiles.length > 0
          ? copy.subtitleFiles
          : (existing.subtitleFiles ?? []);
      if (nextSubtitleFiles.length > 0) next.subtitleFiles = nextSubtitleFiles.map((file) => ({ ...file }));
      const nextBindingSource = filesChanged || !existing ? copy.bindingSource : copy.bindingSource ?? existing.bindingSource;
      if (nextBindingSource) next.bindingSource = nextBindingSource;
      this.episodeCopies.set(key, next);
    }
  }

  async upsertIndexedEpisodeCopies(copies: readonly EpisodeCopy[]): Promise<number> {
    let changed = 0;
    for (const copy of copies) {
      const key = this.episodeCopyKey(copy.trackedSeasonId, copy.episodeCode, copy.storageId);
      const existing = this.episodeCopies.get(key);
      if (!existing) {
        this.episodeCopies.set(key, this.normalizeEpisodeCopy(copy, copy.fileStatus, copy.verifiedAt));
        changed += 1;
      } else if (existing.fileStatus !== "missing_on_drive" && existing.fileIds.length === 0) {
        const rawSize =
          copy.sizeBytes !== null && copy.sizeBytes !== undefined && Number.isFinite(copy.sizeBytes)
            ? Math.trunc(copy.sizeBytes)
            : null;
        this.episodeCopies.set(
          key,
          this.normalizeEpisodeCopy(copy, "present", copy.verifiedAt, {
            fileIds: [...copy.fileIds],
            sizeBytes: rawSize ?? existing.sizeBytes ?? null,
            quality: existing.runId === "virtual_emby_backfill" ? copy.quality : copy.quality ?? existing.quality ?? null,
          }),
        );
        changed += 1;
      }
    }
    return changed;
  }

  async insertEpisodeCopiesIfAbsent(copies: readonly EpisodeCopy[]): Promise<number> {
    let inserted = 0;
    for (const copy of copies) {
      const key = this.episodeCopyKey(copy.trackedSeasonId, copy.episodeCode, copy.storageId);
      if (this.episodeCopies.has(key)) continue;
      const next = this.normalizeEpisodeCopy(copy, copy.fileStatus, copy.verifiedAt);
      this.episodeCopies.set(key, next);
      inserted += 1;
    }
    return inserted;
  }

  async markEpisodeCopyFileMissing(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileId: string;
    verifiedAt: string;
  }): Promise<boolean> {
    const key = this.episodeCopyKey(input.trackedSeasonId, input.episodeCode, input.storageId);
    const existing = this.episodeCopies.get(key);
    const ep = this.episodesBySeason.get(seasonScopeKey(input.trackedSeasonId, input.storageId))
      ?.find(e => e.episodeCode === input.episodeCode);
    const next = pruneMissingFile(existing, ep, input.fileId);
    if (!next) return false;
    const base = existing ?? { trackedSeasonId: input.trackedSeasonId, episodeCode: input.episodeCode,
      storageId: input.storageId, fileIds: [], quality: null, sizeBytes: null, runId: "", recordedAt: input.verifiedAt };
    this.episodeCopies.set(key, this.normalizeEpisodeCopy({ ...base, ...next }, next.fileStatus, input.verifiedAt));
    return true;
  }

  async verifyCopyStatus(expected: EpisodeCopy, status: EpisodeCopyFileStatus, verifiedAt: string, nextFileIds?: readonly string[]): Promise<boolean> {
    const key = this.episodeCopyKey(expected.trackedSeasonId, expected.episodeCode, expected.storageId);
    const current = this.episodeCopies.get(key);
    if (!current || current.runId !== expected.runId || current.recordedAt !== expected.recordedAt ||
        (current.fileStatus ?? "present") !== (expected.fileStatus ?? "present") ||
        (current.verifiedAt ?? null) !== (expected.verifiedAt ?? null) ||
        JSON.stringify(current.fileIds) !== JSON.stringify(expected.fileIds)) return false;
    const base = nextFileIds?.length ? { ...current, fileIds: [...nextFileIds] } : current;
    this.episodeCopies.set(key, this.normalizeEpisodeCopy(base, status, verifiedAt));
    return true;
  }

  async setEpisodeCopyFileStatus(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileStatus: EpisodeCopyFileStatus;
    verifiedAt: string;
  }): Promise<void> {
    const key = this.episodeCopyKey(input.trackedSeasonId, input.episodeCode, input.storageId);
    const existing = this.episodeCopies.get(key);
    const base: EpisodeCopy = existing ?? {
      trackedSeasonId: input.trackedSeasonId,
      episodeCode: input.episodeCode,
      storageId: input.storageId,
      fileIds: [],
      sizeBytes: null,
      quality: null,
      runId: "",
      recordedAt: input.verifiedAt,
    };
    this.episodeCopies.set(key, this.normalizeEpisodeCopy(base, input.fileStatus, input.verifiedAt));
  }

  async listEpisodeCopies(trackedSeasonId: string): Promise<EpisodeCopy[]> {
    return [...this.episodeCopies.values()]
      .filter((c) => c.trackedSeasonId === trackedSeasonId)
      .sort(
        (a, b) =>
          compareEpisodeCodes(a.episodeCode, b.episodeCode) ||
          a.storageId.localeCompare(b.storageId),
      )
      .map((c) => ({ ...c, fileIds: [...c.fileIds] }));
  }

  async listEpisodeCopiesForSeasons(trackedSeasonIds: readonly string[]): Promise<EpisodeCopy[]> {
    if (trackedSeasonIds.length === 0) return [];
    const wanted = new Set(trackedSeasonIds);
    return [...this.episodeCopies.values()]
      .filter((c) => wanted.has(c.trackedSeasonId))
      .sort(
        (a, b) =>
          a.trackedSeasonId.localeCompare(b.trackedSeasonId) ||
          compareEpisodeCodes(a.episodeCode, b.episodeCode) ||
          a.storageId.localeCompare(b.storageId),
      )
      .map((c) => ({ ...c, fileIds: [...c.fileIds] }));
  }

  async upsertPlaybackProgress(entry: PlaybackProgress): Promise<void> {
    const key = playbackProgressKey(entry);
    const resetAt = entry.resetAt === undefined ? this.playbackProgress.get(key)?.resetAt : entry.resetAt;
    this.playbackProgress.set(key, {
      accountId: entry.accountId,
      tmdbId: Math.trunc(entry.tmdbId),
      mediaType: entry.mediaType,
      seasonNumber: Math.trunc(entry.seasonNumber),
      episodeNumber: Math.trunc(entry.episodeNumber),
      positionTicks: Math.max(0, Math.trunc(entry.positionTicks)),
      durationTicks: Math.max(0, Math.trunc(entry.durationTicks)),
      played: Boolean(entry.played),
      playCount: Math.max(0, Math.trunc(entry.playCount)),
      lastPlayedAt: entry.lastPlayedAt,
      ...(resetAt == null ? {} : { resetAt }),
    });
  }

  async commitPlaybackReport(report: PlaybackReportWriteInput): Promise<PlaybackReportResult> {
    const wkey = normalizePlaybackWriterKey(report.item);
    const writerKey = JSON.stringify([wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber]);
    const session = playbackReportSessionId(report);
    const sessionKey = session === undefined ? null : JSON.stringify([writerKey, report.source, session]);
    const progressKey = playbackProgressKey({
      ...report.item,
      seasonNumber: wkey.seasonNumber,
      episodeNumber: wkey.episodeNumber,
    });
    const prevProgress = this.playbackProgress.get(progressKey);
    const existing = prevProgress ? { ...prevProgress } : null;
    const writer = this.playbackWriters.get(writerKey) ?? null;
    const sessionState = sessionKey ? this.playbackWriterSessions.get(sessionKey) ?? null : null;
    const decision = evaluatePlaybackReportDecision({ report, existing, writer, sessionState });
    if (decision.upsertRow) {
      const entry = decision.upsertRow;
      const upsertKey = playbackProgressKey(entry);
      const resetAt = entry.resetAt === undefined ? this.playbackProgress.get(upsertKey)?.resetAt : entry.resetAt;
      this.playbackProgress.set(upsertKey, {
        accountId: entry.accountId,
        tmdbId: Math.trunc(entry.tmdbId),
        mediaType: entry.mediaType,
        seasonNumber: Math.trunc(entry.seasonNumber),
        episodeNumber: Math.trunc(entry.episodeNumber),
        positionTicks: Math.max(0, Math.trunc(entry.positionTicks)),
        durationTicks: Math.max(0, Math.trunc(entry.durationTicks)),
        played: Boolean(entry.played),
        playCount: Math.max(0, Math.trunc(entry.playCount)),
        lastPlayedAt: entry.lastPlayedAt,
        ...(resetAt == null ? {} : { resetAt }),
      });
    }
    if (decision.retirePendingSessions) {
      for (const [k, s] of this.playbackWriterSessions) {
        if (
          s.accountId === wkey.accountId &&
          s.mediaNamespace === wkey.mediaNamespace &&
          s.tmdbId === wkey.tmdbId &&
          s.seasonNumber === wkey.seasonNumber &&
          s.episodeNumber === wkey.episodeNumber &&
          !s.retired &&
          s.generation === 0
        ) {
          this.playbackWriterSessions.set(k, { ...s, retired: true, updatedAt: report.now });
        }
      }
    }
    for (const s of [decision.retiredSession, decision.nextSession]) {
      if (s) this.playbackWriterSessions.set(JSON.stringify([writerKey, s.source, s.sessionId]), { ...s });
    }
    if (decision.nextWriter) {
      this.playbackWriters.set(writerKey, { ...decision.nextWriter });
    }
    return decision.result;
  }

  async invalidatePlaybackWriters(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    seasonNumber?: number;
    episodeNumber?: number;
    now: string;
  }): Promise<void> {
    const isMovie = input.mediaType === "movie";
    const ns: "movie" | "tv" = isMovie ? "movie" : "tv";
    const tmdbId = Math.trunc(input.tmdbId);
    const sNum = isMovie ? 1 : input.seasonNumber === undefined ? undefined : Math.trunc(input.seasonNumber);
    const eNum = isMovie ? 1 : input.episodeNumber === undefined ? undefined : Math.trunc(input.episodeNumber);
    const matches = (w: { accountId: string; mediaNamespace: "movie" | "tv"; tmdbId: number; seasonNumber: number; episodeNumber: number }) =>
      w.accountId === input.accountId &&
      w.mediaNamespace === ns &&
      w.tmdbId === tmdbId &&
      (sNum === undefined || w.seasonNumber === sNum) &&
      (eNum === undefined || w.episodeNumber === eNum);
    for (const [k, s] of this.playbackWriterSessions) {
      if (matches(s) && !s.retired) {
        this.playbackWriterSessions.set(k, { ...s, retired: true, updatedAt: input.now });
      }
    }
    for (const [k, w] of this.playbackWriters) {
      if (matches(w)) {
        this.playbackWriters.set(k, {
          ...w,
          sessionId: "",
          generation: w.generation + 1,
          lastOrder: null,
          terminal: true,
          resumed: false,
          updatedAt: input.now,
        });
      }
    }
    if (sNum !== undefined && eNum !== undefined) {
      const exactKey = JSON.stringify([input.accountId, ns, tmdbId, sNum, eNum]);
      if (!this.playbackWriters.has(exactKey)) {
        this.playbackWriters.set(exactKey, {
          accountId: input.accountId,
          mediaNamespace: ns,
          tmdbId,
          seasonNumber: sNum,
          episodeNumber: eNum,
          source: "web",
          sessionId: "",
          generation: 1,
          lastOrder: null,
          terminal: true,
          resumed: false,
          lastReceiptJson: null,
          updatedAt: input.now,
        });
      }
    }
  }

  async markPlaybackEpisodes(input: PlaybackEpisodeMark): Promise<void> {
    input.signal?.throwIfAborted();
    const { accountId, mediaType, tmdbId, played, source, now } = input;
    // Stage all changes before publishing any of them, without yielding to another writer.
    const rows = new Map<string, PlaybackProgress>();
    const writers = new Map<string, PlaybackWriterRecord>();
    for (const target of distinctPlaybackEpisodes(input.targets)) {
      const item = { accountId, mediaType, tmdbId, ...target };
      const key = playbackProgressKey(item);
      const existing = this.playbackProgress.get(key);
      const wkey = normalizePlaybackWriterKey(item);
      const writerKey = playbackWriterKeyString(wkey);
      const writer = this.playbackWriters.get(writerKey);
      // Clearing an unseen episode still fences its writers but must not create viewing history.
      if (played || (existing && (existing.played || existing.positionTicks !== 0 || existing.lastPlayedAt))) {
        rows.set(key, {
          ...item, positionTicks: 0, durationTicks: existing?.durationTicks ?? 0, played,
          playCount: (existing?.playCount ?? 0) + Number(played && !existing?.played),
          lastPlayedAt: now, ...(existing?.resetAt == null ? {} : { resetAt: existing.resetAt }),
        });
      }
      writers.set(writerKey, {
        ...wkey, source, sessionId: "", generation: (writer?.generation ?? 0) + 1, lastOrder: null,
        terminal: true, resumed: false, lastReceiptJson: null, updatedAt: now,
      });
    }
    for (const [key, session] of this.playbackWriterSessions) {
      // An established anonymous stream can restart from a new clock after the generation changes.
      if (!session.retired && (session.sessionId !== "" || session.generation === 0) &&
          writers.has(playbackWriterKeyString(session))) {
        this.playbackWriterSessions.set(key, { ...session, retired: true, updatedAt: now });
      }
    }
    for (const [key, row] of rows) this.playbackProgress.set(key, row);
    for (const [key, writer] of writers) this.playbackWriters.set(key, writer);
  }

  async markTitlePlaybackProgress(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    played: boolean;
    targets?: ReadonlyArray<{ seasonNumber: number; episodeNumber: number }>;
    now: string;
  }): Promise<{ changed: boolean }> {
    const tmdbId = Math.trunc(input.tmdbId);
    const isMovie = input.mediaType === "movie";
    const ns: "movie" | "tv" = isMovie ? "movie" : "tv";
    const existingRows = [...this.playbackProgress.values()].filter((row) =>
      row.accountId === input.accountId &&
      row.tmdbId === tmdbId &&
      (isMovie ? row.mediaType === "movie" : row.mediaType !== "movie"),
    );
    let changed = false;
    if (!input.played) {
      for (const row of existingRows) {
        if (!row.played && row.positionTicks === 0 && !row.lastPlayedAt) continue;
        changed = true;
        const key = playbackProgressKey(row);
        this.playbackProgress.set(key, {
          ...row,
          positionTicks: 0,
          played: false,
          lastPlayedAt: input.now,
        });
      }
    } else {
      const targets = isMovie
        ? [{ seasonNumber: 1, episodeNumber: 1 }]
        : input.targets && input.targets.length > 0
          ? input.targets
          : [{ seasonNumber: 1, episodeNumber: 1 }];
      const existingMap = new Map(existingRows.map((r) => [`${r.seasonNumber}:${r.episodeNumber}`, r]));
      for (const t of targets) {
        const sNum = Math.trunc(t.seasonNumber);
        const eNum = Math.trunc(t.episodeNumber);
        const prev = existingMap.get(`${sNum}:${eNum}`);
        changed = true;
        const nextRow: PlaybackProgress = {
          accountId: input.accountId,
          tmdbId,
          mediaType: input.mediaType,
          seasonNumber: sNum,
          episodeNumber: eNum,
          positionTicks: 0,
          durationTicks: prev?.durationTicks ?? 0,
          played: true,
          playCount: prev?.played ? prev.playCount : (prev?.playCount ?? 0) + 1,
          lastPlayedAt: input.now,
          ...(prev?.resetAt == null ? {} : { resetAt: prev.resetAt }),
        };
        this.playbackProgress.set(playbackProgressKey(nextRow), nextRow);
        const exactKey = JSON.stringify([input.accountId, ns, tmdbId, sNum, eNum]);
        const prevWriter = this.playbackWriters.get(exactKey);
        this.playbackWriters.set(exactKey, {
          accountId: input.accountId,
          mediaNamespace: ns,
          tmdbId,
          seasonNumber: sNum,
          episodeNumber: eNum,
          source: "web",
          sessionId: "",
          generation: (prevWriter?.generation ?? 0) + 1,
          lastOrder: null,
          terminal: true,
          resumed: false,
          lastReceiptJson: null,
          updatedAt: input.now,
        });
      }
    }
    for (const [k, s] of this.playbackWriterSessions) {
      if (s.accountId === input.accountId && s.mediaNamespace === ns && s.tmdbId === tmdbId && !s.retired) {
        this.playbackWriterSessions.set(k, { ...s, retired: true, updatedAt: input.now });
      }
    }
    for (const [k, w] of this.playbackWriters) {
      if (w.accountId === input.accountId && w.mediaNamespace === ns && w.tmdbId === tmdbId && w.updatedAt !== input.now) {
        this.playbackWriters.set(k, {
          ...w,
          sessionId: "",
          generation: w.generation + 1,
          lastOrder: null,
          terminal: true,
          resumed: false,
          updatedAt: input.now,
        });
      }
    }
    return { changed };
  }

  async getPlaybackProgress(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeNumber: number;
  }): Promise<PlaybackProgress | null> {
    const found = this.playbackProgress.get(playbackProgressKey(input));
    return found ? { ...found } : null;
  }

  async listPlaybackProgress(
    accountId: string,
    filter?: { tmdbId?: number; mediaType?: MediaType },
  ): Promise<PlaybackProgress[]> {
    return [...this.playbackProgress.values()]
      .filter((entry) => {
        if (entry.accountId !== accountId) return false;
        if (filter?.tmdbId !== undefined && entry.tmdbId !== Math.trunc(filter.tmdbId)) return false;
        if (filter?.mediaType !== undefined && entry.mediaType !== filter.mediaType) return false;
        return true;
      })
      .sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt))
      .map((entry) => ({ ...entry }));
  }

  async upsertLocalSubtitle(
    entry: LocalSubtitle,
    options?: { maxPerEpisode?: number },
  ): Promise<{ subtitle: LocalSubtitle; deduplicated: boolean }> {
    const tmdbId = Math.trunc(entry.tmdbId);
    const seasonNumber = Math.trunc(entry.seasonNumber);
    let existingForEpisodeCount = 0;
    for (const existing of this.localSubtitles.values()) {
      if (
        existing.accountId === entry.accountId &&
        existing.tmdbId === tmdbId &&
        existing.mediaType === entry.mediaType &&
        existing.seasonNumber === seasonNumber &&
        existing.episodeCode === entry.episodeCode
      ) {
        existingForEpisodeCount += 1;
        if (existing.sha256 === entry.sha256) {
          return { subtitle: { ...existing }, deduplicated: true };
        }
      }
    }
    if (this.localSubtitles.has(entry.id)) {
      throw new Error(`LOCAL_SUBTITLE_DUPLICATE_ID: subtitle id ${entry.id} already exists`);
    }
    if (options?.maxPerEpisode !== undefined && existingForEpisodeCount >= options.maxPerEpisode) {
      throw new Error(
        `LOCAL_SUBTITLE_LIMIT_REACHED: ${entry.episodeCode} already has ${options.maxPerEpisode} local subtitles`,
      );
    }
    const stored: LocalSubtitle = {
      ...entry,
      tmdbId,
      seasonNumber,
      sizeBytes: Math.max(0, Math.trunc(entry.sizeBytes)),
    };
    this.localSubtitles.set(stored.id, stored);
    return { subtitle: { ...stored }, deduplicated: false };
  }

  async listLocalSubtitles(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber?: number;
    episodeCode?: string;
  }): Promise<LocalSubtitle[]> {
    const tmdbId = Math.trunc(input.tmdbId);
    const seasonFilter = input.seasonNumber === undefined ? undefined : Math.trunc(input.seasonNumber);
    return [...this.localSubtitles.values()]
      .filter((row) => {
        if (row.accountId !== input.accountId) return false;
        if (row.tmdbId !== tmdbId) return false;
        if (row.mediaType !== input.mediaType) return false;
        if (seasonFilter !== undefined && row.seasonNumber !== seasonFilter) return false;
        if (input.episodeCode !== undefined && row.episodeCode !== input.episodeCode) return false;
        return true;
      })
      .sort(
        (a, b) =>
          a.seasonNumber - b.seasonNumber ||
          compareEpisodeCodes(a.episodeCode, b.episodeCode) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )
      .map((row) => ({ ...row }));
  }

  async getLocalSubtitleById(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    const found = this.localSubtitles.get(input.id);
    if (!found || found.accountId !== input.accountId) return null;
    return { ...found };
  }

  async deleteLocalSubtitle(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    const found = this.localSubtitles.get(input.id);
    if (!found || found.accountId !== input.accountId) return null;
    this.localSubtitles.delete(input.id);
    return { ...found };
  }

  async listTitlesMissingGenreIndex(accountId: string): Promise<GenreIndexTarget[]> {
    const missing = new Map<string, GenreIndexTarget>();
    for (const { title } of await this.listTrackedSeasonStates(accountId)) {
      if (title.genres === undefined) missing.set(title.id, { id: title.id, tmdbId: title.tmdbId, type: title.type });
    }
    return [...missing.values()];
  }

  async compareAndSetTitleGenres(input: GenreIndexFill): Promise<boolean> {
    const genres = normalizeGenreIds(input.genres);
    if (!genres) return false;
    const rows = [...this.workflowRuns.values()].filter(row => isVisibleTrackedSnapshot(row) && row.title.id === input.id);
    if (!rows.some(row => row.accountId === input.accountId && row.season.mediaTitleId === input.id) ||
        rows.some(({ title }) => title.tmdbId !== input.tmdbId || title.type !== input.type || title.genres !== undefined)) return false;
    for (const row of rows) row.title.genres = genres;
    return true;
  }

  async getTmdbEnrichment(input: {
    tmdbKind: TmdbEnrichmentKind;
    tmdbId: number;
    seasonNumber: number;
  }): Promise<TmdbEnrichmentRecord | null> {
    const key = tmdbEnrichmentKey(input);
    const found = this.tmdbEnrichments.get(key);
    return found ? structuredClone(found) : null;
  }

  async listTmdbEnrichments(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentRecord[]> {
    if (keys.length === 0) return [];
    const allowed = new Set(keys.map((k) => `${k.tmdbKind}:${Math.trunc(k.tmdbId)}`));
    const out: TmdbEnrichmentRecord[] = [];
    for (const record of this.tmdbEnrichments.values()) {
      if (allowed.has(`${record.tmdbKind}:${record.tmdbId}`)) {
        out.push(structuredClone(record));
      }
    }
    return out;
  }

  async listTmdbEnrichmentMeta(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentMeta[]> {
    if (keys.length === 0) return [];
    const allowed = new Set(keys.map((k) => `${k.tmdbKind}:${Math.trunc(k.tmdbId)}`));
    const out: TmdbEnrichmentMeta[] = [];
    for (const record of this.tmdbEnrichments.values()) {
      if (allowed.has(`${record.tmdbKind}:${record.tmdbId}`)) {
        const genreIds = record.seasonNumber === 0 ? normalizeGenreIds(record.titleData?.genreIds) : undefined;
        out.push({
          tmdbKind: record.tmdbKind,
          tmdbId: record.tmdbId,
          seasonNumber: record.seasonNumber,
          ...(genreIds ? { genreIds } : {}),
          ...(record.titleData?.lastEpisodeToAir !== undefined ? { broadcastChecked: true } : {}),
          ...(record.titleData?.status ? { status: record.titleData.status } : {}),
          fetchedAt: record.fetchedAt,
        });
      }
    }
    return out;
  }

  async upsertTmdbEnrichment(record: TmdbEnrichmentRecord): Promise<void> {
    assertValidTmdbEnrichmentRecord(record);
    const normalized: TmdbEnrichmentRecord =
      record.seasonNumber === 0 && record.titleData
        ? structuredClone({
            tmdbKind: record.tmdbKind,
            tmdbId: record.tmdbId,
            seasonNumber: 0 as const,
            titleData: record.titleData,
            fetchedAt: record.fetchedAt,
          })
        : structuredClone({
            tmdbKind: "tv" as const,
            tmdbId: record.tmdbId,
            seasonNumber: record.seasonNumber,
            seasonData: record.seasonData!,
            fetchedAt: record.fetchedAt,
          });
    this.tmdbEnrichments.set(tmdbEnrichmentKey(normalized), normalized);
  }

  async appendMuseMessage(entry: MuseMessageRecord): Promise<void> {
    if (!VALID_MUSE_ROLES.has(entry.role)) {
      throw new Error(`Invalid Muse message role: ${String(entry.role)}`);
    }
    if (!VALID_MUSE_CHANNELS.has(entry.channel)) {
      throw new Error(`Invalid Muse message channel: ${String(entry.channel)}`);
    }
    const existing = this.museMessages.get(entry.id);
    if (existing) {
      // Idempotent retry: preserve original timestamp, owner, and role so retries never overwrite another role.
      if (existing.accountId !== entry.accountId || existing.role !== entry.role) return;
      this.museMessages.set(entry.id, {
        ...existing,
        partsJson: entry.partsJson,
        channel: entry.channel,
      });
      return;
    }
    this.museMessages.set(entry.id, { ...entry });
  }

  async getMuseMessageById(accountId: string, messageId: string): Promise<MuseMessageRecord | null> {
    const existing = this.museMessages.get(messageId);
    if (
      !existing ||
      existing.accountId !== accountId ||
      !VALID_MUSE_ROLES.has(existing.role) ||
      !VALID_MUSE_CHANNELS.has(existing.channel)
    ) {
      return null;
    }
    return { ...existing };
  }

  async findMuseMessageByToolCallId(accountId: string, toolCallId: string): Promise<MuseMessageRecord | null> {
    const rows = [...this.museMessages.values()]
      .filter(
        (m) =>
          m.accountId === accountId &&
          m.role === "assistant" &&
          VALID_MUSE_CHANNELS.has(m.channel) &&
          m.partsJson.includes(toolCallId),
      )
      .sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id.localeCompare(a.id),
      );
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.partsJson) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.some((p) => p && typeof p === "object" && (p as { toolCallId?: unknown }).toolCallId === toolCallId)
        ) {
          return { ...row };
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  async compareAndUpdateMuseMessageParts(
    accountId: string,
    messageId: string,
    expectedPartsJson: string,
    nextPartsJson: string,
  ): Promise<boolean> {
    const existing = this.museMessages.get(messageId);
    if (!existing || existing.accountId !== accountId || existing.partsJson !== expectedPartsJson) {
      return false;
    }
    this.museMessages.set(messageId, { ...existing, partsJson: nextPartsJson });
    return true;
  }

  async listMuseMessages(
    accountId: string,
    options?: {
      limit?: number;
      after?: { createdAt: string; id: string };
      before?: { createdAt: string; id: string };
    },
  ): Promise<MuseMessageRecord[]> {
    const limit = normalizeMuseListLimit(options?.limit);
    let rows = [...this.museMessages.values()]
      .filter((m) => m.accountId === accountId && VALID_MUSE_ROLES.has(m.role) && VALID_MUSE_CHANNELS.has(m.channel))
      .sort((a, b) =>
        a.createdAt < b.createdAt
          ? -1
          : a.createdAt > b.createdAt
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      );
    if (options?.after) {
      const { createdAt, id } = options.after;
      rows = rows.filter((m) => m.createdAt > createdAt || (m.createdAt === createdAt && m.id > id));
      return rows.slice(0, limit).map((m) => ({ ...m }));
    }
    if (options?.before) {
      const { createdAt, id } = options.before;
      rows = rows.filter((m) => m.createdAt < createdAt || (m.createdAt === createdAt && m.id < id));
      return rows.slice(-limit).map((m) => ({ ...m }));
    }
    return rows.slice(-limit).map((m) => ({ ...m }));
  }

  async searchMuseMessages(
    accountId: string,
    query: string,
    options?: { excludeMessageIds?: readonly string[]; limit?: number },
  ): Promise<MuseMessageSearchHit[]> {
    if (!accountId || accountId === "acct_unauthenticated") return [];
    const tokens = parseMuseSearchTokens(query);
    if (tokens.length === 0) return [];
    const limit = Math.min(20, Math.max(1, Math.floor(options?.limit ?? 8)));
    const excludeSet = new Set(options?.excludeMessageIds ?? []);

    const candidates = [...this.museMessages.values()]
      .filter(
        (m) =>
          m.accountId === accountId &&
          (m.role === "user" || m.role === "assistant") &&
          !excludeSet.has(m.id),
      )
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || (a.id === b.id ? 0 : a.id > b.id ? -1 : 1),
      );

    const hits: MuseMessageSearchHit[] = [];
    for (const msg of candidates) {
      const text = extractSearchableMuseMessageText(msg.partsJson);
      if (!matchesMuseSearchTokens(text, tokens)) continue;
      hits.push({
        id: msg.id,
        role: msg.role,
        snippet: buildMuseMessageSearchSnippet(text, tokens, 240),
        createdAt: msg.createdAt,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async deleteMuseMessage(accountId: string, messageId: string): Promise<void> {
    const existing = this.museMessages.get(messageId);
    if (existing && existing.accountId === accountId) {
      this.museMessages.delete(messageId);
    }
  }

  async clearMuseMessages(accountId: string): Promise<void> {
    for (const [id, msg] of this.museMessages.entries()) {
      if (msg.accountId === accountId) this.museMessages.delete(id);
    }
    this.museThreads.delete(accountId);
    // Synchronous update so overlapping clears NEVER read the same epoch across an await.
    let bucket = this.accountSettings.get(accountId);
    if (!bucket) {
      bucket = new Map<string, string>();
      this.accountSettings.set(accountId, bucket);
    }
    const prevEpoch = Number(bucket.get(MUSE_THREAD_EPOCH_SETTING_KEY)) || 0;
    bucket.set(MUSE_THREAD_EPOCH_SETTING_KEY, String(prevEpoch + 1));
  }

  async getMuseThread(accountId: string): Promise<MuseThreadRecord | null> {
    const found = this.museThreads.get(accountId);
    return found ? { ...found } : null;
  }

  async upsertMuseThread(entry: MuseThreadRecord): Promise<void> {
    this.museThreads.set(entry.accountId, { ...entry });
  }

  async compareAndUpsertMuseThread(
    entry: MuseThreadRecord,
    expectedCompactedThroughId: string | null,
    expectedEpoch?: string | null,
  ): Promise<boolean> {
    if (expectedEpoch !== undefined) {
      const currentRaw = this.accountSettings.get(entry.accountId)?.get(MUSE_THREAD_EPOCH_SETTING_KEY) ?? null;
      const normCurrent = currentRaw && currentRaw !== "0" ? currentRaw : "0";
      const normExpected = expectedEpoch && expectedEpoch !== "0" ? expectedEpoch : "0";
      if (normCurrent !== normExpected) return false;
    }
    const existing = this.museThreads.get(entry.accountId) ?? null;
    if (expectedCompactedThroughId === null) {
      if (existing !== null) return false;
      this.museThreads.set(entry.accountId, { ...entry });
      return true;
    }
    if (!existing || existing.compactedThroughId !== expectedCompactedThroughId) {
      return false;
    }
    this.museThreads.set(entry.accountId, { ...entry });
    return true;
  }

  async upsertMuseSpace(entry: MuseSpaceRecord): Promise<void> {
    this.museSpaces.set(`${entry.accountId}::${entry.slug}`, {
      ...entry,
      kind: normalizeMuseSpaceKind(entry.kind),
    });
  }

  async listMuseSpaces(accountId: string): Promise<MuseSpaceRecord[]> {
    return [...this.museSpaces.values()]
      .filter((s) => s.accountId === accountId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
      .map((s) => ({ ...s, kind: normalizeMuseSpaceKind(s.kind) }));
  }

  async deleteMuseSpace(accountId: string, slug: string): Promise<void> {
    this.museSpaces.delete(`${accountId}::${slug}`);
  }

  async upsertUserMemory(entry: UserMemoryRecord): Promise<void> {
    this.userMemories.set(`${entry.accountId}::${entry.key}`, { ...entry });
  }

  async listUserMemories(accountId: string): Promise<UserMemoryRecord[]> {
    return [...this.userMemories.values()]
      .filter((m) => m.accountId === accountId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((m) => ({ ...m }));
  }

  async deleteUserMemory(accountId: string, key: string): Promise<void> {
    this.userMemories.delete(`${accountId}::${key}`);
  }

  async obtainedEpisodesForSeason(
    trackedSeasonId: string,
    accountId: string = DEFAULT_ACCOUNT_ID,
  ): Promise<CrossDriveEpisodeOwnership[]> {
    const copies = await this.listEpisodeCopies(trackedSeasonId);
    const storages = this.currentSeasonDrives(trackedSeasonId, { accountId, connectedStorageId: null })
      .map(snapshot => snapshot.connectedStorageId ?? UNSCOPED_STORAGE);
    const ownedStorages = new Set(
      (await this.listConnectedStorages(accountId)).map((s) => s.id),
    );
    for (const sid of storages) {
      if (sid !== UNSCOPED_STORAGE) ownedStorages.add(sid);
    }
    const driveEpisodeBuckets = storages.map((storageId) => ({
      storageId,
      episodes: this.episodesBySeason.get(seasonScopeKey(trackedSeasonId, storageId)) ?? [],
    }));
    return buildCrossDriveEpisodeOwnership({
      driveEpisodeBuckets,
      copies,
      ownedStorageIds: ownedStorages,
      unscopedStorageSentinel: UNSCOPED_STORAGE,
    });
  }

  async recordDeadLink(input: {
    key: string;
    kind: DeadLink["kind"];
    reason: string;
    permanent: boolean;
    ttlMs?: number;
    now?: string;
  }): Promise<void> {
    // Idempotent: keep the first record (when it was first proven dead).
    if (this.deadLinks.has(input.key)) {
      return;
    }
    const recordedAt = input.now ?? new Date().toISOString();
    this.deadLinks.set(input.key, {
      key: input.key,
      kind: input.kind,
      reason: input.reason,
      permanent: input.permanent,
      recordedAt,
      expiresAt: input.permanent
        ? null
        : new Date(new Date(recordedAt).getTime() + (input.ttlMs ?? MAGNET_DEAD_LINK_TTL_MS)).toISOString(),
    });
  }

  async listDeadLinkKeys(options?: { now?: string; permanentOnly?: boolean }): Promise<string[]> {
    const now = options?.now ?? new Date().toISOString();
    return [...this.deadLinks.values()]
      .filter((link) => link.expiresAt === null || (!options?.permanentOnly && link.expiresAt > now))
      .map((link) => link.key);
  }

  async listAgentMemories(input: Parameters<AgentMemoryStore["listAgentMemories"]>[0]): Promise<AgentMemory[]> {
    const titleKey = input.scope === "title" ? requireMemoryTitleKey(input.titleKey) : null;
    return [...this.agentMemories.values()]
      .filter((m) => m.accountId === input.accountId && m.scope === input.scope && m.titleKey === titleKey)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
      .map((m) => ({ ...m }));
  }

  async upsertAgentMemory(input: Parameters<AgentMemoryStore["upsertAgentMemory"]>[0]): Promise<AgentMemory> {
    const titleKey = input.entry.scope === "title" ? requireMemoryTitleKey(input.titleKey) : null;
    const inScope = [...this.agentMemories.values()].filter(
      (m) => m.accountId === input.accountId && m.scope === input.entry.scope && m.titleKey === titleKey,
    );
    const existing = inScope.find((m) => m.name === input.entry.name);
    // No await between these checks and the set below → atomic for the in-memory store.
    if (input.onlyDrive && existing && !memoryDriveAllows(existing.provider, input.onlyDrive, input.legacyDrive)) {
      throw memoryOtherDriveError(input.entry.scope, input.entry.name, existing.provider!, input.onlyDrive);
    }
    if (!existing && input.maxEntries !== undefined && inScope.length >= input.maxEntries) {
      throw memoryFullError(input.entry.scope, inScope.length, input.maxEntries);
    }
    const row: AgentMemory = {
      id: existing?.id ?? `mem_${globalThis.crypto.randomUUID()}`,
      accountId: input.accountId,
      scope: input.entry.scope,
      titleKey,
      name: input.entry.name,
      description: input.entry.description,
      kind: input.entry.kind,
      body: input.entry.body,
      provider: input.entry.provider ?? null,
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
      lastUsedAt: existing?.lastUsedAt ?? null,
      sourceRunId: input.sourceRunId ?? existing?.sourceRunId ?? null,
    };
    this.agentMemories.set(row.id, row);
    return { ...row };
  }

  async deleteAgentMemory(input: Parameters<AgentMemoryStore["deleteAgentMemory"]>[0]): Promise<boolean> {
    const titleKey = input.scope === "title" ? requireMemoryTitleKey(input.titleKey) : null;
    for (const [id, m] of this.agentMemories) {
      if (m.accountId === input.accountId && m.scope === input.scope && m.titleKey === titleKey && m.name === input.name) {
        if (input.onlyDrive && !memoryDriveAllows(m.provider, input.onlyDrive, input.legacyDrive)) {
          throw memoryOtherDriveError(input.scope, input.name, m.provider!, input.onlyDrive);
        }
        this.agentMemories.delete(id);
        return true;
      }
    }
    return false;
  }

  async listCuePosterPaths(accountId: string) {
    const scope = normalizeScope(accountId);
    const latestBySeason = new Map<string, { startedAt: string; posterPath: string | null | undefined }>();
    for (const snapshot of this.workflowRuns.values()) {
      if (!isVisibleTrackedSnapshot(snapshot) || !scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId)) {
        continue;
      }
      const key = seasonScopeKey(snapshot.season.id, snapshot.connectedStorageId);
      const current = latestBySeason.get(key);
      if (!current || snapshot.workflowRun.startedAt.localeCompare(current.startedAt) > 0) {
        latestBySeason.set(key, {
          startedAt: snapshot.workflowRun.startedAt,
          posterPath: snapshot.title.posterPath,
        });
      }
    }
    const paths = new Set<string>();
    for (const { posterPath } of latestBySeason.values()) {
      if (posterPath) paths.add(posterPath);
    }
    return [...paths].sort().slice(0, CUE_POSTER_PREVIEW_LIMIT);
  }

  async listAgentMemoryWorks(accountId: string) {
    const byTitle = new Map<string, { count: number; latestUpdatedAt: string }>();
    for (const row of this.agentMemories.values()) {
      if (row.accountId !== accountId || row.scope !== "title" || !row.titleKey) continue;
      const existing = byTitle.get(row.titleKey);
      if (!existing) {
        byTitle.set(row.titleKey, { count: 1, latestUpdatedAt: row.updatedAt });
      } else {
        existing.count += 1;
        if (row.updatedAt > existing.latestUpdatedAt) existing.latestUpdatedAt = row.updatedAt;
      }
    }
    const ordered = [...byTitle.entries()].sort(([keyA, a], [keyB, b]) => {
      if (a.latestUpdatedAt !== b.latestUpdatedAt) {
        return a.latestUpdatedAt > b.latestUpdatedAt ? -1 : 1;
      }
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    });
    return Promise.all(ordered.map(async ([key, { count }]) => ({ key, count, title: await this.getMediaTitleName(key) })));
  }

  async getMediaTitleName(titleKey: string): Promise<string | null> {
    for (const snapshot of this.workflowRuns.values()) {
      if (snapshot.title.id === titleKey) return snapshot.title.title;
    }
    return null;
  }

  async summarizeAgentMemories(input: { accountId: string; since: string }): Promise<AgentMemorySummary> {
    const rows = [...this.agentMemories.values()].filter((m) => m.accountId === input.accountId);
    const titleRows = rows.filter((m) => m.scope === "title");
    const latest = rows.reduce<AgentMemory | null>((best, m) => (!best || m.updatedAt > best.updatedAt ? m : best), null);
    return {
      titleEntries: titleRows.length,
      titleWorks: new Set(titleRows.map((m) => m.titleKey)).size,
      globalEntries: rows.length - titleRows.length,
      createdSince: rows.filter((m) => m.createdAt >= input.since).length,
      latest: latest ? { scope: latest.scope, titleKey: latest.titleKey, updatedAt: latest.updatedAt } : null,
    };
  }

  async touchAgentMemories(input: Parameters<AgentMemoryStore["touchAgentMemories"]>[0]): Promise<void> {
    for (const id of input.ids) {
      const m = this.agentMemories.get(id);
      if (m && m.accountId === input.accountId) m.lastUsedAt = input.now;
    }
  }

  // ---- user requests (see user-requests.ts). No await between read and write → atomic.
  async createUserMessage(input: Parameters<UserRequestStore["createUserMessage"]>[0]): Promise<UserMessage> {
    const id = input.id?.trim() || `msg_${globalThis.crypto.randomUUID()}`;
    const existing = this.userMessages.get(id);
    if (existing) {
      if (!sameWork(existing, input)) throw new Error("User message ID is unavailable");
      return structuredClone(existing);
    }
    const busy = [...this.userMessages.values()].some((m) => sameWork(m, input) && m.status === "processing");
    const row: UserMessage = {
      id,
      accountId: input.accountId, drive: input.drive, titleKey: input.titleKey,
      body: input.body, episodeTags: [...input.episodeTags],
      status: "pending", urgent: busy, runId: null, reply: null,
      createdAt: input.now, updatedAt: input.now, processedAt: null,
    };
    this.userMessages.set(row.id, row);
    return structuredClone(row);
  }

  async getUserMessage(input: Parameters<UserRequestStore["getUserMessage"]>[0]): Promise<UserMessage | null> {
    const row = this.userMessages.get(input.id);
    return row?.accountId === input.accountId ? structuredClone(row) : null;
  }

  async listUserMessages(scope: UserMessageScope): Promise<UserMessage[]> {
    return [...this.userMessages.values()]
      .filter((m) => sameWork(m, scope) && m.status !== "withdrawn")
      .sort((a, b) => -compareUserMessagesCreated(a, b))
      .map((m) => structuredClone(m));
  }

  async editUserMessage(input: Parameters<UserRequestStore["editUserMessage"]>[0]): Promise<UserMessage | null> {
    const m = this.userMessages.get(input.id);
    if (!m || m.accountId !== input.accountId || m.status !== "pending") return null;
    Object.assign(m, { body: input.body, episodeTags: [...input.episodeTags], updatedAt: input.now });
    return structuredClone(m);
  }

  async withdrawUserMessage(input: Parameters<UserRequestStore["withdrawUserMessage"]>[0]): Promise<boolean> {
    const m = this.userMessages.get(input.id);
    if (!m || m.accountId !== input.accountId || m.status !== "pending") return false;
    Object.assign(m, { status: "withdrawn", updatedAt: input.now });
    return true;
  }

  async markUserMessagesUrgent(input: Parameters<UserRequestStore["markUserMessagesUrgent"]>[0]): Promise<number> {
    let n = 0;
    for (const m of this.userMessages.values()) {
      if (sameWork(m, input) && m.status === "pending") {
        Object.assign(m, { urgent: true, updatedAt: input.now });
        n += 1;
      }
    }
    return n;
  }

  async clearUserMessagesUrgent(input: Parameters<UserRequestStore["clearUserMessagesUrgent"]>[0]): Promise<number> {
    return this.clearUserMessagesUrgentSync(input, input.now);
  }

  /** Sync form: cancel and crash recovery run it with no await in between. */
  private clearUserMessagesUrgentSync(work: UserMessageScope, now: string): number {
    let n = 0;
    for (const m of this.userMessages.values()) {
      if (sameWork(m, work) && m.status === "pending" && m.urgent) {
        Object.assign(m, { urgent: false, updatedAt: now });
        n += 1;
      }
    }
    return n;
  }

  async claimUserMessages(input: Parameters<UserRequestStore["claimUserMessages"]>[0]): Promise<UserMessage[]> {
    const claimed: UserMessage[] = [];
    for (const m of this.userMessages.values()) {
      // Idempotent per run: a run requeued after a crash gets its own messages back.
      if (sameWork(m, input) && (m.status === "pending" || (m.status === "processing" && m.runId === input.runId))) {
        Object.assign(m, { status: "processing", runId: input.runId, updatedAt: input.now });
        claimed.push(structuredClone(m));
      }
    }
    return claimed.sort(compareUserMessagesCreated);
  }

  async finishUserMessages(input: Parameters<UserRequestStore["finishUserMessages"]>[0]): Promise<void> {
    for (const m of this.userMessages.values()) {
      if (m.status === "processing" && m.runId === input.runId) {
        Object.assign(m, { status: "done", reply: structuredClone(input.reply), processedAt: input.now, updatedAt: input.now });
      }
    }
  }

  async releaseUserMessages(input: Parameters<UserRequestStore["releaseUserMessages"]>[0]): Promise<void> {
    for (const m of this.userMessages.values()) {
      if (m.status === "processing" && m.runId === input.runId) {
        Object.assign(m, { status: "pending", urgent: input.urgent ?? true, runId: null, updatedAt: input.now });
      }
    }
  }

  async releaseOrphanedUserMessages(input: { now: string; finishedBefore: string }): Promise<number> {
    let n = 0;
    for (const m of this.userMessages.values()) {
      if (m.status !== "processing") continue;
      const run = m.runId === null ? undefined : this.workflowRuns.get(m.runId);
      if (run && isActiveWorkflowStatus(run.workflowRun.status)) continue;
      const finishedAt = run?.workflowRun.finishedAt;
      if (run && finishedAt && finishedAt >= input.finishedBefore) continue;
      Object.assign(m, { status: "pending", urgent: false, runId: null, updatedAt: input.now });
      n += 1;
    }
    return n;
  }

  async listWorksWithPendingMessages(input: { urgentOnly: boolean }): Promise<UserMessageScope[]> {
    return uniqueWorks(
      [...this.userMessages.values()].filter((m) => m.status === "pending" && (!input.urgentOnly || m.urgent)),
    );
  }

  async listWorksWithProcessingMessages(): Promise<UserMessageScope[]> {
    return uniqueWorks([...this.userMessages.values()].filter((m) => m.status === "processing"));
  }

  async listPendingReplacements(scope: UserMessageScope): Promise<PendingReplacement[]> {
    return [...this.pendingReplacements.values()]
      .filter((p) => sameWork(p, scope))
      .sort((a, b) => a.episode.localeCompare(b.episode))
      .map((p) => ({ ...p }));
  }

  async listWorksWithPendingReplacements(): Promise<UserMessageScope[]> {
    return uniqueWorks([...this.pendingReplacements.values()]);
  }

  async addPendingReplacements(input: Parameters<UserRequestStore["addPendingReplacements"]>[0]): Promise<void> {
    for (const episode of input.episodes) {
      const key = workKey(input, episode);
      if (!this.pendingReplacements.has(key)) {
        this.pendingReplacements.set(key, {
          accountId: input.accountId, drive: input.drive, titleKey: input.titleKey,
          episode, messageId: input.messageId, requestedAt: input.now,
        });
      }
    }
  }

  async removePendingReplacements(input: Parameters<UserRequestStore["removePendingReplacements"]>[0]): Promise<number> {
    let n = 0;
    for (const episode of new Set(input.episodes)) if (this.pendingReplacements.delete(workKey(input, episode))) n += 1;
    return n;
  }

  async addRejectedResources(input: Parameters<UserRequestStore["addRejectedResources"]>[0]): Promise<void> {
    for (const item of input.items) {
      this.rejectedResources.push({
        ...item, id: `rej_${globalThis.crypto.randomUUID()}`,
        accountId: input.accountId, titleKey: input.titleKey, createdAt: input.now,
      });
    }
  }

  async listRejectedResources(input: { accountId: string; titleKey: string }): Promise<RejectedResource[]> {
    return this.rejectedResources
      .filter((r) => r.accountId === input.accountId && r.titleKey === input.titleKey)
      .sort(compareUserMessagesCreated)
      .map((r) => ({ ...r }));
  }

  async upsertEpisodeSource(input: EpisodeSource): Promise<void> {
    this.episodeSources.set(workKey(input, input.episode), { ...input });
  }

  async listEpisodeSources(scope: UserMessageScope): Promise<EpisodeSource[]> {
    return [...this.episodeSources.values()]
      .filter((s) => sameWork(s, scope))
      .sort((a, b) => a.episode.localeCompare(b.episode))
      .map((s) => ({ ...s }));
  }

  async listLandingSources(input: Parameters<UserRequestStore["listLandingSources"]>[0]): Promise<LandingSource[]> {
    if (input.fileIds.length === 0) return [];
    const wanted = new Set(input.fileIds);
    const runs = [...this.workflowRuns.values()]
      .filter((run) => {
        const work = workOfRun(run);
        return work.accountId === input.accountId && work.drive === input.drive;
      })
      .sort((a, b) => a.workflowRun.startedAt.localeCompare(b.workflowRun.startedAt) || a.workflowRun.id.localeCompare(b.workflowRun.id));
    const out: LandingSource[] = [];
    for (const run of runs) {
      // The candidate is looked up in the run's own snapshots, like the SQL join.
      const candidates = run.resourceSnapshots.flatMap((s) => (Array.isArray(s.candidates) ? s.candidates : []));
      for (const attempt of run.transferAttempts) {
        const landed = Array.isArray(attempt.materializedFileIds) ? attempt.materializedFileIds : [];
        for (const fileId of landed.filter((id) => wanted.has(id))) {
          for (const c of candidates) {
            if (c.id !== attempt.candidateId) continue;
            const url = c.providerPayload?.["url"];
            out.push({ fileId, url: typeof url === "string" && url !== "" ? url : null, title: c.title });
          }
        }
      }
    }
    return out;
  }

  async listLinkHistory(input: Parameters<UserRequestStore["listLinkHistory"]>[0]): Promise<LinkHistoryRow[]> {
    const runs = [...this.workflowRuns.values()]
      .filter((run) => {
        const work = workOfRun(run);
        return (
          work.accountId === input.accountId &&
          work.drive === input.drive &&
          work.titleKey === input.titleKey &&
          run.workflowRun.startedAt >= input.since &&
          run.workflowRun.id !== input.excludeRunId
        );
      })
      .sort((a, b) => a.workflowRun.startedAt.localeCompare(b.workflowRun.startedAt) || a.workflowRun.id.localeCompare(b.workflowRun.id));
    const out: LinkHistoryRow[] = [];
    for (const run of runs) {
      for (const attempt of run.transferAttempts) {
        const fate = readTransferFate(attempt.fate);
        out.push({
          url: urlInRunSnapshots(run.resourceSnapshots, attempt.candidateId),
          startedAt: run.workflowRun.startedAt,
          materializedCount: Array.isArray(attempt.materializedFileIds) ? attempt.materializedFileIds.length : 0,
          ...(fate ? { fate } : {}),
        });
      }
    }
    return out;
  }

  // SQL stores a shared title independently of the per-season snapshots.
  private preserveTitleGenres(title: MediaTitle): MediaTitle {
    const rows = [...this.workflowRuns.values()].filter(row => row.title.id === title.id);
    const next = withTitleGenres(title, rows[0]?.title.genres);
    if (next.genres) for (const row of rows) row.title.genres = next.genres;
    return next;
  }

  async saveWorkflowRunSnapshot(input: SaveWorkflowRunSnapshotInput): Promise<void> {
    const { keepCurrentEpisodes, requireTrackedSeason: _requireTrackedSeason, expectedRunning, ...snapshot } = input;
    validateWorkflowRunSnapshot(snapshot);

    const cloned = cloneWorkflowValue(snapshot);
    cloned.accountId = cloned.accountId ?? DEFAULT_ACCOUNT_ID;
    // Mirror Postgres' upsert (connected_storage_id set on insert, PRESERVED on
    // conflict): a re-persist that omits the storage (the worker finalize path
    // doesn't re-thread it) must keep the storage the run was queued onto, not
    // null it out. This is the storage analogue of §7's account-ownership lesson.
    const existing = this.workflowRuns.get(cloned.workflowRun.id);
    if (expectedRunning && (!existing || existing.accountId !== cloned.accountId ||
        (existing.connectedStorageId ?? null) !== (cloned.connectedStorageId ?? null) ||
        !isSameRunningReservation(existing.workflowRun, expectedRunning))) {
      throw new WorkflowRunReservationLostError();
    }
    cloned.connectedStorageId =
      cloned.connectedStorageId ?? existing?.connectedStorageId ?? null;
    // Synchronous with the write below: no await, so an untrack cannot land between them.
    if (
      reservationRequiresTrackedSeason({
        ...(input.requireTrackedSeason === true ? { requireTrackedSeason: true } : {}),
        ...(keepCurrentEpisodes === true ? { keepCurrentEpisodes: true } : {}),
      }) &&
      !this.isSeasonTracked(cloned.season.id, cloned.connectedStorageId)
    ) {
      return;
    }
    const bucketKey = seasonScopeKey(cloned.season.id, cloned.connectedStorageId);
    if (keepCurrentEpisodes === true) {
      const current = this.latestSeasonRecordSync(cloned.season.id, cloned.connectedStorageId);
      if (current) {
        cloned.title = cloneWorkflowValue(current.title);
        cloned.season = cloneWorkflowValue(current.season);
      }
      const currentEpisodes = this.episodesBySeason.get(bucketKey);
      if (currentEpisodes) cloned.episodes = cloneWorkflowValue(currentEpisodes);
      this.workflowRuns.set(cloned.workflowRun.id, cloned);
      return;
    }
    cloned.title = this.preserveTitleGenres(cloned.title);
    this.workflowRuns.set(cloned.workflowRun.id, cloned);
    this.episodesBySeason.set(bucketKey, cloneWorkflowValue(cloned.episodes));
  }

  async reserveWorkflowRun(input: ReserveWorkflowRunInput): Promise<WorkflowRunReservationResult> {
    const snapshot = workflowSnapshotFromReservation(input);
    validateWorkflowRunSnapshot(snapshot);
    // Before anything is written (the stale-run expiry included) and, like the checks
    // below, with no await between it and the write.
    if (reservationRequiresTrackedSeason(input) && !this.isSeasonTracked(snapshot.season.id, snapshot.connectedStorageId)) {
      return { status: "not_tracked" };
    }
    this.expireStaleActiveWorkflowRuns(input);

    const reservingScope = {
      accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID,
      connectedStorageId: snapshot.connectedStorageId ?? null,
    };
    // The drive this run belongs to. Stored as-is (InMemory has no NOT-NULL
    // constraint, so legacy/null stays null for backfill to pin later); the
    // episode bucket key collapses null→sentinel via seasonScopeKey.
    const storageValue = snapshot.connectedStorageId ?? null;
    const blocksTitle = titleBlockFilter(input);
    if (blocksTitle) {
      const titleActive = Array.from(this.workflowRuns.values())
        .filter(
          (stored) =>
            // Title-level mutual exclusion is per (account, storage): two
            // different drives may each track the same title independently.
            scopeMatches(reservingScope, stored.accountId, stored.connectedStorageId) &&
            stored.season.mediaTitleId === snapshot.season.mediaTitleId &&
            isActiveWorkflowStatus(stored.workflowRun.status) &&
            blocksTitle(stored.workflowRun),
        )
        .sort((a, b) => b.workflowRun.startedAt.localeCompare(a.workflowRun.startedAt))[0];
      if (titleActive) {
        return {
          status: "already_active",
          snapshot: withDerivedEpisodeSummaries(cloneWorkflowValue(titleActive)),
        };
      }
    }

    // Synchronous on purpose: an await between the title check above and the set
    // below would let two concurrent reservations both pass the check.
    const activeRun = this.findActiveWorkflowRunSync({
      trackedSeasonId: snapshot.season.id,
      kind: snapshot.workflowRun.kind,
      accountId: reservingScope.accountId,
      connectedStorageId: reservingScope.connectedStorageId,
    });
    if (activeRun) {
      return {
        status: "already_active",
        snapshot: activeRun,
      };
    }

    // Scoped to THIS drive's bucket: a movie obtained on another drive must NOT
    // block reserving it here (the cross-drive already_tracked bug).
    const existingEpisodes = this.episodesBySeason.get(seasonScopeKey(snapshot.season.id, storageValue)) ?? [];
    if (input.blockIfEpisodeStatesExist === true && existingEpisodes.length > 0) {
      return {
        status: "already_has_episode_state",
        episodes: cloneWorkflowValue(existingEpisodes),
      };
    }

    const cloned = cloneWorkflowValue(snapshot);
    cloned.accountId = cloned.accountId ?? DEFAULT_ACCOUNT_ID;
    cloned.connectedStorageId = storageValue;
    const bucketKey = seasonScopeKey(cloned.season.id, storageValue);
    if (input.keepCurrentEpisodes === true) {
      // Tracking here is the latest run record of the (season, drive) plus its episode
      // bucket: this run's record carries the CURRENT title, season and episodes (not the
      // copies it was handed) and the bucket is left alone, so the season reads exactly
      // as before. The tracked check above guarantees a record exists.
      const current = this.latestSeasonRecordSync(cloned.season.id, storageValue)!;
      cloned.title = cloneWorkflowValue(current.title);
      cloned.season = cloneWorkflowValue(current.season);
      cloned.episodes = cloneWorkflowValue(this.episodesBySeason.get(bucketKey) ?? current.episodes);
      this.workflowRuns.set(cloned.workflowRun.id, cloned);
    } else {
      cloned.title = this.preserveTitleGenres(cloned.title);
      this.workflowRuns.set(cloned.workflowRun.id, cloned);
      this.episodesBySeason.set(bucketKey, cloneWorkflowValue(cloned.episodes));
      if (input.refreshSiblingSchedules) {
        for (const row of this.workflowRuns.values()) {
          if (row.accountId !== cloned.accountId || row.connectedStorageId === storageValue ||
              row.season.mediaTitleId !== cloned.season.mediaTitleId || row.season.seasonNumber !== cloned.season.seasonNumber ||
              this.latestSeasonRecordSync(row.season.id, row.connectedStorageId) !== row) continue;
          const key = seasonScopeKey(row.season.id, row.connectedStorageId);
          const updated = siblingSchedule(row.season, this.episodesBySeason.get(key) ?? [], cloned);
          row.season = updated.season;
          row.episodes = cloneWorkflowValue(updated.episodes);
          this.episodesBySeason.set(key, updated.episodes);
        }
      }
    }

    return {
      status: "reserved",
      snapshot: withDerivedEpisodeSummaries(cloneWorkflowValue(cloned)),
    };
  }

  async getWorkflowRunSnapshot(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot | null> {
    const scope = normalizeScope(scopeArg);
    const stored = this.workflowRuns.get(workflowRunId);
    if (!stored || !scopeMatches(scope, stored.accountId, stored.connectedStorageId)) {
      return null;
    }

    return withDerivedEpisodeSummaries(cloneWorkflowValue(stored));
  }

  async claimNextQueuedWorkflowRun(input: {
    kind: WorkflowKind;
    now: string;
  } & QueuedRunDriveFilter): Promise<PersistedWorkflowRunSnapshot | null> {
    const queuedRun = Array.from(this.workflowRuns.values())
      .filter(
        (snapshot) =>
          snapshot.workflowRun.kind === input.kind &&
          snapshot.workflowRun.status === "queued" &&
          passesQueuedRunDriveFilter(snapshot.connectedStorageId ?? null, input),
      )
      .sort((a, b) => a.workflowRun.startedAt.localeCompare(b.workflowRun.startedAt))[0];
    if (!queuedRun) {
      return null;
    }

    const claimed = cloneWorkflowValue({
      ...queuedRun,
      workflowRun: claimWorkflowRun(queuedRun.workflowRun, input.now),
    });
    this.workflowRuns.set(claimed.workflowRun.id, claimed);

    return withDerivedEpisodeSummaries(cloneWorkflowValue(claimed));
  }

  async requeueRunningWorkflowRuns(now: string = new Date().toISOString()): Promise<number> {
    let requeued = 0;
    for (const [id, snapshot] of this.workflowRuns) {
      if (snapshot.workflowRun.status !== "running") {
        continue;
      }
      const recovered = recoverOrphanRunningRun(snapshot.workflowRun, now);
      this.workflowRuns.set(id, {
        ...snapshot,
        workflowRun: recovered.run,
      });
      if (recovered.action === "requeue") requeued += 1;
      // A replace run that will never run again hands its work back to the patrol: its
      // messages go back to pending, and none of the work's messages stays urgent (a run
      // that crashed the worker over and over must not be retried on every idle tick).
      else if (recovered.run.kind === "replace_request") {
        await this.releaseUserMessages({ runId: id, now, urgent: false });
        this.clearUserMessagesUrgentSync(workOfRun(snapshot), now);
      }
    }
    return requeued;
  }

  async pruneFinishedWorkflowRuns(olderThan: string): Promise<number> {
    let pruned = 0;
    for (const [id, snapshot] of this.workflowRuns) {
      if (!isPrunableFinishedRun(snapshot.workflowRun, olderThan)) continue;
      this.workflowRuns.delete(id);
      this.agentSteps.delete(id);
      pruned += 1;
    }
    return pruned;
  }

  async findActiveWorkflowRun(input: {
    trackedSeasonId: string;
    kind: WorkflowKind;
    accountId?: string;
    connectedStorageId?: string | null;
  }): Promise<PersistedWorkflowRunSnapshot | null> {
    return this.findActiveWorkflowRunSync(input);
  }

  private findActiveWorkflowRunSync(input: {
    trackedSeasonId: string;
    kind: WorkflowKind;
    accountId?: string;
    connectedStorageId?: string | null;
  }): PersistedWorkflowRunSnapshot | null {
    const scope = normalizeScope(
      input.accountId === undefined
        ? undefined
        : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null },
    );
    const activeRuns = Array.from(this.workflowRuns.values())
      .filter(
        (snapshot) =>
          scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId) &&
          snapshot.workflowRun.trackedSeasonId === input.trackedSeasonId &&
          snapshot.workflowRun.kind === input.kind &&
          isActiveWorkflowStatus(snapshot.workflowRun.status),
      )
      .sort((a, b) => b.workflowRun.startedAt.localeCompare(a.workflowRun.startedAt));
    const latest = activeRuns[0];
    return latest ? withDerivedEpisodeSummaries(cloneWorkflowValue(latest)) : null;
  }

  /** Whether the (season, drive) is tracked. InMemory derives tracking from the run
   *  records themselves, which untrackTitle deletes. */
  private isSeasonTracked(seasonId: string, connectedStorageId: string | null | undefined): boolean {
    const key = seasonScopeKey(seasonId, connectedStorageId);
    return Array.from(this.workflowRuns.values()).some(
      (stored) => seasonScopeKey(stored.season.id, stored.connectedStorageId) === key,
    );
  }

  /** The run record the (season, drive)'s tracking is read from — the latest one, as in
   *  listTrackedSeasonStates — or undefined when it is not tracked. */
  private latestSeasonRecordSync(
    seasonId: string,
    connectedStorageId: string | null | undefined,
  ): PersistWorkflowRunSnapshotInput | undefined {
    const key = seasonScopeKey(seasonId, connectedStorageId);
    return Array.from(this.workflowRuns.values())
      .filter((stored) => seasonScopeKey(stored.season.id, stored.connectedStorageId) === key)
      .sort((a, b) => b.workflowRun.startedAt.localeCompare(a.workflowRun.startedAt))[0];
  }

  async listActiveWorkflowRuns(
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot[]> {
    const scope = normalizeScope(scopeArg);
    return Array.from(this.workflowRuns.values())
      .filter(
        (snapshot) =>
          scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId) &&
          isActiveWorkflowStatus(snapshot.workflowRun.status),
      )
      .sort((a, b) => b.workflowRun.startedAt.localeCompare(a.workflowRun.startedAt))
      .map((snapshot) => withDerivedEpisodeSummaries(cloneWorkflowValue(snapshot)));
  }

  async listWorkflowRunActivity({ accountId, finishedSince, limit }: WorkflowRunActivityQuery): Promise<WorkflowRunActivity[]> {
    return Array.from(this.workflowRuns.values()).filter(({ accountId: owner, workflowRun: run }) =>
      owner === accountId && isUserVisibleWorkflowKind(run.kind) && !isStagingJanitorId(run.id) && !isStagingJanitorId(run.trackedSeasonId) &&
      (isActiveWorkflowStatus(run.status) || (run.status !== "reserved" && run.finishedAt !== null && run.finishedAt >= finishedSince)),
    ).sort(({ workflowRun: a }, { workflowRun: b }) =>
      Number(isActiveWorkflowStatus(b.status)) - Number(isActiveWorkflowStatus(a.status)) ||
      (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt) || a.id.localeCompare(b.id),
    ).slice(0, limit).map(({ workflowRun, title, season, connectedStorageId }) => cloneWorkflowValue({
      workflowRun, title, seasonNumber: season.seasonNumber, connectedStorageId: connectedStorageId ?? null,
    }));
  }

  async findActiveStagingRecovery(input: {
    accountId: string;
    connectedStorageId: string | null;
    stagingDirectoryId: string;
  }): Promise<PersistedWorkflowRunSnapshot | null> {
    const runs = await this.listActiveWorkflowRuns({
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId,
    });
    return findStagingRecoveryIn(runs, input.stagingDirectoryId);
  }

  async updateWorkflowRunProgress(workflowRunId: string, progress: WorkflowRunProgress): Promise<void> {
    const stored = this.workflowRuns.get(workflowRunId);
    if (!stored) {
      return;
    }
    const previousPercent = stored.workflowRun.progress?.percent ?? 0;
    this.workflowRuns.set(workflowRunId, {
      ...stored,
      workflowRun: {
        ...stored.workflowRun,
        progress: { ...progress, percent: Math.max(previousPercent, progress.percent) },
      },
    });
  }

  async appendAgentStep(workflowRunId: string, step: AgentStep): Promise<void> {
    const list = this.agentSteps.get(workflowRunId) ?? [];
    list.push(cloneWorkflowValue(step));
    this.agentSteps.set(workflowRunId, list);
  }

  async listAgentSteps(workflowRunId: string, scopeArg: ScopeArg = undefined): Promise<AgentStep[]> {
    if (scopeArg !== undefined) {
      const snapshot = await this.getWorkflowRunSnapshot(workflowRunId, scopeArg);
      if (!snapshot) {
        return [];
      }
    }
    return cloneWorkflowValue(this.agentSteps.get(workflowRunId) ?? []).sort((a, b) => a.ordinal - b.ordinal);
  }

  async clearAgentSteps(workflowRunId: string): Promise<void> {
    this.agentSteps.delete(workflowRunId);
  }

  async cancelQueuedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "cancelled" | "not_cancellable" }> {
    const scope = normalizeScope(scopeArg);
    const stored = this.workflowRuns.get(workflowRunId);
    if (
      !stored ||
      !scopeMatches(scope, stored.accountId, stored.connectedStorageId) ||
      stored.workflowRun.status !== "queued"
    ) {
      return { status: "not_cancellable" };
    }
    const seasonId = stored.season.id;
    const storageValue = stored.connectedStorageId ?? UNSCOPED_STORAGE;
    this.workflowRuns.delete(workflowRunId);
    this.agentSteps.delete(workflowRunId);
    // Only an init run owns its season's tracking. Anything else (a replace_request
    // on a library that already has files) is just removed — plus, for a replace
    // run, any messages it held go back to pending.
    if (stored.workflowRun.repair || !tearsDownTrackingOnCancel(stored.workflowRun.kind)) {
      if (stored.workflowRun.kind === "replace_request") {
        // The user cancelled: nothing of this work stays urgent, or the idle scan would
        // queue it again within seconds. It waits for the patrol (or 现在处理).
        const now = new Date().toISOString();
        await this.releaseUserMessages({ runId: workflowRunId, now, urgent: false });
        this.clearUserMessagesUrgentSync(workOfRun(stored), now);
      }
      return { status: "cancelled" };
    }
    // Only drop THIS drive's episode bucket, and only if no run on the same
    // (season, drive) still references it — never touch another drive's episodes.
    const seasonStillReferenced = Array.from(this.workflowRuns.values()).some(
      (snapshot) =>
        snapshot.season.id === seasonId &&
        (snapshot.connectedStorageId ?? UNSCOPED_STORAGE) === storageValue,
    );
    if (!seasonStillReferenced) {
      this.episodesBySeason.delete(seasonScopeKey(seasonId, storageValue));
    }
    return { status: "cancelled" };
  }

  async untrackTitle(
    tmdbId: number,
    scope: WorkflowScope,
    mediaKind: "movie" | "tv",
    seasonNumber?: number,
  ): Promise<{ status: "untracked" | "not_found" | "in_flight"; removedSeasons: number }> {
    // Enumerate this drive's target seasons for the title (latest-by-season dedup).
    // Match mediaKind too: TMDB movie/tv id namespaces collide (movie 278 ≠ tv 278),
    // so filtering by numeric tmdbId alone would untrack the wrong title. "tv"
    // covers both tv and anime (same tv namespace).
    const wantMovie = mediaKind === "movie";
    const states = (await this.listTrackedSeasonStates(scope)).filter(
      (state) =>
        state.title.tmdbId === tmdbId &&
        (state.title.type === "movie") === wantMovie &&
        (seasonNumber === undefined || state.season.seasonNumber === seasonNumber),
    );
    if (states.length === 0) {
      return { status: "not_found", removedSeasons: 0 };
    }
    const targetSeasonIds = new Set(states.map((state) => state.season.id));
    const storageValue = scope.connectedStorageId ?? UNSCOPED_STORAGE;
    const work = { accountId: scope.accountId ?? DEFAULT_ACCOUNT_ID, drive: userMessageDrive(scope.connectedStorageId), titleKey: states[0]!.title.id };

    // In-flight guard: a running run on any target season → refuse, delete nothing.
    // A staging_recovery is hidden and cannot be cancelled from the activity page,
    // so it must not block the untrack. Its later writes no-op if the season is gone.
    const hasRunning = Array.from(this.workflowRuns.values()).some(
      (snapshot) =>
        targetSeasonIds.has(snapshot.season.id) &&
        scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId) &&
        snapshot.workflowRun.status === "running" &&
        snapshot.workflowRun.kind !== "staging_recovery",
    );
    // …and a queued or running replace_request of the work, whichever season it is recorded
    // on: it covers every season tracked when it starts and writes a record for each when it
    // ends (`${runId}_s<n>` beside the lock season's), so a season untracked in between would
    // be tracked again. Refuse until it has ended (or is cancelled). It stays running until its
    // last write (its terminal record comes after the season records and the request
    // bookkeeping), so once it has ended nothing of it is left to write.
    const replaceActive = Array.from(this.workflowRuns.values()).some(
      (snapshot) =>
        snapshot.workflowRun.kind === "replace_request" &&
        isActiveWorkflowStatus(snapshot.workflowRun.status) &&
        sameWork(workOfRun(snapshot), work),
    );
    if (hasRunning || replaceActive) {
      return { status: "in_flight", removedSeasons: 0 };
    }

    // Delete this drive's runs for these seasons + their episode buckets. InMemory
    // has no separate title table (title is embedded in the snapshot), so there is
    // no global title row to clean up.
    for (const [runId, snapshot] of Array.from(this.workflowRuns.entries())) {
      if (
        targetSeasonIds.has(snapshot.season.id) &&
        scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId)
      ) {
        this.workflowRuns.delete(runId);
        this.agentSteps.delete(runId);
      }
    }
    for (const seasonId of targetSeasonIds) {
      this.episodesBySeason.delete(seasonScopeKey(seasonId, storageValue));
    }

    // Clean up this work's pending user-request state too, so it doesn't come
    // back to haunt a fresh (re-)track: a stale pending message just keeps
    // producing not_tracked queue attempts, and a stale pending_replacement
    // would revive an old replace request the moment the title is re-tracked.
    // episode_sources and rejected_resources stay — they're useful history if
    // the user re-tracks. Processing messages are untouched (a running run
    // already refused above; nothing here is mid-flight). Untracking the last
    // season still tracked on this drive, one season at a time, is the whole work.
    const workGone =
      seasonNumber === undefined ||
      !Array.from(this.workflowRuns.values()).some((snapshot) => sameWork(workOfRun(snapshot), work));
    if (workGone) {
      const now = new Date().toISOString();
      for (const m of this.userMessages.values()) {
        if (sameWork(m, work) && m.status === "pending") Object.assign(m, { status: "withdrawn", updatedAt: now });
      }
      for (const [key, p] of this.pendingReplacements) {
        if (sameWork(p, work)) this.pendingReplacements.delete(key);
      }
    } else {
      const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}E`;
      for (const [key, p] of this.pendingReplacements) {
        if (sameWork(p, work) && p.episode.startsWith(seasonPrefix)) this.pendingReplacements.delete(key);
      }
    }

    return { status: "untracked", removedSeasons: targetSeasonIds.size };
  }

  async retryFailedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "retried" | "not_retriable" }> {
    const scope = normalizeScope(scopeArg);
    const stored = this.workflowRuns.get(workflowRunId);
    // A kind with no queue claimer can never leave `queued` — retrying it would
    // strand the run and re-block the season (see isQueueClaimableKind).
    // A hidden kind is claimable by the worker but must not be reachable here.
    if (
      !stored ||
      !scopeMatches(scope, stored.accountId, stored.connectedStorageId) ||
      stored.workflowRun.status !== "failed" ||
      !isQueueClaimableKind(stored.workflowRun.kind) ||
      !isUserVisibleWorkflowKind(stored.workflowRun.kind)
    ) {
      return { status: "not_retriable" };
    }
    this.workflowRuns.set(workflowRunId, {
      ...stored,
      workflowRun: retriedWorkflowRun(stored.workflowRun, new Date().toISOString()),
    });
    return { status: "retried" };
  }

  private currentSeasonDrives(trackedSeasonId: string, scope: WorkflowScope) {
    // Compare only the current snapshot of each drive. A superseded run may
    // have had a higher count before a metadata correction.
    const current = new Map<string, PersistWorkflowRunSnapshotInput>();
    for (const snapshot of this.workflowRuns.values()) {
      if (snapshot.season.id !== trackedSeasonId || !isVisibleTrackedSnapshot(snapshot) ||
          !scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId)) continue;
      const drive = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;
      const previous = current.get(drive);
      if (!previous || snapshot.workflowRun.startedAt >= previous.workflowRun.startedAt) current.set(drive, snapshot);
    }
    return [...current.values()].sort((a, b) => {
      const left = a.connectedStorageId ?? UNSCOPED_STORAGE;
      const right = b.connectedStorageId ?? UNSCOPED_STORAGE;
      const progress = b.season.latestAiredEpisode - a.season.latestAiredEpisode;
      if (progress !== 0 || left === right) return progress;
      return left < right ? -1 : 1;
    });
  }

  async confirmCompletedSeasonEnd({ season, accountId, connectedStorageId }: TrackedSeasonState): Promise<void> {
    const current = this.latestSeasonRecordSync(season.id, connectedStorageId);
    if (season.status !== "completed" || !current || (current.accountId ?? DEFAULT_ACCOUNT_ID) !== accountId ||
        JSON.stringify(current.season) !== JSON.stringify(season)) return;
    current.season = { ...current.season, broadcastStatus: "ended" };
  }

  async getTrackedSeasonState(
    trackedSeasonId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<TrackedSeasonState | null> {
    const scope = normalizeScope(scopeArg);
    const drives = this.currentSeasonDrives(trackedSeasonId, scope);
    const latestSnapshot = drives[0];
    if (!latestSnapshot) {
      return null;
    }

    const maxTotalEpisodes = Math.max(...drives.map(d => d.season.totalEpisodes));
    return cloneWorkflowValue({
      ...(maxTotalEpisodes > latestSnapshot.season.totalEpisodes ? { maxTotalEpisodes } : {}),
      accountId: latestSnapshot.accountId ?? DEFAULT_ACCOUNT_ID,
      connectedStorageId: latestSnapshot.connectedStorageId ?? null,
      title: latestSnapshot.title,
      season: latestSnapshot.season,
      episodes:
        this.episodesBySeason.get(seasonScopeKey(trackedSeasonId, latestSnapshot.connectedStorageId)) ??
        latestSnapshot.episodes,
    });
  }

  private latestTrackedSnapshots(scope?: WorkflowScope) {
    const latestBySeason = new Map<string, PersistWorkflowRunSnapshotInput>();
    for (const snapshot of this.workflowRuns.values()) {
      if (!isVisibleTrackedSnapshot(snapshot) ||
          (scope && !scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId))) continue;
      // Key by (season, drive): season.id is drive-independent, so the same season on
      // two drives is two distinct tracked entities — collapsing by season id alone
      // would drop a drive (mirrors the tracked_seasons (id, connected_storage_id) PK).
      const key = seasonScopeKey(snapshot.season.id, snapshot.connectedStorageId);
      const previous = latestBySeason.get(key);
      if (!previous || snapshot.workflowRun.startedAt.localeCompare(previous.workflowRun.startedAt) > 0) {
        latestBySeason.set(key, snapshot);
      }
    }

    return Array.from(latestBySeason.values());
  }

  async getTrackedArtwork(type: MediaType, tmdbId: number) {
    const [best] = this.latestTrackedSnapshots()
      .map(snapshot => snapshot.title)
      .filter(title => title.type === type && title.tmdbId === tmdbId)
      .sort((a, b) => Number(!!b.posterPath) - Number(!!a.posterPath) ||
        Number(!!b.backdropPath) - Number(!!a.backdropPath) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return best ? { posterPath: best.posterPath || null, backdropPath: best.backdropPath || null } : null;
  }

  async listPlaybackSeasons(scope: PlaybackSeasonScope): Promise<PlaybackSeason[]> {
    return this.latestTrackedSnapshots(normalizeScope(scope.accountId))
      .filter(({ title, season }) => title.tmdbId === scope.tmdbId && title.type === scope.mediaType &&
        (scope.seasonNumber == null || season.seasonNumber === scope.seasonNumber))
      .map(({ season, connectedStorageId, episodes }) => cloneWorkflowValue({
        connectedStorageId: connectedStorageId ?? null, season,
        episodes: this.episodesBySeason.get(seasonScopeKey(season.id, connectedStorageId)) ?? episodes,
      }));
  }

  async listTrackedSeasonStates(
    scopeArg: ScopeArg = undefined,
  ): Promise<TrackedSeasonState[]> {
    return this.trackedSeasonStates(normalizeScope(scopeArg));
  }

  async listAllTrackedSeasonStates(): Promise<TrackedSeasonState[]> {
    return this.trackedSeasonStates();
  }

  private trackedSeasonStates(scope?: WorkflowScope): TrackedSeasonState[] {
    return this.latestTrackedSnapshots(scope)
      .map((snapshot) =>
        cloneWorkflowValue({
          accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID,
          connectedStorageId: snapshot.connectedStorageId ?? null,
          title: snapshot.title,
          season: snapshot.season,
          episodes:
            this.episodesBySeason.get(seasonScopeKey(snapshot.season.id, snapshot.connectedStorageId)) ??
            snapshot.episodes,
        }),
      )
      .sort(compareTrackedSeasonStates);
  }

  async listEpisodeStates(
    trackedSeasonId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<EpisodeState[]> {
    // Episodes are per (season, drive). A concrete-drive scope reads that drive's
    // bucket; an account-only scope (null storage) merges across the account's
    // drives that have this season (the legacy "match all drives" semantics).
    const scope = normalizeScope(scopeArg);
    if (scope.connectedStorageId != null) {
      return cloneWorkflowValue(
        this.episodesBySeason.get(seasonScopeKey(trackedSeasonId, scope.connectedStorageId)) ?? [],
      );
    }
    const storages = new Set<string | null | undefined>();
    for (const snapshot of this.workflowRuns.values()) {
      if (
        snapshot.season.id === trackedSeasonId &&
        scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId)
      ) {
        storages.add(snapshot.connectedStorageId);
      }
    }
    const out: EpisodeState[] = [];
    for (const storage of storages) {
      out.push(...(this.episodesBySeason.get(seasonScopeKey(trackedSeasonId, storage)) ?? []));
    }
    return cloneWorkflowValue(out);
  }

  async hasSeasonCompletionNotification(trackedSeasonId: string, accountId: string): Promise<boolean> {
    return [...this.workflowRuns.values()].some(
      (snapshot) =>
        snapshot.workflowRun.trackedSeasonId === trackedSeasonId &&
        (snapshot.accountId ?? DEFAULT_ACCOUNT_ID) === accountId &&
        snapshot.notifications.some((notification) => notification.kind === "tracking_completed"),
    );
  }

  async listNotifications(input?: {
    trackedSeasonId?: string;
    limit?: number;
    accountId?: string;
    connectedStorageId?: string | null;
    since?: string;
  }): Promise<NotificationEvent[]> {
    const scope = normalizeScope(
      input?.accountId === undefined
        ? undefined
        : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null },
    );
    const since = input?.since;
    const all = [...this.workflowRuns.values()]
      .filter(snapshot => input?.trackedSeasonId === undefined || snapshot.workflowRun.trackedSeasonId === input.trackedSeasonId)
      .filter((snapshot) => scopeMatches(scope, snapshot.accountId, snapshot.connectedStorageId))
      .flatMap((snapshot) =>
        snapshot.notifications.map((notification) => ({
          ...notification,
          ...(notification.connectedStorageId === undefined &&
          snapshot.connectedStorageId !== null &&
          snapshot.connectedStorageId !== undefined
            ? { connectedStorageId: snapshot.connectedStorageId }
            : {}),
        })),
      )
      .filter((notification) => isUserVisibleNotificationKind(notification.kind))
      .filter((notification) => since === undefined || notification.createdAt >= since);
    all.sort((left, right) => right.createdAt.localeCompare(left.createdAt) ||
      (left.id === right.id ? 0 : left.id < right.id ? 1 : -1));
    return all.slice(0, input?.limit ?? 100);
  }

  async listRecentNotificationsWithAccount(input?: {
    limit?: number;
    since?: string;
  }): Promise<Array<{ accountId: string; connectedStorageId: string | null; notification: NotificationEvent }>> {
    const since = input?.since;
    const all = [...this.workflowRuns.values()]
      .flatMap((snapshot) =>
        snapshot.notifications.map((notification) => ({
          accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID,
          connectedStorageId: snapshot.connectedStorageId ?? null,
          notification: { ...notification },
        })),
      )
      .filter((entry) => isUserVisibleNotificationKind(entry.notification.kind))
      .filter((entry) => since === undefined || entry.notification.createdAt >= since);
    all.sort((left, right) => right.notification.createdAt.localeCompare(left.notification.createdAt));
    return all.slice(0, input?.limit ?? 100);
  }

  private expireStaleActiveWorkflowRuns(input: ReserveWorkflowRunInput): void {
    if (!input.staleActiveRunStartedBefore) {
      return;
    }
    const reservationSnapshot = workflowSnapshotFromReservation(input);
    const reservingStorage = reservationSnapshot.connectedStorageId ?? UNSCOPED_STORAGE;
    const staleRuns = Array.from(this.workflowRuns.values()).filter(
      (stored) =>
        stored.workflowRun.trackedSeasonId === reservationSnapshot.season.id &&
        // Only expire stale runs on the SAME drive being reserved — never another drive's.
        (stored.connectedStorageId ?? UNSCOPED_STORAGE) === reservingStorage &&
        stored.workflowRun.kind === reservationSnapshot.workflowRun.kind &&
        isActiveWorkflowStatus(stored.workflowRun.status) &&
        isStaleActiveWorkflowRun(stored.workflowRun, input.staleActiveRunStartedBefore!),
    );

    for (const staleRun of staleRuns) {
      const expired = cloneWorkflowValue({
        ...staleRun,
        workflowRun: expireWorkflowRun(
          staleRun.workflowRun,
          input.staleFinishedAt ?? reservationSnapshot.workflowRun.startedAt,
        ),
        episodes: [],
      });
      this.workflowRuns.set(expired.workflowRun.id, expired);
      if (!expired.workflowRun.repair) this.episodesBySeason.set(seasonScopeKey(expired.season.id, expired.connectedStorageId), []);
    }
  }
}

export function validateWorkflowRunSnapshot(input: PersistWorkflowRunSnapshotInput): void {
  if (input.season.mediaTitleId !== input.title.id) {
    throw new Error("Tracked season does not belong to media title");
  }
  if (input.workflowRun.trackedSeasonId !== input.season.id) {
    throw new Error("Workflow run does not belong to tracked season");
  }

  for (const episode of input.episodes) {
    if (episode.trackedSeasonId !== input.season.id) {
      throw new Error(`Episode ${episode.episodeCode} does not belong to tracked season`);
    }
  }

  for (const transferAttempt of input.transferAttempts) {
    if (transferAttempt.workflowRunId !== input.workflowRun.id) {
      throw new Error(`Transfer attempt ${transferAttempt.id} does not belong to workflow run`);
    }
  }

  for (const notification of input.notifications) {
    if (notification.workflowRunId !== input.workflowRun.id) {
      throw new Error(`Notification ${notification.id} does not belong to workflow run`);
    }
  }

  const candidateIdsBySnapshot = new Map<string, Set<string>>();
  const allCandidateIds = new Set<string>();
  for (const snapshot of input.resourceSnapshots) {
    const snapshotCandidateIds = new Set<string>();
    for (const candidate of snapshot.candidates) {
      if (candidate.snapshotId !== snapshot.id) {
        throw new Error(`Resource candidate ${candidate.id} does not belong to snapshot ${snapshot.id}`);
      }
      snapshotCandidateIds.add(candidate.id);
      allCandidateIds.add(candidate.id);
    }
    candidateIdsBySnapshot.set(snapshot.id, snapshotCandidateIds);
  }

  for (const decision of input.decisions) {
    const candidateIds = candidateIdsBySnapshot.get(decision.snapshotId);
    if (!candidateIds) {
      throw new Error(`Agent decision referenced unknown resource snapshot ${decision.snapshotId}`);
    }

    const decisionCandidateIds = [
      ...decision.selectedCandidateIds,
      ...decision.rejectedCandidateIds,
      ...Object.keys(decision.episodeMapping),
      ...Object.keys(decision.providerAheadEpisodeMapping),
    ];
    if (decisionCandidateIds.some((candidateId) => !candidateIds.has(candidateId))) {
      throw new Error("Agent decision referenced candidates outside persisted resource snapshots");
    }
  }

  for (const transferAttempt of input.transferAttempts) {
    if (!allCandidateIds.has(transferAttempt.candidateId)) {
      throw new Error(`Transfer attempt ${transferAttempt.id} referenced an unknown candidate`);
    }
  }
}

export function withDerivedEpisodeSummaries(input: PersistWorkflowRunSnapshotInput): PersistedWorkflowRunSnapshot {
  return {
    ...input,
    accountId: input.accountId ?? DEFAULT_ACCOUNT_ID,
    connectedStorageId: input.connectedStorageId ?? null,
    obtainedEpisodes: input.episodes
      .filter((episode) => episode.obtained)
      .map((episode) => episode.episodeCode),
    providerAheadEpisodes: input.episodes
      .filter((episode) => episode.obtained && episode.metadataStatus === "provider_ahead")
      .map((episode) => episode.episodeCode),
  };
}

/** Instance-wide key for the UNIQUE(provider, provider_uid) ownership index. */
export function connectedStorageKey(provider: string, providerUid: string): string {
  return `${provider}:${providerUid}`;
}

export function cloneWorkflowValue<T>(value: T): T {
  return structuredClone(value);
}

export function isActiveWorkflowStatus(status: WorkflowStatus): boolean {
  return status === "queued" || status === "running";
}

/** Hides rows the previous janitor wrote. */
function isVisibleTrackedSnapshot(snapshot: PersistWorkflowRunSnapshotInput): boolean {
  return !isStagingJanitorId(snapshot.workflowRun.id) && !isStagingJanitorId(snapshot.season.id);
}

/** The leftover dir id carried on a queued staging_recovery, or null. */
export function stagingRecoveryDirectoryId(run: Pick<WorkflowRun, "auditEvents">): string | null {
  for (let index = run.auditEvents.length - 1; index >= 0; index -= 1) {
    const event = run.auditEvents[index];
    if (event?.type !== "staging_recovery_queued") continue;
    const id = event.data?.["stagingDirectoryId"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

export function findStagingRecoveryIn(
  runs: readonly PersistedWorkflowRunSnapshot[],
  stagingDirectoryId: string,
): PersistedWorkflowRunSnapshot | null {
  return (
    runs.find(
      (run) =>
        run.workflowRun.kind === "staging_recovery" &&
        stagingRecoveryDirectoryId(run.workflowRun) === stagingDirectoryId,
    ) ?? null
  );
}

export function workflowSnapshotFromReservation(input: ReserveWorkflowRunInput): PersistWorkflowRunSnapshotInput {
  const {
    refreshSiblingSchedules: _refreshSiblingSchedules,
    blockIfEpisodeStatesExist: _blockIfEpisodeStatesExist,
    requireTrackedSeason: _requireTrackedSeason,
    keepCurrentEpisodes: _keepCurrentEpisodes,
    staleActiveRunStartedBefore: _staleActiveRunStartedBefore,
    staleFinishedAt: _staleFinishedAt,
    ...snapshot
  } = input;
  return snapshot;
}

export function expireWorkflowRun(workflowRun: WorkflowRun, finishedAt: string): WorkflowRun {
  return {
    ...workflowRun,
    status: "failed",
    finishedAt,
    auditEvents: [
      ...workflowRun.auditEvents,
      {
        type: "workflow_expired",
        message: `Expired stale active workflow run ${workflowRun.id}`,
      },
    ],
  };
}

/** True when an active run is safe to expire as abandoned.
 *  Uses progress.updatedAt as liveness when present so a slow-but-alive transfer
 *  (startedAt old, progress still refreshing) is not killed mid-flight. A run with
 *  no progress falls back to startedAt-only, matching the historical crash path. */
export function isStaleActiveWorkflowRun(
  workflowRun: WorkflowRun,
  staleActiveRunStartedBefore: string,
): boolean {
  if (workflowRun.startedAt >= staleActiveRunStartedBefore) {
    return false;
  }
  const liveAt = workflowRun.progress?.updatedAt;
  if (liveAt !== undefined && liveAt >= staleActiveRunStartedBefore) {
    return false;
  }
  return true;
}

export function claimWorkflowRun(workflowRun: WorkflowRun, claimedAt: string): WorkflowRun {
  return {
    ...workflowRun,
    status: "running",
    finishedAt: null,
    auditEvents: [
      ...workflowRun.auditEvents,
      {
        type: "workflow_claimed",
        message: `Claimed queued workflow run ${workflowRun.id}`,
        data: { claimedAt },
      },
    ],
  };
}

/** Max automatic retries for a transient failure before terminal `failed`. */
export const AUTO_REQUEUE_MAX = 3;
/** Backoff before each auto-retry (index = the count BEFORE this attempt):
 *  1min, 5min, 15min. Rides out a multi-minute home-network blip without
 *  hammering the queue. */
export const AUTO_REQUEUE_BACKOFF_MS = [60_000, 300_000, 900_000];
/** Max crash-recovery requeues (running→queued on worker start) before the run
 *  is terminal-failed. A poison run that crashes the worker every claim would
 *  otherwise loop forever across restarts. */
export const ORPHAN_REQUEUE_MAX = 5;
/** Which kinds a worker actually claims out of `queued`. Crash recovery may only
 *  park a run in `queued` if some worker will claim it back — otherwise the run
 *  becomes an invisible tombstone that also BLOCKS the season (queued counts as
 *  active in `isActiveWorkflowStatus`, so `reserveWorkflowRun` returns
 *  already_active forever).
 *
 *  `type3_monitor` is deliberately absent: patrol runs are created directly as
 *  `running` by `reserveWorkflowRun` (worker.ts) and no `claimNextQueuedWorkflowRun`
 *  call site asks for that kind. Keep this table in sync with the claim call sites
 *  in `worker.ts` — the `Record<WorkflowKind, boolean>` annotation is what enforces
 *  this: adding a WorkflowKind without a decision here is a tsc error (TS2741),
 *  not merely a failing test. */
const KIND_HAS_QUEUE_CLAIMER: Record<WorkflowKind, boolean> = {
  type1_package_init: true,
  type2_init: true,
  movie_init: true,
  type3_monitor: false,
  replace_request: true,
  staging_recovery: true,
};

/** Whether cancelling a queued run of this kind tears down its season's tracking.
 *  Only an init run owns the season (cancelling it = "never mind, don't track");
 *  a replace_request runs on a library that already has files and must never take
 *  the tracking down with it. `=== true` for the same reason as isQueueClaimableKind. */
const KIND_OWNS_TRACKING: Record<WorkflowKind, boolean> = {
  type1_package_init: true,
  type2_init: true,
  movie_init: true,
  type3_monitor: false,
  replace_request: false,
  staging_recovery: false,
};

export function tearsDownTrackingOnCancel(kind: WorkflowKind): boolean {
  return KIND_OWNS_TRACKING[kind] === true;
}

/** True when a `queued` run of this kind will actually be picked up by a worker.
 *
 *  KNOWN LIMITATION (deliberate, documented rather than hidden): this invariant is
 *  enforced per write-site, not centrally. Callers that can move a run into
 *  `queued` must consult this predicate themselves — currently
 *  `recoverOrphanRunningRun` (crash recovery) and `retryFailedWorkflowRun` (all
 *  three repository implementations). `retryFailedWorkflowRun` also refuses a
 *  kind `isUserVisibleWorkflowKind` rejects: `staging_recovery` is claimable, but
 *  a user retry must not requeue a hidden run. Nothing structurally prevents a future
 *  write-site from forgetting. Candidates for a central fix, best first:
 *    1. The shared pure transitions themselves (`retriedWorkflowRun`,
 *       `recoverOrphanRunningRun`) — already one place each rather than three,
 *       needing no per-backend persistence change; would have to throw, since
 *       their signatures cannot express a refusal.
 *    2. Each backend's `upsertWorkflowRun` — catches every path, but is three
 *       edits and touches every persistence test fixture.
 *  `validateWorkflowRunSnapshot` is NOT viable: it runs on only 2 of the 7 upsert
 *  paths per backend (save + reserve), so it would miss expire/claim/recover/
 *  progress/retry entirely.
 *  Left as follow-up. Note the invariant currently holds with no gaps — of the
 *  five non-validated paths, expire writes `failed`, claim writes `running`,
 *  progress does not touch status, and recover/retry are both guarded.
 *  The `=== true` is load-bearing, not superstition: runs are persisted as JSON and
 *  read back with an unchecked `as WorkflowRun` cast, so a row written by another
 *  version can carry an unknown `kind`. Such a kind reads back `undefined` and is
 *  treated as NOT claimable — i.e. terminal-fail rather than park-forever-and-block
 *  the season, which is the safer of the two failure directions. */
export function isQueueClaimableKind(kind: WorkflowKind): boolean {
  return KIND_HAS_QUEUE_CLAIMER[kind] === true;
}
/** Default retention for finished workflow history (activity / agent_steps). */
export const FINISHED_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Transient failure → back to `queued` with backoff. The worker's claim query
 *  (see claimableQueuedRuns) skips it until `nextAttemptAt`. Caller guarantees
 *  the prior count is below AUTO_REQUEUE_MAX. */
export function requeueWorkflowRunForRetry(
  workflowRun: WorkflowRun,
  errorMessage: string,
  now: string,
): WorkflowRun {
  const priorCount = workflowRun.autoRequeueCount ?? 0;
  const nextCount = priorCount + 1;
  const backoffMs = AUTO_REQUEUE_BACKOFF_MS[priorCount] ?? AUTO_REQUEUE_BACKOFF_MS.at(-1)!;
  return {
    ...workflowRun,
    status: "queued",
    finishedAt: null,
    autoRequeueCount: nextCount,
    nextAttemptAt: new Date(Date.parse(now) + backoffMs).toISOString(),
    auditEvents: [
      ...workflowRun.auditEvents,
      {
        type: "workflow_auto_requeued",
        message: `Transient failure, auto-retry ${nextCount}/${AUTO_REQUEUE_MAX}: ${errorMessage}`,
        data: { attempt: nextCount, backoffMs },
      },
    ],
  };
}

/** Terminal failure (transient retries exhausted, or a non-transient error). */
export function failWorkflowRun(
  workflowRun: WorkflowRun,
  errorMessage: string,
  finishedAt: string,
): WorkflowRun {
  return {
    ...workflowRun,
    status: "failed",
    finishedAt,
    auditEvents: [
      ...workflowRun.auditEvents,
      { type: "workflow_failed", message: errorMessage },
    ],
  };
}

/**
 * Crash-recovery decision for one orphaned `running` run. Checked in this order:
 * - Kind with no queue claimer → terminal fail. Takes precedence over the cap:
 *   never park such a run in `queued`, where nothing would ever claim it back and
 *   its `queued`-counts-as-active status would block the season indefinitely.
 * - Under the cap → requeue with orphanRequeueCount++.
 * - At/over the cap → terminal fail so the worker stops crash-looping on it.
 */
export function recoverOrphanRunningRun(
  workflowRun: WorkflowRun,
  now: string,
): { action: "requeue" | "fail"; run: WorkflowRun } {
  const prior = workflowRun.orphanRequeueCount ?? 0;
  // An orphaned run of a kind nobody claims must be terminated, not requeued:
  // `queued` counts as active, so parking it there strands the run AND blocks
  // every future patrol of that season until the 30-min stale sweep happens to
  // run (which also deletes that drive's episode_states as a side effect).
  if (!isQueueClaimableKind(workflowRun.kind)) {
    return {
      action: "fail",
      run: {
        ...workflowRun,
        status: "failed",
        finishedAt: now,
        auditEvents: [
          ...workflowRun.auditEvents,
          {
            type: "orphan_unclaimable",
            message: `Crash recovery cannot requeue kind ${workflowRun.kind} (no queue claimer) — marking failed so the season is not blocked`,
            data: { kind: workflowRun.kind },
          },
        ],
      },
    };
  }
  if (prior >= ORPHAN_REQUEUE_MAX) {
    return {
      action: "fail",
      run: {
        ...workflowRun,
        status: "failed",
        finishedAt: now,
        auditEvents: [
          ...workflowRun.auditEvents,
          {
            type: "orphan_requeue_capped",
            message: `Orphan recovery cap (${ORPHAN_REQUEUE_MAX}) reached — marking failed to break crash loop`,
            data: { orphanRequeueCount: prior },
          },
        ],
      },
    };
  }
  const next = prior + 1;
  return {
    action: "requeue",
    run: {
      ...workflowRun,
      status: "queued",
      finishedAt: null,
      orphanRequeueCount: next,
      auditEvents: [
        ...workflowRun.auditEvents,
        {
          type: "orphan_requeued",
          message: `Crash recovery requeued running run (${next}/${ORPHAN_REQUEUE_MAX})`,
          data: { orphanRequeueCount: next },
        },
      ],
    },
  };
}

const PRUNABLE_RUN_STATUSES = new Set([
  "succeeded",
  "failed",
  "partial",
  "no_coverage",
]);

/** Pure predicate: finished run whose finishedAt is strictly before cutoff. */
export function isPrunableFinishedRun(run: WorkflowRun, olderThan: string): boolean {
  if (!PRUNABLE_RUN_STATUSES.has(run.status)) return false;
  if (!run.finishedAt) return false;
  return run.finishedAt < olderThan;
}

/** Manual retry: a `failed` run → immediately-claimable queued, counters reset
 *  (clears nextAttemptAt + autoRequeueCount + orphanRequeueCount so it claims
 *  on the next tick and crash-recovery gets a fresh budget). */
export function retriedWorkflowRun(workflowRun: WorkflowRun, now: string): WorkflowRun {
  const next: WorkflowRun = {
    ...workflowRun,
    status: "queued",
    finishedAt: null,
    autoRequeueCount: 0,
    orphanRequeueCount: 0,
    auditEvents: [
      ...workflowRun.auditEvents,
      { type: "workflow_manual_retried", message: `Manually retried at ${now}` },
    ],
  };
  delete next.nextAttemptAt;
  return next;
}

/** Queued runs of `kind` eligible to claim NOW (nextAttemptAt unset or ≤ now),
 *  oldest-first (FIFO). This is what makes auto-retry backoff real — a requeued
 *  run with a future nextAttemptAt is not claimable yet. */
export function claimableQueuedRuns(
  runs: WorkflowRun[],
  kind: WorkflowKind,
  now: string,
): WorkflowRun[] {
  return runs
    .filter(
      (run) =>
        run.kind === kind &&
        run.status === "queued" &&
        (run.nextAttemptAt === undefined || run.nextAttemptAt <= now),
    )
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function compareTrackedSeasonStates(a: TrackedSeasonState, b: TrackedSeasonState): number {
  // The same season on two drives ties on the first three keys; account and drive
  // make the order total, so it never depends on the order rows were read in.
  return (
    a.title.title.localeCompare(b.title.title) ||
    a.season.seasonNumber - b.season.seasonNumber ||
    a.season.id.localeCompare(b.season.id) ||
    a.accountId.localeCompare(b.accountId) ||
    (a.connectedStorageId ?? "").localeCompare(b.connectedStorageId ?? "")
  );
}

/** The candidate's url in the earliest snapshot that contains it; null when unusable or absent. */
function urlInRunSnapshots(snapshots: ReadonlyArray<{ candidates: unknown }>, candidateId: string): string | null {
  for (const snapshot of snapshots) {
    const candidates = Array.isArray(snapshot.candidates) ? snapshot.candidates : [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object" || (candidate as { id?: unknown }).id !== candidateId) continue;
      const url = (candidate as { providerPayload?: { url?: unknown } }).providerPayload?.url;
      return typeof url === "string" && url !== "" ? url : null;
    }
  }
  return null;
}

function sameWork(a: UserMessageScope, b: UserMessageScope): boolean {
  return a.accountId === b.accountId && a.drive === b.drive && a.titleKey === b.titleKey;
}

/** The work (account, drive, title) a run belongs to — the key of its user messages. */
function workOfRun(snapshot: Pick<PersistWorkflowRunSnapshotInput, "accountId" | "connectedStorageId" | "title">): UserMessageScope {
  return {
    accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID,
    drive: userMessageDrive(snapshot.connectedStorageId),
    titleKey: snapshot.title.id,
  };
}

function workKey(scope: UserMessageScope, episode: string): string {
  return JSON.stringify([scope.accountId, scope.drive, scope.titleKey, episode]);
}

function uniqueWorks(rows: UserMessageScope[]): UserMessageScope[] {
  const seen = new Map<string, UserMessageScope>();
  for (const r of rows) seen.set(workKey(r, ""), { accountId: r.accountId, drive: r.drive, titleKey: r.titleKey });
  return [...seen.values()].sort(
    (a, b) => a.accountId.localeCompare(b.accountId) || a.drive.localeCompare(b.drive) || a.titleKey.localeCompare(b.titleKey),
  );
}

function playbackProgressKey(input: {
  accountId: string;
  tmdbId: number;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
}): string {
  return `${input.accountId}\u0000${Math.trunc(input.tmdbId)}\u0000${input.mediaType}\u0000${Math.trunc(input.seasonNumber)}\u0000${Math.trunc(input.episodeNumber)}`;
}

function tmdbEnrichmentKey(input: {
  tmdbKind: TmdbEnrichmentKind;
  tmdbId: number;
  seasonNumber: number;
}): string {
  return `${input.tmdbKind}\u0000${Math.trunc(input.tmdbId)}\u0000${Math.trunc(input.seasonNumber)}`;
}
