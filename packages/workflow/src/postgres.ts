import pg from "pg";
import { siblingSchedule } from "./season-sync.js";
import { prepareV1Upgrade } from "./postgres-v1-snapshot.js";
export { MigrationSnapshotError } from "./postgres-v1-snapshot.js";
import { normalizeGenreIds, withTitleGenres } from "./sync/genres.js";
import { assertPatrolRevisionGuard, CUE_POSTER_PREVIEW_LIMIT, patrolRevisionKey, type SettingRevision } from "./repository.js";
import {
  distinctPlaybackEpisodes,
  evaluatePlaybackReportDecision,
  normalizePlaybackWriterKey,
  playbackReportSessionId,
  type PlaybackEpisodeMark,
  type PlaybackReportResult,
  type PlaybackReportWriteInput,
  type PlaybackWriterRecord,
  type PlaybackWriterSessionRecord,
} from "./playback-report.js";

function playbackTitleLockKey(accountId: string, mediaNamespace: "movie" | "tv", tmdbId: number): string {
  return JSON.stringify([accountId, mediaNamespace, Math.trunc(tmdbId)]);
}

function playbackItemLockKey(
  accountId: string,
  mediaNamespace: "movie" | "tv",
  tmdbId: number,
  seasonNumber: number,
  episodeNumber: number,
): string {
  return JSON.stringify([accountId, mediaNamespace, Math.trunc(tmdbId), Math.trunc(seasonNumber), Math.trunc(episodeNumber)]);
}

async function acquirePlaybackLocks(
  client: PoolClient,
  titleLocks: ReadonlyMap<string, "shared" | "exclusive">,
  itemKeys: readonly string[],
): Promise<void> {
  // Always acquire title locks first (sorted), then item locks (deduped & sorted),
  // so commitPlaybackReport, invalidatePlaybackWriters, markTitlePlaybackProgress,
  // and commitSyncProjection share one deadlock-free lock hierarchy.
  const sortedTitles = [...titleLocks.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [key, mode] of sortedTitles) {
    const fn = mode === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
    await client.query(`SELECT ${fn}(hashtextextended($1, 0))`, [key]);
  }
  const uniqueItems = [...new Set(itemKeys)].sort((a, b) => a.localeCompare(b));
  for (const key of uniqueItems) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  }
}
import type { Pool, PoolClient } from "pg";
import {
  DEFAULT_ACCOUNT_ID,
  assertValidTmdbEnrichmentRecord,
  buildCrossDriveEpisodeOwnership,
  pruneMissingFile,
  compareEpisodeCodes,
  decodeTmdbEnrichmentRow,
  episodeNumberFromCode,
  HIDDEN_NOTIFICATION_KINDS,
  isStagingJanitorId,
  isUserVisibleWorkflowKind,
  type AgentDecision,
  type AgentStep,
  type CrossDriveEpisodeOwnership,
  type DriveSpaceCacheEntry,
  type EpisodeCopy,
  type EpisodeCopyFileStatus,
  type EpisodeState,
  type LocalSubtitle,
  type LocalSubtitleCodec,
  type LocalSubtitleExt,
  type LocalSubtitleSource,
  type MediaTitle,
  type MediaType,
  type MuseChannel,
  type MuseMessageRecord,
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
} from "./domain.js";
import {
  claimWorkflowRun,
  cloneWorkflowValue,
  compareTrackedSeasonStates,
  expireWorkflowRun,
  recoverOrphanRunningRun,
  tearsDownTrackingOnCancel,
  retriedWorkflowRun,
  isActiveWorkflowStatus,
  isQueueClaimableKind,
  isSameRunningReservation,
  isStaleActiveWorkflowRun,
  MUSE_THREAD_EPOCH_SETTING_KEY,
  MUSE_TOOL_CALL_SETTING_PREFIX,
  MUSE_VALID_SQL_PREDICATE,
  SYNC_LOCAL_PRESENCE_SQL,
  credentialRowsSql, credentialUpdate, type CredentialRow,
  readSyncProjectionSql, syncProjectionTables, syncProjectionStatements, SYNC_LOCAL_CONFIG_KEY, SYNC_DRIVE_ALIASES_KEY, SYNC_STATE_SELECT, syncStateWriteStatement, syncPortableDriveKey, type SyncStateResetGuard,
  type SyncProjection, type SyncProjectionCommit, type SyncStateKey, type SyncStateRow, type SyncStateWrite, type SyncStateReceipt,
  buildMuseMessageSearchSnippet,
  escapeSqlLike,
  extractSearchableMuseMessageText,
  isPrunableMuseToolCallSetting,
  matchesMuseSearchTokens,
  normalizeMuseSpaceKind,
  parseMuseSearchTokens,
  reservationRequiresTrackedSeason,
  titleBlockFilter,
  type MuseMessageSearchHit,
  type GenreIndexFill, type GenreIndexTarget,
  type PersistedWorkflowRunSnapshot,
  type PersistWorkflowRunSnapshotInput,
  type QueuedRunDriveFilter,
  type ReserveWorkflowRunInput,
  type SaveWorkflowRunSnapshotInput,
  type PlaybackSeason,
  type PlaybackSeasonScope,
  type TrackedSeasonState,
  validateWorkflowRunSnapshot,
  findStagingRecoveryIn,
  withDerivedEpisodeSummaries,
  workflowRunActivitySql,
  type WorkflowRunActivity,
  type WorkflowRunActivityQuery,
  WorkflowRunReservationLostError,
  workflowSnapshotFromReservation,
  DuplicateUsernameError,
  UNSCOPED_STORAGE,
  type WorkflowRunReservationResult,
  type WorkflowRepository,
} from "./repository.js";
import { LAN_AUTH_SETTING_KEY, type BrowserAccessChange } from "./account-credentials.js";
import type {
  Account,
  ConnectedStorage,
  Session,
  UpsertConnectedStorageInput,
} from "./account-credentials.js";
import { normalizeScope, scopeMatches, type ScopeArg, type WorkflowScope } from "./workflow-scope.js";
import { MAGNET_DEAD_LINK_TTL_MS, type DeadLink } from "./acquisition-v2/dead-links.js";
import {
  agentMemoryFromRow,
  agentMemoryTitleKeyColumn,
  memoryDriveAllows,
  memoryFullError,
  memoryOtherDriveError,
  type AgentMemory,
  type AgentMemoryRow,
  type AgentMemoryStore,
  type AgentMemorySummary,
  type AgentMemoryScope,
} from "./agent-memory.js";
import {
  compareUserMessagesCreated,
  episodeSourceFromRow,
  pendingReplacementFromRow,
  rejectedResourceFromRow,
  userMessageFromRow,
  type EpisodeSource,
  type EpisodeSourceRow,
  type LandingSource,
  type LinkHistoryRow,
  linkHistoryFromStored,
  type PendingReplacement,
  type PendingReplacementRow,
  type RejectedResource,
  type RejectedResourceRow,
  type UserMessage,
  type UserMessageRow,
  type UserMessageScope,
  type UserRequestStore,
  userMessageDrive,
} from "./user-requests.js";

type Queryable = Pool | PoolClient;

// The episode primary key starts with (season, drive). Aggregate that slice once
// per result row so neither the season nor its title is repeated per episode.
const SEASON_EPISODES_SQL = `COALESCE((SELECT json_agg(e.payload) FROM episode_states e
  WHERE e.tracked_season_id = s.id AND e.connected_storage_id = s.connected_storage_id), '[]'::json)`;

// Same coherent model as the SQLite repo: each table is id (+ scope cols) plus a
// jsonb `payload` holding the domain object. node-postgres returns jsonb columns
// already parsed, and `$n::jsonb` casts a JSON.stringify'd text param on insert.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS media_titles (
    id text PRIMARY KEY,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tracked_seasons (
    id text PRIMARY KEY,
    media_title_id text NOT NULL,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id text PRIMARY KEY,
    tracked_season_id text NOT NULL,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS episode_states (
    tracked_season_id text NOT NULL,
    episode_code text NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (tracked_season_id, episode_code)
  );
  CREATE TABLE IF NOT EXISTS resource_snapshots (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal int NOT NULL,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_decisions (
    workflow_run_id text NOT NULL,
    ordinal int NOT NULL,
    snapshot_id text NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (workflow_run_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS agent_steps (
    workflow_run_id text NOT NULL,
    ordinal int NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (workflow_run_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS transfer_attempts (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal int NOT NULL,
    candidate_id text NOT NULL,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal int NOT NULL,
    payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    key text PRIMARY KEY,
    value text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dead_links (
    key text PRIMARY KEY,
    kind text NOT NULL,
    reason text NOT NULL,
    permanent boolean NOT NULL DEFAULT true,
    expires_at text,
    recorded_at text NOT NULL
  );
  ALTER TABLE dead_links ADD COLUMN IF NOT EXISTS permanent boolean NOT NULL DEFAULT true;
  ALTER TABLE dead_links ADD COLUMN IF NOT EXISTS expires_at text;
  CREATE TABLE IF NOT EXISTS accounts (
    id text PRIMARY KEY,
    username text UNIQUE NOT NULL,
    password_hash text NOT NULL DEFAULT '',
    group_id text,
    is_owner boolean NOT NULL DEFAULT false,
    created_at text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    expires_at text NOT NULL,
    created_at text NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remote_device text;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remote_entry text;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remote_origin text;
  DELETE FROM sessions WHERE remote_entry IS NULL OR remote_entry NOT IN ('opentunnel', 'proxy', 'lan') OR remote_origin IS NULL;
  CREATE TABLE IF NOT EXISTS connected_storages (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    provider text NOT NULL,
    provider_uid text NOT NULL,
    label text,
    payload jsonb NOT NULL,
    root_cid text,
    movies_cid text,
    tv_cid text,
    anime_cid text,
    created_at text NOT NULL,
    UNIQUE (provider, provider_uid)
  );
  CREATE TABLE IF NOT EXISTS agent_memories (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    scope text NOT NULL,
    title_key text NOT NULL DEFAULT '',
    name text NOT NULL,
    description text NOT NULL,
    kind text NOT NULL,
    body text NOT NULL,
    provider text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    last_used_at text,
    source_run_id text,
    UNIQUE (account_id, scope, title_key, name)
  );
  CREATE TABLE IF NOT EXISTS user_messages (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    drive text NOT NULL DEFAULT '',
    title_key text NOT NULL,
    body text NOT NULL,
    episode_tags text NOT NULL DEFAULT '[]',
    status text NOT NULL,
    urgent boolean NOT NULL DEFAULT false,
    run_id text,
    reply text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    processed_at text
  );
  CREATE INDEX IF NOT EXISTS user_messages_work ON user_messages (account_id, drive, title_key, status);
  CREATE INDEX IF NOT EXISTS user_messages_pending ON user_messages (status, urgent);
  CREATE INDEX IF NOT EXISTS user_messages_run ON user_messages (run_id);
  CREATE TABLE IF NOT EXISTS pending_replacements (
    account_id text NOT NULL,
    drive text NOT NULL DEFAULT '',
    title_key text NOT NULL,
    episode text NOT NULL,
    message_id text NOT NULL,
    requested_at text NOT NULL,
    PRIMARY KEY (account_id, drive, title_key, episode)
  );
  CREATE TABLE IF NOT EXISTS rejected_resources (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    title_key text NOT NULL,
    episode text NOT NULL,
    link_key text,
    label text NOT NULL,
    size_bytes bigint,
    reason text NOT NULL,
    message_id text,
    created_at text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rejected_resources_work ON rejected_resources (account_id, title_key);
  CREATE TABLE IF NOT EXISTS episode_sources (
    account_id text NOT NULL,
    drive text NOT NULL DEFAULT '',
    title_key text NOT NULL,
    episode text NOT NULL,
    link_key text,
    label text NOT NULL,
    size_bytes bigint,
    run_id text NOT NULL,
    recorded_at text NOT NULL,
    PRIMARY KEY (account_id, drive, title_key, episode)
  );
  CREATE TABLE IF NOT EXISTS account_settings (
    account_id text NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (account_id, key)
  );
  -- Long encrypted values are incompressible and exceed the btree item limit.
  CREATE INDEX IF NOT EXISTS account_settings_key_prefix ON account_settings (key, substr(value, 1, 64));
  DROP INDEX IF EXISTS account_settings_key_value;
  CREATE TABLE IF NOT EXISTS drive_space_cache (
    storage_id text PRIMARY KEY,
    total_bytes bigint NOT NULL,
    used_bytes bigint NOT NULL,
    probed_at text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS episode_copies (
    tracked_season_id text NOT NULL,
    episode_code text NOT NULL,
    storage_id text NOT NULL,
    file_ids jsonb NOT NULL,
    size_bytes bigint,
    quality text,
    run_id text NOT NULL,
    recorded_at text NOT NULL,
    file_status text NOT NULL DEFAULT 'present',
    verified_at text,
    subtitle_files jsonb NOT NULL DEFAULT '[]'::jsonb,
    binding_source text,
    PRIMARY KEY (tracked_season_id, episode_code, storage_id)
  );
  ALTER TABLE episode_copies ADD COLUMN IF NOT EXISTS file_status text NOT NULL DEFAULT 'present';
  ALTER TABLE episode_copies ADD COLUMN IF NOT EXISTS verified_at text;
  ALTER TABLE episode_copies ADD COLUMN IF NOT EXISTS subtitle_files jsonb NOT NULL DEFAULT '[]'::jsonb;
  ALTER TABLE episode_copies ADD COLUMN IF NOT EXISTS binding_source text;
  CREATE TABLE IF NOT EXISTS playback_progress (
    account_id text NOT NULL,
    tmdb_id int NOT NULL,
    media_type text NOT NULL,
    season_number int NOT NULL,
    episode_number int NOT NULL,
    position_ticks bigint NOT NULL DEFAULT 0,
    duration_ticks bigint NOT NULL DEFAULT 0,
    played boolean NOT NULL DEFAULT false,
    play_count int NOT NULL DEFAULT 0,
    last_played_at text NOT NULL,
    PRIMARY KEY (account_id, tmdb_id, media_type, season_number, episode_number)
  );
  ALTER TABLE playback_progress ADD COLUMN IF NOT EXISTS reset_at TEXT;
  CREATE TABLE IF NOT EXISTS playback_writers (
    account_id text NOT NULL,
    media_namespace text NOT NULL,
    tmdb_id int NOT NULL,
    season_number int NOT NULL,
    episode_number int NOT NULL,
    source text NOT NULL,
    session_id text NOT NULL,
    generation bigint NOT NULL DEFAULT 0,
    last_order bigint,
    terminal boolean NOT NULL DEFAULT false,
    resumed boolean NOT NULL DEFAULT false,
    last_receipt_json text,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, media_namespace, tmdb_id, season_number, episode_number)
  );
  CREATE TABLE IF NOT EXISTS playback_writer_sessions (
    account_id text NOT NULL,
    media_namespace text NOT NULL,
    tmdb_id int NOT NULL,
    season_number int NOT NULL,
    episode_number int NOT NULL,
    source text NOT NULL,
    session_id text NOT NULL,
    generation bigint NOT NULL DEFAULT 0,
    last_order bigint,
    terminal boolean NOT NULL DEFAULT false,
    resumed boolean NOT NULL DEFAULT false,
    retired boolean NOT NULL DEFAULT false,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id)
  );
  CREATE TABLE IF NOT EXISTS sync_state (
    account_id TEXT NOT NULL, coll TEXT NOT NULL, logical_key TEXT NOT NULL,
    remote_rev INTEGER NOT NULL DEFAULT 0, local_hash TEXT NOT NULL, pushed_hash TEXT,
    envelope_json TEXT NOT NULL, updated_at TEXT NOT NULL, projection_hash TEXT,
    PRIMARY KEY (account_id, coll, logical_key)
  );
  CREATE INDEX IF NOT EXISTS playback_progress_account ON playback_progress (account_id, last_played_at DESC);
  CREATE INDEX IF NOT EXISTS playback_progress_account_title ON playback_progress (account_id, media_type, tmdb_id);
  CREATE TABLE IF NOT EXISTS local_subtitles (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    tmdb_id int NOT NULL,
    media_type text NOT NULL,
    season_number int NOT NULL,
    episode_code text NOT NULL,
    file_name text NOT NULL,
    storage_key text NOT NULL,
    ext text NOT NULL,
    codec text NOT NULL,
    language text NOT NULL,
    title text NOT NULL,
    is_forced boolean NOT NULL DEFAULT false,
    is_hearing_impaired boolean NOT NULL DEFAULT false,
    size_bytes bigint NOT NULL DEFAULT 0,
    sha256 text NOT NULL,
    source text NOT NULL,
    source_ref text,
    created_at text NOT NULL,
    UNIQUE (account_id, tmdb_id, media_type, season_number, episode_code, sha256)
  );
  CREATE INDEX IF NOT EXISTS local_subtitles_account_item
    ON local_subtitles (account_id, media_type, tmdb_id, season_number, episode_code);
  CREATE TABLE IF NOT EXISTS tmdb_enrichment_cache (
    tmdb_kind text NOT NULL,
    tmdb_id int NOT NULL,
    season_number int NOT NULL,
    payload jsonb NOT NULL,
    fetched_at text NOT NULL,
    PRIMARY KEY (tmdb_kind, tmdb_id, season_number)
  );
  CREATE TABLE IF NOT EXISTS muse_messages (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    role text NOT NULL,
    parts_json text NOT NULL,
    channel text NOT NULL DEFAULT 'web',
    created_at text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS muse_messages_account_time
    ON muse_messages (account_id, created_at ASC, id ASC);
  CREATE TABLE IF NOT EXISTS muse_threads (
    account_id text PRIMARY KEY,
    summary text NOT NULL DEFAULT '',
    compacted_through_id text NOT NULL DEFAULT '',
    compacted_through_created_at text NOT NULL DEFAULT '',
    last_prompt_tokens integer NOT NULL DEFAULT 0,
    compacted_count integer NOT NULL DEFAULT 0,
    updated_at text NOT NULL
  );
  ALTER TABLE muse_threads ADD COLUMN IF NOT EXISTS compacted_through_created_at text NOT NULL DEFAULT '';
  ALTER TABLE muse_threads ADD COLUMN IF NOT EXISTS last_prompt_tokens integer NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS muse_spaces (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL DEFAULT 'custom',
    spec_json text NOT NULL,
    pinned boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'active',
    updated_at text NOT NULL,
    UNIQUE (account_id, slug)
  );
  CREATE TABLE IF NOT EXISTS user_memories (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    key text NOT NULL,
    content text NOT NULL,
    updated_at text NOT NULL,
    UNIQUE (account_id, key)
  );
  ALTER TABLE tracked_seasons ADD COLUMN IF NOT EXISTS account_id text NOT NULL DEFAULT 'acct_default';
  CREATE INDEX IF NOT EXISTS media_titles_tmdb_type ON media_titles ((payload->>'tmdbId'), (payload->>'type'));
  CREATE INDEX IF NOT EXISTS tracked_seasons_title_account ON tracked_seasons (media_title_id, account_id);
  ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS account_id text NOT NULL DEFAULT 'acct_default';
  CREATE INDEX IF NOT EXISTS workflow_runs_season_account ON workflow_runs (tracked_season_id, account_id);
  CREATE INDEX IF NOT EXISTS notifications_workflow_run ON notifications (workflow_run_id);
  ALTER TABLE tracked_seasons ADD COLUMN IF NOT EXISTS connected_storage_id text;
  ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS connected_storage_id text;
  ALTER TABLE connected_storages ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
  ALTER TABLE connected_storages ADD COLUMN IF NOT EXISTS frozen_reason text;
  ALTER TABLE connected_storages ADD COLUMN IF NOT EXISTS frozen_at text;
  INSERT INTO accounts (id, username, password_hash, is_owner, created_at)
    VALUES ('acct_default', 'default', '', true, now()::text)
    ON CONFLICT (id) DO NOTHING;
  -- Tree model: make connected_storage_id part of the tracked_seasons / episode_states
  -- primary key so the SAME title can be tracked independently on multiple drives.
  -- Idempotent + guarded; self-contained backfill so SET NOT NULL is safe regardless
  -- of when the separate backfillConnectedStorageId() runs.
  ALTER TABLE episode_states ADD COLUMN IF NOT EXISTS connected_storage_id text;
  -- 1) episodes inherit their season's drive
  UPDATE episode_states e SET connected_storage_id = ts.connected_storage_id
    FROM tracked_seasons ts WHERE e.tracked_season_id = ts.id AND e.connected_storage_id IS NULL;
  -- 2) null drive -> the account's earliest-created (primary) drive
  WITH primary_drive AS (
    SELECT DISTINCT ON (account_id) account_id, id FROM connected_storages ORDER BY account_id, created_at
  )
  UPDATE tracked_seasons t SET connected_storage_id = p.id FROM primary_drive p
    WHERE t.account_id = p.account_id AND t.connected_storage_id IS NULL;
  WITH primary_drive AS (
    SELECT DISTINCT ON (account_id) account_id, id FROM connected_storages ORDER BY account_id, created_at
  )
  UPDATE workflow_runs w SET connected_storage_id = p.id FROM primary_drive p
    WHERE w.account_id = p.account_id AND w.connected_storage_id IS NULL;
  -- episodes inherit again (their season may have just been pinned)
  UPDATE episode_states e SET connected_storage_id = ts.connected_storage_id
    FROM tracked_seasons ts WHERE e.tracked_season_id = ts.id AND e.connected_storage_id IS NULL;
  -- 3) anything still null (account with zero drives) -> sentinel, with a logged count (expected 0)
  DO $do$
  DECLARE n_ts int; n_wr int; n_ep int;
  BEGIN
    UPDATE tracked_seasons SET connected_storage_id = '__unscoped__' WHERE connected_storage_id IS NULL;
    GET DIAGNOSTICS n_ts = ROW_COUNT;
    UPDATE workflow_runs SET connected_storage_id = '__unscoped__' WHERE connected_storage_id IS NULL;
    GET DIAGNOSTICS n_wr = ROW_COUNT;
    UPDATE episode_states SET connected_storage_id = '__unscoped__' WHERE connected_storage_id IS NULL;
    GET DIAGNOSTICS n_ep = ROW_COUNT;
    IF n_ts > 0 OR n_wr > 0 OR n_ep > 0 THEN
      RAISE NOTICE 'drive-scope migration: % tracked_seasons / % workflow_runs / % episode_states fell back to __unscoped__ (expected 0)', n_ts, n_wr, n_ep;
    END IF;
  END $do$;
  -- 4) enforce NOT NULL now that no nulls remain
  ALTER TABLE tracked_seasons ALTER COLUMN connected_storage_id SET NOT NULL;
  ALTER TABLE episode_states ALTER COLUMN connected_storage_id SET NOT NULL;
  -- 5) swap the primary keys (only when the current PK does not yet include the drive)
  DO $do$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
      WHERE i.indrelid='tracked_seasons'::regclass AND i.indisprimary AND a.attname='connected_storage_id'
    ) THEN
      ALTER TABLE tracked_seasons DROP CONSTRAINT IF EXISTS tracked_seasons_pkey;
      ALTER TABLE tracked_seasons ADD PRIMARY KEY (id, connected_storage_id);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
      WHERE i.indrelid='episode_states'::regclass AND i.indisprimary AND a.attname='connected_storage_id'
    ) THEN
      ALTER TABLE episode_states DROP CONSTRAINT IF EXISTS episode_states_pkey;
      ALTER TABLE episode_states ADD PRIMARY KEY (tracked_season_id, connected_storage_id, episode_code);
    END IF;
  END $do$;
`;

/**
 * Fixed key for the Postgres advisory lock that serializes schema creation. Any
 * stable arbitrary value works; every DDL path against this database must agree
 * on it (see also the TMDB cache in apps/web, which reuses this key) so all
 * first-boot schema creation is mutually serialized through one lock.
 */
export const WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_141;

/**
 * Create the schema, serialized across connections AND processes by a Postgres
 * advisory lock.
 *
 * `CREATE TABLE IF NOT EXISTS` (and the other IF-NOT-EXISTS DDL here) is NOT
 * concurrency-safe: two connections running this against a brand-new database at
 * once race on the system catalogs and one fails with a deadlock (40P01) or a
 * `pg_type`/`pg_class` unique-violation (23505). That only bites on the very
 * first boot of an empty DB — exactly the docker-compose first-run, where the
 * in-process worker and the first HTTP requests (possibly living in separate
 * Next bundles, each with its own pool) all trigger schema init together.
 *
 * `pg_advisory_xact_lock` makes it deterministic: the first connection takes the
 * lock and runs the DDL; the rest block on the lock and, once it's released at
 * COMMIT, run the same idempotent IF-NOT-EXISTS statements against the
 * now-existing schema (cheap no-ops). The lock is transaction-scoped, so it is
 * always released — even if the DDL throws and we roll back.
 */
/**
 * SQLSTATEs that mean "the connection string / database is misconfigured" —
 * retrying can never fix these, so a schema-init failure carrying one is cached
 * (fail fast) rather than re-attempted on every poll. Everything else (connection
 * refused, timeouts, unknown codes, admin-shutdown during a restart) is treated
 * as transient and retried — the safe default, because misclassifying a transient
 * error as permanent is exactly what wedges the process for hours.
 */
const PERMANENT_SCHEMA_INIT_SQLSTATES = new Set<string>([
  "28P01", // invalid_password
  "28000", // invalid_authorization_specification
  "3D000", // invalid_catalog_name (database does not exist)
]);

/** connected_storage_id is NOT NULL and holds UNSCOPED_STORAGE for unbound works; the
 *  sentinel is internal, so every reader hands callers null instead. */
function storageFromColumn(raw: unknown): string | null {
  const value = (raw as string | null | undefined) ?? null;
  return value === UNSCOPED_STORAGE ? null : value;
}

function isPermanentSchemaInitError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && PERMANENT_SCHEMA_INIT_SQLSTATES.has(code);
}

export async function initializeWorkflowPostgresSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY]);
    const upgrade = await prepareV1Upgrade(client);
    await client.query(SCHEMA);
    if (upgrade) {
      await client.query(
        "INSERT INTO app_settings (key, value) VALUES ('mediary_v2_upgraded_from_v1', $1) ON CONFLICT (key) DO NOTHING",
        [upgrade],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Surface the original DDL error, not a secondary rollback failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function createPostgresWorkflowRepository(options: {
  connectionString: string;
}): Promise<PostgresWorkflowRepository> {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  await initializeWorkflowPostgresSchema(pool);
  return new PostgresWorkflowRepository(pool, Promise.resolve());
}

/**
 * Synchronous construction for callers that can't await (e.g. the web app's
 * cached `getWorkflowRepository()` getter). The schema is created lazily on
 * first use.
 */
export function createPostgresWorkflowRepositorySync(options: {
  connectionString: string;
}): PostgresWorkflowRepository {
  return new PostgresWorkflowRepository(new pg.Pool({ connectionString: options.connectionString }));
}

export class PostgresWorkflowRepository implements WorkflowRepository {
  private schemaReady: Promise<void> | undefined;

  constructor(
    private readonly pool: Pool,
    alreadyInitialized?: Promise<void>,
  ) {
    this.schemaReady = alreadyInitialized;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Create the schema once, memoized — lets the repo be constructed without
   *  awaiting yet still self-initialize on first query.
   *
   *  Only a SUCCESSFUL init is memoized. If init rejects with a TRANSIENT error
   *  (e.g. postgres isn't accepting connections yet because the web container won
   *  the restart race on a host reboot — 2026-07-21 incident), the memo is cleared
   *  so the next call re-attempts instead of replaying the cached rejection
   *  forever. That self-heals the whole repo once the database becomes reachable —
   *  the worker's next poll drains the queue instead of the process staying wedged
   *  until a manual restart.
   *
   *  An UNAMBIGUOUSLY-PERMANENT error (bad password, missing database) keeps its
   *  rejection cached so we fail fast instead of hammering the DB with a doomed
   *  connection on every poll. Unknown/unclassified errors default to retry — the
   *  safe direction, since misclassifying a transient error as permanent is what
   *  reintroduces the multi-hour hang this guards against. */
  private ensureSchema(): Promise<void> {
    if (this.schemaReady === undefined) {
      this.schemaReady = initializeWorkflowPostgresSchema(this.pool).catch((error) => {
        if (!isPermanentSchemaInitError(error)) {
          this.schemaReady = undefined;
        }
        throw error;
      });
    }
    return this.schemaReady;
  }

  async saveWorkflowRunSnapshot(input: SaveWorkflowRunSnapshotInput): Promise<void> {
    const { keepCurrentEpisodes, requireTrackedSeason, expectedRunning, ...rest } = input;
    validateWorkflowRunSnapshot(rest);
    const snapshot = cloneWorkflowValue(rest);
    const requireTracked = reservationRequiresTrackedSeason({
      ...(requireTrackedSeason === true ? { requireTrackedSeason: true } : {}),
      ...(keepCurrentEpisodes === true ? { keepCurrentEpisodes: true } : {}),
    });
    await this.withTransaction(async (client) => {
      const accountId = snapshot.accountId ?? DEFAULT_ACCOUNT_ID;
      const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;
      if (requireTracked || expectedRunning) {
        // Match reservation/untrack lock ordering before checking either row.
        await lockWorkflowTitle(client, accountId, snapshot.connectedStorageId, snapshot.season.mediaTitleId);
      }
      if (expectedRunning) {
        const current = await this.selectOne<WorkflowRun>(client,
          "SELECT payload FROM workflow_runs WHERE id = $1 AND account_id = $2 AND connected_storage_id = $3 FOR UPDATE",
          [snapshot.workflowRun.id, accountId, connectedStorageId]);
        if (!isSameRunningReservation(current, expectedRunning)) throw new WorkflowRunReservationLostError();
      }
      if (requireTracked) {
        const tracked = await client.query(
          "SELECT 1 FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2 FOR KEY SHARE",
          [snapshot.season.id, connectedStorageId],
        );
        if ((tracked.rowCount ?? 0) === 0) return;
      }
      await this.replaceWorkflowRunSnapshot(client, snapshot, { runOnly: keepCurrentEpisodes === true });
    });
  }

  async reserveWorkflowRun(input: ReserveWorkflowRunInput): Promise<WorkflowRunReservationResult> {
    const snapshot = cloneWorkflowValue(workflowSnapshotFromReservation(input));
    validateWorkflowRunSnapshot(snapshot);
    const accountId = snapshot.accountId ?? DEFAULT_ACCOUNT_ID;
    const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;

    const blocksTitle = titleBlockFilter(input);
    const requireTracked = reservationRequiresTrackedSeason(input);
    return this.withTransaction(async (client) => {
      if (blocksTitle || requireTracked) {
        // READ COMMITTED alone lets two concurrent reservations both see no active
        // run for the title and both insert. Serialize them per (account, drive,
        // title) for the rest of this transaction; untrackTitle takes the same lock.
        await lockWorkflowTitle(client, accountId, snapshot.connectedStorageId, snapshot.season.mediaTitleId);
      }

      // Under that lock and before anything is written: a season untracked since the
      // caller read it stays untracked. FOR KEY SHARE also holds off a teardown that does
      // not take the title lock (cancelling a queued init run) until this commits; one
      // already under way is waited for, and then the row is gone.
      if (requireTracked) {
        const tracked = await client.query(
          "SELECT 1 FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2 FOR KEY SHARE",
          [snapshot.season.id, connectedStorageId],
        );
        if ((tracked.rowCount ?? 0) === 0) {
          return { status: "not_tracked" };
        }
      }

      await this.expireStaleActiveWorkflowRuns(client, input);

      if (blocksTitle) {
        const titleActive = (await this.selectWorkflowRunsForTitle(client, snapshot.season.mediaTitleId, accountId, connectedStorageId))
          .filter((workflowRun) => isActiveWorkflowStatus(workflowRun.status) && blocksTitle(workflowRun))
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
        if (titleActive) {
          const activeSnapshot = await this.loadWorkflowRunSnapshot(client, titleActive.id);
          if (!activeSnapshot) {
            throw new Error(`Missing active workflow run ${titleActive.id}`);
          }
          return { status: "already_active", snapshot: activeSnapshot };
        }
      }

      const activeRun = (await this.selectWorkflowRuns(client, snapshot.season.id, connectedStorageId))
        .filter(
          (workflowRun) =>
            workflowRun.kind === snapshot.workflowRun.kind && isActiveWorkflowStatus(workflowRun.status),
        )
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      if (activeRun) {
        const activeSnapshot = await this.loadWorkflowRunSnapshot(client, activeRun.id);
        if (!activeSnapshot) {
          throw new Error(`Missing active workflow run ${activeRun.id}`);
        }
        return { status: "already_active", snapshot: activeSnapshot };
      }

      const existingEpisodes = await this.selectEpisodeStates(client, snapshot.season.id, connectedStorageId);
      if (input.blockIfEpisodeStatesExist === true && existingEpisodes.length > 0) {
        return { status: "already_has_episode_state", episodes: existingEpisodes };
      }

      if (input.keepCurrentEpisodes === true) {
        // Only the run: the title, season record and episode states are not written at
        // all, so a run that saved them since the caller read them keeps what it saved.
        // The reply is the run as stored, with the season's current state.
        await this.replaceWorkflowRunSnapshot(client, snapshot, { runOnly: true });
        const reserved = await this.loadWorkflowRunSnapshot(client, snapshot.workflowRun.id);
        if (!reserved) {
          throw new Error(`Missing reserved workflow run ${snapshot.workflowRun.id}`);
        }
        return { status: "reserved", snapshot: reserved };
      }

      await this.replaceWorkflowRunSnapshot(client, snapshot);
      if (input.refreshSiblingSchedules) {
        const siblings = await client.query<{ payload: TrackedSeason; connected_storage_id: string }>(
          `SELECT payload, connected_storage_id FROM tracked_seasons
           WHERE account_id = $1 AND media_title_id = $2 AND payload->>'seasonNumber' = $3 AND connected_storage_id <> $4
           ORDER BY connected_storage_id FOR NO KEY UPDATE`,
          [accountId, snapshot.season.mediaTitleId, String(snapshot.season.seasonNumber), connectedStorageId]);
        for (const { payload: prior, connected_storage_id: drive } of siblings.rows) {
          const local = await this.selectMany<EpisodeState>(client,
            "SELECT payload FROM episode_states WHERE tracked_season_id = $1 AND connected_storage_id = $2 FOR UPDATE", [prior.id, drive]);
          const next = siblingSchedule(prior, local, snapshot);
          await this.upsertTrackedSeason(client, next.season, accountId, drive);
          await client.query(`INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload)
            SELECT $1, $2, ep->>'episodeCode', ep FROM jsonb_array_elements($3::jsonb) ep
            ON CONFLICT (tracked_season_id, connected_storage_id, episode_code)
            DO UPDATE SET payload = excluded.payload WHERE episode_states.payload <> excluded.payload`, [prior.id, drive, json(next.episodes)]);
        }
      }
      return {
        status: "reserved",
        snapshot: withDerivedEpisodeSummaries(cloneWorkflowValue(snapshot)),
      };
    });
  }

  async getWorkflowRunSnapshot(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot | null> {
    const scope = normalizeScope(scopeArg);
    const snapshot = await this.loadWorkflowRunSnapshot(this.pool, workflowRunId);
    if (
      !snapshot ||
      snapshot.accountId !== scope.accountId ||
      (scope.connectedStorageId != null && snapshot.connectedStorageId !== scope.connectedStorageId)
    ) {
      return null;
    }
    return snapshot;
  }

  async claimNextQueuedWorkflowRun(input: {
    kind: WorkflowKind;
    now: string;
  } & QueuedRunDriveFilter): Promise<PersistedWorkflowRunSnapshot | null> {
    const claimedRunId = await this.withTransaction(async (client) => {
      // Drive filter. A run with no bound drive (the unscoped sentinel; NULL on rows written
      // before the sentinel) is never hidden by the drive list: `NULL <> ALL(...)` is NULL,
      // so the IS NULL is spelled out.
      const params: unknown[] = [input.kind, input.now];
      let driveClause = "";
      const busyDrives = input.excludeConnectedStorageIds ?? [];
      if (busyDrives.length > 0) {
        params.push([...busyDrives]);
        driveClause += ` AND (connected_storage_id IS NULL OR connected_storage_id <> ALL($${params.length}::text[]))`;
      }
      if (input.excludeUnbound === true) {
        params.push(UNSCOPED_STORAGE);
        driveClause += ` AND connected_storage_id IS NOT NULL AND connected_storage_id <> $${params.length}`;
      }
      // Lock exactly one FIFO-ready row. Under READ COMMITTED a plain read followed
      // by upsert lets two workers see and claim the same queued run; SKIP LOCKED
      // instead lets the second worker move on without waiting for duplicate work.
      const result = await client.query<{ payload: WorkflowRun }>(
        "SELECT payload FROM workflow_runs " +
          "WHERE payload->>'kind' = $1 AND payload->>'status' = 'queued' " +
          "AND (payload->>'nextAttemptAt' IS NULL OR payload->>'nextAttemptAt' <= $2)" +
          driveClause +
          " ORDER BY payload->>'startedAt' ASC LIMIT 1 FOR UPDATE SKIP LOCKED",
        params,
      );
      const queuedRun = result.rows[0]?.payload;
      if (!queuedRun) {
        return null;
      }
      const claimedRun = claimWorkflowRun(queuedRun, input.now);
      await this.upsertWorkflowRun(client, claimedRun);
      return claimedRun.id;
    });
    // Cross-account: load the claimed run WITHOUT an account filter (the worker
    // drains every account's queue; the snapshot carries its own accountId).
    return claimedRunId ? this.loadWorkflowRunSnapshot(this.pool, claimedRunId) : null;
  }

  async requeueRunningWorkflowRuns(now: string = new Date().toISOString()): Promise<number> {
    return this.withTransaction(async (client) => {
      const running = (await this.allWorkflowRuns(client)).filter(
        (workflowRun) => workflowRun.status === "running",
      );
      let requeued = 0;
      for (const workflowRun of running) {
        const recovered = recoverOrphanRunningRun(workflowRun, now);
        await this.upsertWorkflowRun(client, recovered.run);
        if (recovered.action === "requeue") requeued += 1;
        // A replace run that will never run again hands its work back to the patrol: its
        // messages go back to pending, and none of the work's messages stays urgent (a run
        // that crashed the worker over and over must not be retried on every idle tick).
        else if (recovered.run.kind === "replace_request") {
          await releaseUserMessagesWith(client, recovered.run.id, now, false);
          const work = await workOfRunWith(client, recovered.run.id);
          if (work) await clearUserMessagesUrgentWith(client, work, now);
        }
      }
      return requeued;
    });
  }

  async pruneFinishedWorkflowRuns(olderThan: string): Promise<number> {
    return this.withTransaction(async (client) => {
      await this.ensureSchema();
      // Identify prunable finished runs first (status + finishedAt < cutoff).
      const candidates = await client.query<{ id: string }>(
        "SELECT id FROM workflow_runs WHERE payload->>'status' = ANY($1::text[]) " +
          "AND payload->>'finishedAt' IS NOT NULL AND payload->>'finishedAt' < $2",
        [["succeeded", "failed", "partial", "no_coverage"], olderThan],
      );
      const ids = candidates.rows.map((row) => row.id);
      if (ids.length === 0) return 0;
      await client.query("DELETE FROM notifications WHERE workflow_run_id = ANY($1::text[])", [ids]);
      await client.query("DELETE FROM transfer_attempts WHERE workflow_run_id = ANY($1::text[])", [ids]);
      await client.query("DELETE FROM agent_decisions WHERE workflow_run_id = ANY($1::text[])", [ids]);
      await client.query("DELETE FROM agent_steps WHERE workflow_run_id = ANY($1::text[])", [ids]);
      await client.query("DELETE FROM resource_snapshots WHERE workflow_run_id = ANY($1::text[])", [ids]);
      await client.query("DELETE FROM workflow_runs WHERE id = ANY($1::text[])", [ids]);
      return ids.length;
    });
  }

  async findActiveWorkflowRun(input: {
    trackedSeasonId: string;
    kind: WorkflowKind;
    accountId?: string;
    connectedStorageId?: string | null;
  }): Promise<PersistedWorkflowRunSnapshot | null> {
    const scope = normalizeScope(
      input.accountId === undefined
        ? undefined
        : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null },
    );
    await this.ensureSchema();
    // Scope-filter (account + storage) BEFORE picking the latest: with drive-independent
    // season ids the same season can be active on multiple drives, so taking the latest
    // across all drives and THEN dropping cross-storage could return null even though a
    // scoped active run exists on an older drive. Mirror the InMemory oracle.
    const result = await this.pool.query<{
      payload: WorkflowRun;
      account_id: string;
      connected_storage_id: string | null;
    }>(
      "SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE tracked_season_id = $1 AND account_id = $2",
      [input.trackedSeasonId, scope.accountId],
    );
    const latest = result.rows
      .filter((row) => {
        const rawStorage = row.connected_storage_id ?? null;
        const storage = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;
        return (
          scopeMatches(scope, row.account_id ?? DEFAULT_ACCOUNT_ID, storage) &&
          row.payload.kind === input.kind &&
          isActiveWorkflowStatus(row.payload.status)
        );
      })
      .map((row) => row.payload)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    return latest ? this.getWorkflowRunSnapshot(latest.id, scope) : null;
  }

  async listActiveWorkflowRuns(
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot[]> {
    const scope = normalizeScope(scopeArg);
    const runs = (await this.allWorkflowRunsForAccount(this.pool, scope.accountId))
      .filter((workflowRun) => isActiveWorkflowStatus(workflowRun.status))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const snapshots: PersistedWorkflowRunSnapshot[] = [];
    for (const run of runs) {
      try {
        // Full scope drops runs on other storages of the same account.
        const snapshot = await this.getWorkflowRunSnapshot(run.id, scope);
        if (snapshot) {
          snapshots.push(snapshot);
        }
      } catch {
        // Orphaned/inconsistent run — skip rather than crash callers.
      }
    }
    return snapshots;
  }

  async listWorkflowRunActivity({ accountId, finishedSince, limit }: WorkflowRunActivityQuery): Promise<WorkflowRunActivity[]> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ payload: WorkflowRun; title: MediaTitle; season_number: number; connected_storage_id: string }>(
      workflowRunActivitySql(false), [accountId, finishedSince, limit],
    );
    return rows.map(row => ({ workflowRun: row.payload, title: row.title, seasonNumber: row.season_number,
      connectedStorageId: storageFromColumn(row.connected_storage_id) }));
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
    await this.withTransaction(async (client) => {
      const run = await this.selectOne<WorkflowRun>(
        client,
        "SELECT payload FROM workflow_runs WHERE id = $1",
        [workflowRunId],
      );
      if (!run) {
        return;
      }
      const previousPercent = run.progress?.percent ?? 0;
      await this.upsertWorkflowRun(client, {
        ...run,
        progress: { ...progress, percent: Math.max(previousPercent, progress.percent) },
      });
    });
  }

  async appendAgentStep(workflowRunId: string, step: AgentStep): Promise<void> {
    // Hot path: fires once per agent tool call, in parallel across runs. A single
    // autocommit INSERT on the pool — no BEGIN/COMMIT/connect overhead of a tx.
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO agent_steps (workflow_run_id, ordinal, payload) VALUES ($1, $2, $3::jsonb) " +
        "ON CONFLICT (workflow_run_id, ordinal) DO NOTHING",
      [workflowRunId, step.ordinal, json(step)],
    );
  }

  async listAgentSteps(workflowRunId: string, scopeArg: ScopeArg = undefined): Promise<AgentStep[]> {
    // Scope gate reads ONLY the run's two ownership columns — not the full snapshot
    // (season/title/episodes/...) the old getWorkflowRunSnapshot load pulled in.
    if (scopeArg !== undefined && !(await this.runMatchesScope(workflowRunId, scopeArg))) {
      return [];
    }
    return this.selectMany<AgentStep>(
      this.pool,
      "SELECT payload FROM agent_steps WHERE workflow_run_id = $1 ORDER BY ordinal",
      [workflowRunId],
    );
  }

  /** Lightweight (account, storage) visibility check for a run: reads just the two
   *  scope columns and applies the same scopeMatches predicate as everywhere else.
   *  Fail-closed — an unknown run is not visible to any scope. */
  private async runMatchesScope(workflowRunId: string, scopeArg: ScopeArg): Promise<boolean> {
    const scope = normalizeScope(scopeArg);
    await this.ensureSchema();
    const row = await this.pool.query(
      "SELECT account_id, connected_storage_id FROM workflow_runs WHERE id = $1",
      [workflowRunId],
    );
    const owner = row.rows[0];
    if (!owner) {
      return false;
    }
    const ownerAccount = (owner.account_id as string | undefined) ?? DEFAULT_ACCOUNT_ID;
    return scopeMatches(scope, ownerAccount, storageFromColumn(owner.connected_storage_id));
  }

  async clearAgentSteps(workflowRunId: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM agent_steps WHERE workflow_run_id = $1", [workflowRunId]);
  }

  async cancelQueuedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "cancelled" | "not_cancellable" }> {
    const scope = normalizeScope(scopeArg);
    return this.withTransaction(async (client) => {
      await this.ensureSchema();
      const row = await client.query(
        "SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = $1",
        [workflowRunId],
      );
      const run = (row.rows[0]?.payload as WorkflowRun | undefined) ?? null;
      const owner = (row.rows[0]?.account_id as string | undefined) ?? DEFAULT_ACCOUNT_ID;
      const ownerStorage = (row.rows[0]?.connected_storage_id as string | null | undefined) ?? null;
      if (
        !run ||
        owner !== scope.accountId ||
        (scope.connectedStorageId != null && ownerStorage !== scope.connectedStorageId) ||
        run.status !== "queued"
      ) {
        return { status: "not_cancellable" as const };
      }
      const seasonId = run.trackedSeasonId;
      // Tree model: the (season, drive) being torn down — never touch another drive.
      const storageValue = ownerStorage ?? UNSCOPED_STORAGE;
      // The run's own children.
      await client.query("DELETE FROM notifications WHERE workflow_run_id = $1", [workflowRunId]);
      await client.query("DELETE FROM transfer_attempts WHERE workflow_run_id = $1", [workflowRunId]);
      await client.query("DELETE FROM agent_decisions WHERE workflow_run_id = $1", [workflowRunId]);
      await client.query("DELETE FROM agent_steps WHERE workflow_run_id = $1", [workflowRunId]);
      await client.query("DELETE FROM resource_snapshots WHERE workflow_run_id = $1", [workflowRunId]);
      await client.query("DELETE FROM workflow_runs WHERE id = $1", [workflowRunId]);

      // Only an init run owns its season's tracking; a cancelled replace_request is
      // just removed, and any messages it held go back to pending.
      if (run.repair || !tearsDownTrackingOnCancel(run.kind)) {
        if (run.kind === "replace_request") {
          // The user cancelled: nothing of this work stays urgent, or the idle scan would
          // queue it again within seconds. It waits for the patrol (or 现在处理).
          const now = new Date().toISOString();
          await releaseUserMessagesWith(client, workflowRunId, now, false);
          const season = await client.query("SELECT media_title_id FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2", [
            seasonId,
            storageValue,
          ]);
          const titleKey = season.rows[0]?.media_title_id as string | undefined;
          if (titleKey !== undefined) {
            await clearUserMessagesUrgentWith(
              client,
              { accountId: owner, drive: userMessageDrive(ownerStorage === UNSCOPED_STORAGE ? null : ownerStorage), titleKey },
              now,
            );
          }
        }
        return { status: "cancelled" as const };
      }
      // Only tear down the tracking when no OTHER run on the SAME (season, drive)
      // still references it (a queued init is the sole run for its fresh season →
      // torn down, vanishing from the library; a re-queued run beside acquired
      // history is not). Scoped to this drive so another drive's tracking survives.
      const others = await client.query(
        "SELECT 1 FROM workflow_runs WHERE tracked_season_id = $1 AND connected_storage_id = $2 LIMIT 1",
        [seasonId, storageValue],
      );
      if (others.rowCount === 0) {
        await this.teardownSeasonScoped(client, seasonId, storageValue);
      }
      return { status: "cancelled" as const };
    });
  }

  /** Tear down one (season, drive): delete its episodes + tracked_seasons row, then
   *  delete the global media_titles row only when NO tracked_seasons reference that
   *  title anywhere (another drive tracking the same show must survive). Shared by
   *  cancelQueuedWorkflowRun and untrackTitle. */
  private async teardownSeasonScoped(
    client: PoolClient,
    seasonId: string,
    storageValue: string,
  ): Promise<void> {
    await client.query(
      "DELETE FROM episode_states WHERE tracked_season_id = $1 AND connected_storage_id = $2",
      [seasonId, storageValue],
    );
    const season = await this.selectOne<TrackedSeason>(
      client,
      "SELECT payload FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2",
      [seasonId, storageValue],
    );
    await client.query("DELETE FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2", [
      seasonId,
      storageValue,
    ]);
    if (season) {
      const siblingSeasons = await client.query(
        "SELECT 1 FROM tracked_seasons WHERE media_title_id = $1 LIMIT 1",
        [season.mediaTitleId],
      );
      if (siblingSeasons.rowCount === 0) {
        await client.query("DELETE FROM media_titles WHERE id = $1", [season.mediaTitleId]);
      }
    }
  }

  async untrackTitle(
    tmdbId: number,
    scope: WorkflowScope,
    mediaKind: "movie" | "tv",
    seasonNumber?: number,
  ): Promise<{ status: "untracked" | "not_found" | "in_flight"; removedSeasons: number }> {
    // Enumerate this drive's target seasons for the title (reuse scoped read).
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
    const targetSeasonIds = states.map((state) => state.season.id);
    const storageValue = scope.connectedStorageId ?? UNSCOPED_STORAGE;
    const workScope = {
      accountId: scope.accountId ?? DEFAULT_ACCOUNT_ID,
      drive: userMessageDrive(scope.connectedStorageId),
      titleKey: states[0]!.title.id,
    };

    return this.withTransaction(async (client) => {
      await this.ensureSchema();
      // First the lock a replace reservation takes: one reserved from states read before
      // this untrack has either committed (and is seen below → in_flight) or waits, then
      // finds the season gone (not_tracked) instead of tracking it again.
      await lockWorkflowTitle(client, workScope.accountId, scope.connectedStorageId, workScope.titleKey);
      // In-flight guard: a running run on any target season → refuse, delete nothing.
      // A staging_recovery is hidden and cannot be cancelled, so it does not count.
      const running = await client.query(
        "SELECT 1 FROM workflow_runs WHERE tracked_season_id = ANY($1) AND connected_storage_id = $2 " +
          "AND payload->>'status' = 'running' AND payload->>'kind' IS DISTINCT FROM 'staging_recovery' LIMIT 1",
        [targetSeasonIds, storageValue],
      );
      // …and a queued or running replace_request of the work, whichever season it is
      // recorded on: it covers every season tracked when it starts and writes a record for
      // each when it ends, so a season untracked in between would be tracked again. It stays
      // running until its last write (its terminal record comes after the season records and
      // the request bookkeeping), so once it has ended nothing of it is left to write.
      const replaceActive = (await this.selectWorkflowRunsForTitle(client, workScope.titleKey, workScope.accountId, storageValue)).some(
        (run) => run.kind === "replace_request" && isActiveWorkflowStatus(run.status),
      );
      if ((running.rowCount ?? 0) > 0 || replaceActive) {
        return { status: "in_flight" as const, removedSeasons: 0 };
      }
      // For each season: delete all run children + runs, then tear down the season.
      for (const seasonId of targetSeasonIds) {
        const runIdsSub =
          "(SELECT id FROM workflow_runs WHERE tracked_season_id = $1 AND connected_storage_id = $2)";
        await client.query(`DELETE FROM notifications WHERE workflow_run_id IN ${runIdsSub}`, [
          seasonId,
          storageValue,
        ]);
        await client.query(`DELETE FROM transfer_attempts WHERE workflow_run_id IN ${runIdsSub}`, [
          seasonId,
          storageValue,
        ]);
        await client.query(`DELETE FROM agent_decisions WHERE workflow_run_id IN ${runIdsSub}`, [
          seasonId,
          storageValue,
        ]);
        await client.query(`DELETE FROM agent_steps WHERE workflow_run_id IN ${runIdsSub}`, [
          seasonId,
          storageValue,
        ]);
        await client.query(`DELETE FROM resource_snapshots WHERE workflow_run_id IN ${runIdsSub}`, [
          seasonId,
          storageValue,
        ]);
        await client.query(
          "DELETE FROM workflow_runs WHERE tracked_season_id = $1 AND connected_storage_id = $2",
          [seasonId, storageValue],
        );
        await this.teardownSeasonScoped(client, seasonId, storageValue);
      }

      // Clean up this work's pending user-request state too, so it doesn't come
      // back to haunt a fresh (re-)track: a stale pending message just keeps
      // producing not_tracked queue attempts, and a stale pending_replacement
      // would revive an old replace request the moment the title is re-tracked.
      // episode_sources and rejected_resources stay — they're useful history if
      // the user re-tracks. Processing messages are untouched (a running run
      // already refused above; nothing here is mid-flight). Untracking the last
      // season still tracked on this drive, one season at a time, is the whole work.
      await lockUserMessageWork(client, workScope);
      const workGone =
        seasonNumber === undefined ||
        (await this.selectWorkflowRunsForTitle(client, workScope.titleKey, workScope.accountId, storageValue)).length === 0;
      if (workGone) {
        const now = new Date().toISOString();
        await client.query(
          "UPDATE user_messages SET status = 'withdrawn', updated_at = $1 WHERE account_id = $2 AND drive = $3 AND title_key = $4 AND status = 'pending'",
          [now, workScope.accountId, workScope.drive, workScope.titleKey],
        );
        await client.query(
          "DELETE FROM pending_replacements WHERE account_id = $1 AND drive = $2 AND title_key = $3",
          [workScope.accountId, workScope.drive, workScope.titleKey],
        );
      } else {
        const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}E%`;
        await client.query(
          "DELETE FROM pending_replacements WHERE account_id = $1 AND drive = $2 AND title_key = $3 AND episode LIKE $4",
          [workScope.accountId, workScope.drive, workScope.titleKey, seasonPrefix],
        );
      }

      return { status: "untracked" as const, removedSeasons: targetSeasonIds.length };
    });
  }

  async retryFailedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "retried" | "not_retriable" }> {
    const scope = normalizeScope(scopeArg);
    return this.withTransaction(async (client) => {
      await this.ensureSchema();
      const row = await client.query(
        "SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = $1",
        [workflowRunId],
      );
      const run = (row.rows[0]?.payload as WorkflowRun | undefined) ?? null;
      const owner = (row.rows[0]?.account_id as string | undefined) ?? DEFAULT_ACCOUNT_ID;
      const ownerStorage = (row.rows[0]?.connected_storage_id as string | null | undefined) ?? null;
      // A kind with no queue claimer can never leave `queued` — retrying it would
      // strand the run and re-block the season (see isQueueClaimableKind).
      // A hidden kind is claimable by the worker but must not be reachable here.
      if (
        !run ||
        owner !== scope.accountId ||
        (scope.connectedStorageId != null && ownerStorage !== scope.connectedStorageId) ||
        run.status !== "failed" ||
        !isQueueClaimableKind(run.kind) ||
        !isUserVisibleWorkflowKind(run.kind)
      ) {
        return { status: "not_retriable" as const };
      }
      // account_id / connected_storage_id are preserved on conflict by upsert.
      await this.upsertWorkflowRun(client, retriedWorkflowRun(run, new Date().toISOString()));
      return { status: "retried" as const };
    });
  }

  async confirmCompletedSeasonEnd({ season, accountId, connectedStorageId }: TrackedSeasonState): Promise<void> {
    if (season.status !== "completed") return;
    await this.ensureSchema();
    await this.pool.query(`UPDATE tracked_seasons SET payload = payload || '{"broadcastStatus":"ended"}'::jsonb
      WHERE id = $1 AND account_id = $2 AND connected_storage_id = $3 AND payload = $4::jsonb`,
      [season.id, accountId, connectedStorageId ?? UNSCOPED_STORAGE, json(season)]);
  }

  async getTrackedSeasonState(
    trackedSeasonId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<TrackedSeasonState | null> {
    const scope = normalizeScope(scopeArg);
    await this.ensureSchema();
    const result = await this.pool.query(
      `SELECT payload, connected_storage_id, MAX((payload->>'totalEpisodes')::int) OVER () AS max_total
       FROM tracked_seasons
       WHERE id = $1 AND account_id = $2 AND ($3::text IS NULL OR connected_storage_id = $3)
       ORDER BY (payload->>'latestAiredEpisode')::int DESC NULLS LAST, connected_storage_id COLLATE "C" LIMIT 1`,
      [trackedSeasonId, scope.accountId, scope.connectedStorageId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    const season = row.payload as TrackedSeason;
    // Hides rows the previous janitor wrote.
    if (isStagingJanitorId(season.id)) {
      return null;
    }
    const title = await this.requireTitle(this.pool, season);
    return {
      ...(row.max_total > season.totalEpisodes ? { maxTotalEpisodes: Number(row.max_total) } : {}),
      accountId: scope.accountId,
      connectedStorageId: storageFromColumn(row.connected_storage_id),
      title,
      season,
      episodes: await this.selectEpisodeStates(this.pool, season.id, (row.connected_storage_id as string | null) ?? UNSCOPED_STORAGE),
    };
  }

  async listPlaybackSeasons(scope: PlaybackSeasonScope): Promise<PlaybackSeason[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{ season: TrackedSeason; connected_storage_id: string; episodes: EpisodeState[] }>(`
      SELECT s.payload AS season, s.connected_storage_id, ${SEASON_EPISODES_SQL} AS episodes
      FROM tracked_seasons s JOIN media_titles t ON t.id = s.media_title_id
      WHERE s.account_id = $1 AND t.payload->>'tmdbId' = $2 AND t.payload->>'type' = $3
        AND s.id NOT LIKE 'staging-janitor%'
        AND ($4::text IS NULL OR s.payload->>'seasonNumber' = $4)`,
      [scope.accountId, scope.tmdbId, scope.mediaType, scope.seasonNumber ?? null]);
    return result.rows.filter(row => !isStagingJanitorId(row.season.id)).map(row => ({
      connectedStorageId: storageFromColumn(row.connected_storage_id),
      season: row.season,
      episodes: row.episodes.sort((a, b) => compareEpisodeCodes(a.episodeCode, b.episodeCode)),
    }));
  }

  async getTrackedArtwork(type: MediaType, tmdbId: number) {
    await this.ensureSchema();
    // 与原图片路径保持相同的作品类型和追踪范围，排除清理任务的临时记录。
    const { rows } = await this.pool.query<{ posterPath: string | null; backdropPath: string | null }>(`
      SELECT NULLIF(t.payload->>'posterPath', '') AS "posterPath", NULLIF(t.payload->>'backdropPath', '') AS "backdropPath"
      FROM media_titles t
      WHERE t.payload->>'type' = $1 AND t.payload->>'tmdbId' = $2
        AND EXISTS (
          SELECT 1 FROM tracked_seasons s
          WHERE s.media_title_id = t.id AND s.id NOT LIKE 'staging-janitor%'
        )
      ORDER BY NULLIF(t.payload->>'posterPath', '') IS NULL, NULLIF(t.payload->>'backdropPath', '') IS NULL, t.id COLLATE "C"
      LIMIT 1`, [type, String(tmdbId)]);
    return rows[0] ?? null;
  }

  async listTrackedSeasonStates(scopeArg?: ScopeArg): Promise<TrackedSeasonState[]> {
    return this.selectTrackedSeasonStates(normalizeScope(scopeArg));
  }

  async listAllTrackedSeasonStates(): Promise<TrackedSeasonState[]> {
    return this.selectTrackedSeasonStates();
  }

  private async selectTrackedSeasonStates(scope?: WorkflowScope): Promise<TrackedSeasonState[]> {
    await this.ensureSchema();
    // LEFT JOIN preserves requireTitle's error for a dangling season. Each row
    // is decoded independently, even when several drives share the same title.
    const { rows } = await this.pool.query<{
      account_id: string; connected_storage_id: string; title: MediaTitle | null; season: TrackedSeason; episodes: EpisodeState[];
    }>(`
      SELECT s.account_id, s.connected_storage_id, t.payload AS title, s.payload AS season, ${SEASON_EPISODES_SQL} AS episodes
      FROM tracked_seasons s LEFT JOIN media_titles t ON t.id = s.media_title_id
      WHERE s.id NOT LIKE 'staging-janitor%'
        ${scope ? "AND s.account_id = $1 AND ($2::text IS NULL OR s.connected_storage_id = $2)" : ""}`,
      scope ? [scope.accountId, scope.connectedStorageId] : []);
    return rows.filter(row => !isStagingJanitorId(row.season.id)).map(row => {
      const { title, season, episodes } = row;
      if (!title) {
        throw new Error(`Missing media title ${season.mediaTitleId} for tracked season ${season.id}`);
      }
      return {
        accountId: row.account_id ?? DEFAULT_ACCOUNT_ID,
        connectedStorageId: storageFromColumn(row.connected_storage_id),
        title, season,
        episodes: episodes.sort((a, b) => episodeNumberFromCode(a.episodeCode) - episodeNumberFromCode(b.episodeCode)),
      };
    }).sort(compareTrackedSeasonStates);
  }

  async listEpisodeStates(
    trackedSeasonId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<EpisodeState[]> {
    // Episodes carry their own connected_storage_id now; join the season on BOTH
    // (id, storage) so each episode attributes to its own drive's season row, then
    // gate the account (episode_states has no account column) and optional storage.
    const scope = normalizeScope(scopeArg);
    const episodes = await this.selectMany<EpisodeState>(
      this.pool,
      "SELECT e.payload AS payload FROM episode_states e " +
        "JOIN tracked_seasons ts ON e.tracked_season_id = ts.id AND e.connected_storage_id = ts.connected_storage_id " +
        "WHERE e.tracked_season_id = $1 AND ts.account_id = $2 " +
        "AND ($3::text IS NULL OR e.connected_storage_id = $3)",
      [trackedSeasonId, scope.accountId, scope.connectedStorageId],
    );
    return episodes.sort((a, b) => episodeNumberFromCode(a.episodeCode) - episodeNumberFromCode(b.episodeCode));
  }

  async hasSeasonCompletionNotification(trackedSeasonId: string, accountId: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.pool.query<{ found: boolean }>(
      "SELECT EXISTS(" +
        "SELECT 1 FROM notifications n JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
        "WHERE wr.tracked_season_id = $1 AND wr.account_id = $2 " +
        "AND n.payload->>'kind' = 'tracking_completed'" +
        ") AS found",
      [trackedSeasonId, accountId],
    );
    return result.rows[0]?.found === true;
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
    // ISO-8601 UTC timestamps sort lexicographically = chronologically, so a string
    // `>=` on payload->>'createdAt' is a correct (and indexable) recency cutoff.
    await this.ensureSchema();
    const res = await this.pool.query<{ payload: NotificationEvent; connected_storage_id: string | null }>(
      "SELECT n.payload AS payload, wr.connected_storage_id AS connected_storage_id FROM notifications n " +
        "JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
        "WHERE wr.account_id = $1 AND ($2::text IS NULL OR wr.connected_storage_id = $2) " +
        "AND ($3::text IS NULL OR (n.payload->>'createdAt') >= $3) " +
        "AND COALESCE(n.payload->>'kind', '') <> ALL($4::text[]) " +
        "AND ($5::text IS NULL OR wr.tracked_season_id = $5) " +
        "ORDER BY (n.payload->>'createdAt') DESC, n.id COLLATE \"C\" DESC LIMIT $6",
      [scope.accountId, scope.connectedStorageId, input?.since ?? null, HIDDEN_NOTIFICATION_KINDS,
        input?.trackedSeasonId ?? null, input?.limit ?? 100],
    );
    return res.rows.map((row) => {
      const sid = row.connected_storage_id && row.connected_storage_id !== UNSCOPED_STORAGE ? row.connected_storage_id : null;
      return {
        ...row.payload,
        ...(row.payload.connectedStorageId === undefined && sid ? { connectedStorageId: sid } : {}),
      };
    });
  }

  async listRecentNotificationsWithAccount(input?: {
    limit?: number;
    since?: string;
  }): Promise<Array<{ accountId: string; connectedStorageId: string | null; notification: NotificationEvent }>> {
    await this.ensureSchema();
    // since + ORDER BY + LIMIT all in SQL so a large history cannot force a full-table
    // pull into JS just to throw most rows away.
    const limit = input?.limit ?? 100;
    const result = await this.pool.query(
      "SELECT n.payload AS payload, wr.account_id AS account_id, wr.connected_storage_id AS connected_storage_id FROM notifications n " +
        "JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
        "WHERE ($1::text IS NULL OR (n.payload->>'createdAt') >= $1) " +
        "AND COALESCE(n.payload->>'kind', '') <> ALL($3::text[]) " +
        "ORDER BY (n.payload->>'createdAt') DESC LIMIT $2",
      [input?.since ?? null, limit, HIDDEN_NOTIFICATION_KINDS],
    );
    return result.rows.map((row) => {
      const rawStorage = (row.connected_storage_id as string | null | undefined) ?? null;
      return {
        accountId: (row.account_id as string | undefined) ?? DEFAULT_ACCOUNT_ID,
        // Collapse the internal sentinel back to null, same as loadWorkflowRunSnapshot:
        // callers must never observe UNSCOPED_STORAGE.
        connectedStorageId: rawStorage === UNSCOPED_STORAGE ? null : rawStorage,
        notification: row.payload as NotificationEvent,
      };
    });
  }

  async getSyncStateRecord(key: SyncStateKey): Promise<SyncStateRow | null> {
    await this.ensureSchema();
    return (await this.pool.query<SyncStateRow>(`${SYNC_STATE_SELECT} WHERE account_id = $1 AND coll = $2 AND logical_key = $3`,
      [key.accountId, key.coll, key.logicalKey])).rows[0] ?? null;
  }

  async listSyncStateRecords(accountId: string): Promise<SyncStateRow[]> {
    await this.ensureSchema();
    return (await this.pool.query<SyncStateRow>(`${SYNC_STATE_SELECT} WHERE account_id = $1 ORDER BY coll, logical_key`, [accountId])).rows;
  }

  async listSyncAcquisitionTickets(accountId: string): Promise<SyncStateRow[]> {
    await this.ensureSchema();
    return (await this.pool.query<SyncStateRow>(
      `${SYNC_STATE_SELECT} WHERE account_id = $1 AND coll = 'lease' AND logical_key LIKE 'acquire:%'`, [accountId])).rows;
  }

  async upsertSyncStateRecord(row: SyncStateWrite): Promise<boolean> {
    await this.ensureSchema();
    const { sql, values } = syncStateWriteStatement(row, false);
    return (await this.pool.query(sql, values)).rowCount === 1;
  }

  async markSyncStatePushed(input: SyncStateReceipt): Promise<boolean> {
    await this.ensureSchema();
    const guarded = input.expectedConfig !== undefined;
    const result = await this.pool.query("UPDATE sync_state SET remote_rev = $4, pushed_hash = $5 WHERE account_id = $1 AND coll = $2 AND logical_key = $3" +
      (guarded ? " AND local_hash = $5 AND EXISTS (SELECT 1 FROM account_settings WHERE account_id = $1 AND key = $6 AND value = $7)" : ""),
      [input.accountId, input.coll, input.logicalKey, input.remoteRev, input.pushedHash, ...(guarded ? [SYNC_LOCAL_CONFIG_KEY, input.expectedConfig] : [])]);
    return result.rowCount === 1;
  }

  async clearSyncState(accountId: string, replacementConfig?: string, guard?: SyncStateResetGuard): Promise<boolean> {
    await this.ensureSchema();
    return this.withTransaction(async client => {
      const upsert = "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
        "ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value";
      if (guard) {
        if (replacementConfig === undefined) throw new Error("Guarded sync reset needs a replacement config");
        const params = [accountId, SYNC_LOCAL_CONFIG_KEY, replacementConfig];
        const result = guard.expectedConfig === null
          ? await client.query("INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", params)
          : await client.query("UPDATE account_settings SET value = $3 WHERE account_id = $1 AND key = $2 AND value = $4", [...params, guard.expectedConfig]);
        if (result.rowCount !== 1) return false;
        for (const { key, value } of guard.settings ?? []) await client.query(upsert, [accountId, key, value]);
      } else if (replacementConfig !== undefined) await client.query(upsert, [accountId, SYNC_LOCAL_CONFIG_KEY, replacementConfig]);
      await client.query("DELETE FROM sync_state WHERE account_id = $1", [accountId]);
      return true;
    });
  }

  async readSyncLocalPresence(accountId: string) {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{ localLibrary: boolean; localDrives: boolean }>(SYNC_LOCAL_PRESENCE_SQL, [accountId]);
    return rows[0]!;
  }

  async readSyncProjection(accountId: string): Promise<SyncProjection> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const entries = [];
      for (const table of syncProjectionTables) entries.push([table, (await client.query(readSyncProjectionSql(table, "$1"), [accountId])).rows]);
      await client.query("COMMIT");
      return Object.fromEntries(entries) as SyncProjection;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async commitSyncProjection(batch: SyncProjectionCommit): Promise<SyncProjection | null> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const progressTargets = new Map<string, { ns: "movie" | "tv"; tmdbId: number; seasonNum: number; episodeNum: number }>();
      const preservedWriterKeys = new Set(batch.preservePlaybackWriterKeys ?? []);
      const titleLocks = new Map<string, "shared" | "exclusive">();
      for (const change of batch.changes) {
        if (change.table !== "playback_progress") continue;
        for (const row of [change.before, change.after]) {
          if (!row) continue;
          const ns: "movie" | "tv" = row.media_type === "movie" ? "movie" : "tv";
          const tmdbId = Math.trunc(Number(row.tmdb_id));
          const seasonNum = ns === "movie" ? 1 : Math.trunc(Number(row.season_number));
          const episodeNum = ns === "movie" ? 1 : Math.trunc(Number(row.episode_number));
          const writerTargetKey = JSON.stringify([batch.accountId, ns, tmdbId, seasonNum, episodeNum]);
          if (preservedWriterKeys.has(writerTargetKey)) continue;
          const tKey = playbackTitleLockKey(batch.accountId, ns, tmdbId);
          if (!titleLocks.has(tKey)) titleLocks.set(tKey, "shared");
          const iKey = playbackItemLockKey(batch.accountId, ns, tmdbId, seasonNum, episodeNum);
          progressTargets.set(iKey, { ns, tmdbId, seasonNum, episodeNum });
        }
      }
      if (progressTargets.size > 0) {
        await acquirePlaybackLocks(client, titleLocks, [...progressTargets.keys()]);
      }
      if (batch.guard) {
        const lease = await client.query(
          "SELECT 1 FROM account_settings WHERE account_id = $1 AND key = $2 AND value = $3 FOR SHARE",
          [batch.accountId, batch.guard.key, batch.guard.value],
        );
        if (lease.rowCount !== 1) {
          await client.query("ROLLBACK");
          return null;
        }
      }
      for (const table of syncProjectionTables) {
        const { rows } = await client.query(readSyncProjectionSql(table, "$1"), [batch.accountId]);
        if (JSON.stringify(rows) !== JSON.stringify(batch.expected[table])) {
          await client.query("ROLLBACK");
          return null;
        }
      }
      for (const state of batch.states) {
        const { sql, values } = syncStateWriteStatement(state, false);
        if ((await client.query(sql, values)).rowCount !== 1) {
          await client.query("ROLLBACK");
          return null;
        }
      }
      for (const change of batch.changes) for (const statement of syncProjectionStatements(change, false)) {
        const result = await client.query(statement.sql, statement.values);
        if (statement.guardEmpty && result.rows.length) {
          await client.query("ROLLBACK");
          return null;
        }
      }
      if (progressTargets.size > 0) {
        const now = new Date().toISOString();
        const sortedTargets = [...progressTargets.entries()].sort(([a], [b]) => a.localeCompare(b));
        for (const [, target] of sortedTargets) {
          await client.query(
            "UPDATE playback_writer_sessions SET retired = true, updated_at = $6 " +
              "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND season_number = $4 AND episode_number = $5 AND retired = false",
            [batch.accountId, target.ns, target.tmdbId, target.seasonNum, target.episodeNum, now],
          );
          await client.query(
            "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
              "VALUES ($1, $2, $3, $4, $5, 'web', '', 1, NULL, true, false, NULL, $6) " +
              "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
              "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = EXCLUDED.updated_at",
            [batch.accountId, target.ns, target.tmdbId, target.seasonNum, target.episodeNum, now],
          );
        }
      }
      const next = { ...batch.expected };
      // Parent changes can alter the visible children without an explicit write.
      if (batch.changes.length) for (const table of syncProjectionTables) {
        next[table] = (await client.query(readSyncProjectionSql(table, "$1"), [batch.accountId])).rows;
      }
      await client.query("COMMIT");
      return next;
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "40001") return null;
      throw error;
    } finally {
      client.release();
    }
  }

  async migrateCredentials(
    names: readonly string[],
    transform: (row: CredentialRow) => string | null,
    options?: { dryRun?: boolean },
  ) {
    await this.ensureSchema();
    const { rows } = await this.pool.query<CredentialRow>(credentialRowsSql(names.length, false), [...names]);
    for (const row of rows) {
      const next = transform(row);
      if (next === null || options?.dryRun) continue;
      const { sql, values } = credentialUpdate(row, next, false);
      await this.pool.query(sql, values);
    }
  }

  async getSetting(key: string): Promise<string | null> {
    await this.ensureSchema();
    const result = await this.pool.query("SELECT value FROM app_settings WHERE key = $1", [key]);
    return result.rows[0]?.value ?? null;
  }

  async setSetting(key: string, value: string, guard?: SettingRevision): Promise<void> {
    const revisionKey = patrolRevisionKey(key);
    if (guard) assertPatrolRevisionGuard(revisionKey, guard);
    await this.ensureSchema();
    const upsert = "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value";
    if (!revisionKey) {
      await this.pool.query(upsert, [key, value]);
      return;
    }
    await this.withTransaction(async client => {
      let result: { rowCount: number | null };
      if (!guard) {
        result = await client.query(upsert, [revisionKey, crypto.randomUUID()]);
      } else if (guard.expected === null) {
        result = await client.query(
          "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
          [revisionKey, guard.revision],
        );
      } else {
        result = await client.query(
          "UPDATE app_settings SET value = $2 WHERE key = $1 AND value = $3",
          [revisionKey, guard.revision, guard.expected],
        );
      }
      if (result.rowCount !== 1) throw new Error("setting_conflict");
      await client.query(upsert, [key, value]);
    });
  }

  async setSettingIfAbsent(key: string, value: string): Promise<string> {
    await this.ensureSchema();
    const revisionKey = patrolRevisionKey(key);
    return this.withTransaction(async (client) => {
      const inserted = await client.query(
        "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
        [key, value],
      );
      const row = await client.query<{ value: string }>(
        "SELECT value FROM app_settings WHERE key = $1 FOR UPDATE",
        [key],
      );
      const existing = row.rows[0]?.value;
      const wroteNew = (inserted.rowCount ?? 0) > 0;
      if (!wroteNew && existing && existing.trim().length > 0) {
        return existing;
      }
      if (!wroteNew) {
        await client.query(
          "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [key, value],
        );
      }
      if (revisionKey) {
        await client.query(
          "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [revisionKey, crypto.randomUUID()],
        );
      }
      return value;
    });
  }

  async deleteSetting(key: string): Promise<void> {
    await this.ensureSchema();
    const revisionKey = patrolRevisionKey(key);
    if (!revisionKey) {
      await this.pool.query("DELETE FROM app_settings WHERE key = $1", [key]);
      return;
    }
    await this.withTransaction(async (client) => {
      const result = await client.query("DELETE FROM app_settings WHERE key = $1", [key]);
      if ((result.rowCount ?? 0) > 0) {
        await client.query(
          "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [revisionKey, crypto.randomUUID()],
        );
      }
    });
  }

  async getAccountSetting(accountId: string, key: string): Promise<string | null> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2",
      [accountId, key],
    );
    return result.rows[0]?.value ?? null;
  }

  async setAccountSetting(accountId: string, key: string, value: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
        "ON CONFLICT (account_id, key) DO UPDATE SET value = EXCLUDED.value",
      [accountId, key, value],
    );
  }

  async setAccountSettingsBatch(
    accountId: string,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    await this.ensureSchema();
    await this.withTransaction(async (client) => {
      for (const entry of entries) {
        await client.query(
          "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
            "ON CONFLICT (account_id, key) DO UPDATE SET value = EXCLUDED.value",
          [accountId, entry.key, entry.value],
        );
      }
    });
  }

  async compareAndSetAccountSettingsBatch(
    accountId: string,
    guardKey: string,
    expectedValue: string | null,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean> {
    await this.ensureSchema();
    const guardEntry = entries.find((e) => e.key === guardKey);
    try {
      return await this.withTransaction(async (client) => {
        if (expectedValue === null) {
          if (guardEntry) {
            // Arbitrate absent-guard insert natively through the PRIMARY KEY (account_id, key)
            // constraint so ALL writers (setAccountSetting, compareAndSetAccountSetting, etc.) participate!
            const inserted = await client.query(
              "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
                "ON CONFLICT (account_id, key) DO NOTHING",
              [accountId, guardKey, guardEntry.value],
            );
            if (Number(inserted.rowCount ?? 0) !== 1) {
              return false;
            }
          } else {
            // Guard key is not being inserted in this batch: use PostgreSQL SERIALIZABLE isolation
            // so any concurrent insert of `guardKey` by any writer fails commit with 40001.
            await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
            const existing = await client.query<{ value: string }>(
              "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2",
              [accountId, guardKey],
            );
            if (existing.rows.length > 0) {
              return false;
            }
          }
        } else {
          const locked = await client.query<{ value: string }>(
            "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2 FOR UPDATE",
            [accountId, guardKey],
          );
          if (locked.rows.length === 0 || locked.rows[0]!.value !== expectedValue) {
            return false;
          }
        }
        for (const entry of entries) {
          if (expectedValue === null && guardEntry && entry.key === guardKey) {
            continue;
          }
          await client.query(
            "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
              "ON CONFLICT (account_id, key) DO UPDATE SET value = EXCLUDED.value",
            [accountId, entry.key, entry.value],
          );
        }
        return true;
      });
    } catch (err) {
      if (err && typeof err === "object" && (err as { code?: string }).code === "40001") {
        return false;
      }
      throw err;
    }
  }

  async compareAndSetAccountSettingsGuarded(
    accountId: string,
    guards: ReadonlyArray<{ key: string; expectedValue: string | null }>,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<boolean> {
    await this.ensureSchema();
    const hasAbsentGuard = guards.some((g) => g.expectedValue === null);
    try {
      return await this.withTransaction(async (client) => {
        if (hasAbsentGuard) {
          await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        }
        for (const guard of guards) {
          const query = guard.expectedValue === null
            ? "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2"
            : "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2 FOR UPDATE";
          const row = await client.query<{ value: string }>(query, [accountId, guard.key]);
          const current = row.rows[0]?.value ?? null;
          if (current !== guard.expectedValue) {
            return false;
          }
        }
        for (const entry of entries) {
          await client.query(
            "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
              "ON CONFLICT (account_id, key) DO UPDATE SET value = EXCLUDED.value",
            [accountId, entry.key, entry.value],
          );
        }
        return true;
      });
    } catch (err) {
      if (err && typeof err === "object" && (err as { code?: string }).code === "40001") {
        return false;
      }
      throw err;
    }
  }

  async pruneExpiredMuseToolCallSettings(accountId: string, nowMs: number): Promise<number> {
    await this.ensureSchema();
    const PAGE_SIZE = 100;
    const MAX_DELETES = 100;
    const escapedPrefix = MUSE_TOOL_CALL_SETTING_PREFIX.replace(/[\\%_]/g, "\\$&");
    const ctids: string[] = [];
    const xmins: string[] = [];
    const keys: string[] = [];
    const values: string[] = [];
    let cursor = "";
    while (keys.length < MAX_DELETES) {
      const res = await this.pool.query<{ row_ctid: string; row_xmin: string; key: string; value: string }>(
        "SELECT ctid::text AS row_ctid, xmin::text AS row_xmin, key, value FROM account_settings " +
          "WHERE account_id = $1 AND key LIKE $2 ESCAPE '\\' AND key > $3 ORDER BY key ASC LIMIT $4",
        [accountId, `${escapedPrefix}%`, cursor, PAGE_SIZE],
      );
      if (res.rows.length === 0) break;
      cursor = res.rows[res.rows.length - 1]!.key;
      for (const row of res.rows) {
        if (
          row.key.startsWith(MUSE_TOOL_CALL_SETTING_PREFIX) &&
          isPrunableMuseToolCallSetting(row.value, nowMs, row.key)
        ) {
          ctids.push(row.row_ctid);
          xmins.push(row.row_xmin);
          keys.push(row.key);
          values.push(row.value);
          if (keys.length >= MAX_DELETES) break;
        }
      }
      if (res.rows.length < PAGE_SIZE) break;
    }
    if (keys.length === 0) return 0;

    // Single bounded batch DELETE guarded by PostgreSQL MVCC tuple identity `(ctid, xmin)`
    // plus exact `(account_id, key, value)`, rejecting any concurrently replaced or recreated row.
    const del = await this.pool.query(
      "DELETE FROM account_settings AS a " +
        "USING unnest($2::tid[], $3::text[], $4::text[], $5::text[]) AS v(row_ctid, row_xmin, k, val) " +
        "WHERE a.ctid = v.row_ctid AND a.xmin::text = v.row_xmin " +
        "AND a.account_id = $1 AND a.key = v.k AND a.value = v.val",
      [accountId, ctids, xmins, keys, values],
    );
    return Number(del.rowCount ?? 0);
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
    await this.ensureSchema();
    if (expectedValue === null) {
      const res = await this.pool.query(
        "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
          "ON CONFLICT (account_id, key) DO NOTHING",
        [accountId, key, nextValue],
      );
      return Number(res.rowCount ?? 0) === 1;
    }
    const res = await this.pool.query(
      "UPDATE account_settings SET value = $1 WHERE account_id = $2 AND key = $3 AND value = $4 AND value IS DISTINCT FROM $1",
      [nextValue, accountId, key, expectedValue],
    );
    return Number(res.rowCount ?? 0) === 1;
  }

  async setAccountSettingIfAbsent(accountId: string, key: string, value: string): Promise<string> {
    await this.ensureSchema();
    return this.withTransaction(async (client) => {
      await client.query(
        "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) ON CONFLICT (account_id, key) DO NOTHING",
        [accountId, key, value],
      );
      const row = await client.query<{ value: string }>(
        "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2 FOR UPDATE",
        [accountId, key],
      );
      const existing = row.rows[0]?.value;
      if (existing && existing.trim().length > 0) {
        return existing;
      }
      await client.query(
        "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
          "ON CONFLICT (account_id, key) DO UPDATE SET value = EXCLUDED.value",
        [accountId, key, value],
      );
      return value;
    });
  }

  async findAccountBySetting(key: string, value: string, blindIndex?: string): Promise<Account | null> {
    await this.ensureSchema();
    const result = await this.pool.query<{
      id: string;
      username: string;
      password_hash: string;
      group_id: string | null;
      is_owner: boolean;
      created_at: string;
    }>(
      "SELECT a.id, a.username, a.password_hash, a.group_id, a.is_owner, a.created_at " +
        "FROM accounts a JOIN account_settings s ON s.account_id = a.id " +
        "WHERE s.key = $1 AND substr(s.value, 1, 64) IN (substr($2, 1, 64), $3) " +
        "AND (s.value = $2 OR substr(s.value, 1, 64) = $3) LIMIT 2",
      [key, value, blindIndex ?? null],
    );
    // Fail closed if duplicate setting values match multiple accounts.
    if (result.rows.length !== 1) return null;
    const row = result.rows[0]!;
    return {
      id: String(row.id),
      username: String(row.username),
      passwordHash: String(row.password_hash),
      groupId: row.group_id ?? null,
      isOwner: Boolean(row.is_owner),
      createdAt: String(row.created_at),
    };
  }

  async backfillConnectedStorageId(): Promise<number> {
    await this.ensureSchema();
    // Each account's earliest-created drive is its primary (root) workspace; pin
    // every legacy null-storage row to it. Accounts with no drive are skipped
    // (no matching row in the primary CTE). Idempotent: only null rows are touched.
    const primaryCte =
      "WITH primary_drive AS (" +
      "SELECT DISTINCT ON (account_id) account_id, id FROM connected_storages " +
      "ORDER BY account_id, created_at" +
      ") ";
    const ts = await this.pool.query(
      primaryCte +
        "UPDATE tracked_seasons t SET connected_storage_id = p.id FROM primary_drive p " +
        "WHERE t.account_id = p.account_id AND t.connected_storage_id IS NULL",
    );
    const wr = await this.pool.query(
      primaryCte +
        "UPDATE workflow_runs w SET connected_storage_id = p.id FROM primary_drive p " +
        "WHERE w.account_id = p.account_id AND w.connected_storage_id IS NULL",
    );
    return (ts.rowCount ?? 0) + (wr.rowCount ?? 0);
  }

  async listConnectedStorages(accountId: string): Promise<ConnectedStorage[]> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
        "FROM connected_storages WHERE account_id = $1 ORDER BY created_at",
      [accountId],
    );
    return result.rows.map((row) => connectedStorageFromRow(row));
  }

  async hasAnyConnectedStorage(): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.pool.query("SELECT 1 FROM connected_storages LIMIT 1");
    return result.rowCount !== null && result.rowCount > 0;
  }

  async upsertConnectedStorage(row: UpsertConnectedStorageInput): Promise<void> {
    await this.ensureSchema();
    // Refuse the multi-user unauthenticated sentinel — binds must never land on a ghost account.
    if (row.accountId === "acct_unauthenticated") {
      throw new Error("cannot bind storage to unauthenticated account");
    }
    // Instance-wide UNIQUE(provider, provider_uid) ownership: on conflict NEVER
    // reassign account_id, and only refresh the row when the SAME account owns it
    // (the WHERE makes a cross-account conflict a no-op — it can't steal or
    // overwrite another account's 网盘). The binding path rejects first; this is
    // the DB-level backstop.
    await this.pool.query(
      "INSERT INTO connected_storages " +
        "(id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, created_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11) " +
        "ON CONFLICT (provider, provider_uid) DO UPDATE SET " +
        "label = EXCLUDED.label, payload = EXCLUDED.payload, " +
        "root_cid = EXCLUDED.root_cid, movies_cid = EXCLUDED.movies_cid, tv_cid = EXCLUDED.tv_cid, anime_cid = EXCLUDED.anime_cid " +
        "WHERE connected_storages.account_id = EXCLUDED.account_id",
      [
        row.id,
        row.accountId,
        row.provider,
        row.providerUid,
        row.label ?? null,
        json(row.payload),
        row.rootCid ?? null,
        row.moviesCid ?? null,
        row.tvCid ?? null,
        row.animeCid ?? null,
        row.createdAt,
      ],
    );
  }

  async deleteConnectedStorage(accountId: string, storageId: string): Promise<void> {
    await this.ensureSchema();
    // Only the drive row (incl. its cookie) is removed. Tracking tables key on
    // (account_id, connected_storage_id) and have NO FK to connected_storages, so
    // their rows persist; re-binding the same drive (same cs_id) reconnects them.
    // account_id in the WHERE is fail-closed: can't delete another account's drive.
    await this.pool.query("DELETE FROM connected_storages WHERE id = $1 AND account_id = $2", [
      storageId,
      accountId,
    ]);
  }

  async tryUnbindConnectedStorage(
    accountId: string,
    storageId: string,
  ): Promise<
    | { ok: true; storage: ConnectedStorage }
    | { ok: false; reason: "active_runs" | "not_found" }
  > {
    return this.withTransaction(async (client) => {
      const locked = await client.query(
        "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
          "FROM connected_storages WHERE id = $1 AND account_id = $2 FOR UPDATE",
        [storageId, accountId],
      );
      if (locked.rows.length === 0) {
        return { ok: false as const, reason: "not_found" as const };
      }
      const active = await client.query(
        "SELECT 1 FROM workflow_runs " +
          "WHERE account_id = $1 AND connected_storage_id = $2 " +
          "AND payload->>'status' IN ('queued', 'running') " +
          "LIMIT 1",
        [accountId, storageId],
      );
      if (active.rows.length > 0) {
        return { ok: false as const, reason: "active_runs" as const };
      }
      const storage = connectedStorageFromRow(locked.rows[0] as Record<string, unknown>);
      const key = syncPortableDriveKey(storage.provider, storage.providerUid);
      if (key) await client.query(
        "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3) " +
        "ON CONFLICT (account_id, key) DO UPDATE SET value = (account_settings.value::jsonb || excluded.value::jsonb)::text",
        [accountId, SYNC_DRIVE_ALIASES_KEY, JSON.stringify({ [key]: storageId })],
      );
      await client.query("DELETE FROM connected_storages WHERE id = $1 AND account_id = $2", [storageId, accountId]);
      return { ok: true as const, storage };
    });
  }

  async findConnectedStorageByUid(
    provider: string,
    providerUid: string,
  ): Promise<ConnectedStorage | null> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
        "FROM connected_storages WHERE provider = $1 AND provider_uid = $2",
      [provider, providerUid],
    );
    const row = result.rows[0];
    return row ? connectedStorageFromRow(row) : null;
  }

  async setConnectedStorageStatus(
    storageId: string,
    status: "active" | "frozen",
    frozenReason: string | null,
    frozenAt: string | null,
  ): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "UPDATE connected_storages SET status = $2, frozen_reason = $3, frozen_at = $4 WHERE id = $1",
      [storageId, status, frozenReason, frozenAt],
    );
  }

  async createAccount(account: Account): Promise<void> {
    await this.ensureSchema();
    try {
      await this.pool.query(
        "INSERT INTO accounts (id, username, password_hash, group_id, is_owner, created_at) " +
          "VALUES ($1, $2, $3, $4, $5, $6)",
        [account.id, account.username, account.passwordHash, account.groupId, account.isOwner, account.createdAt],
      );
    } catch (error) {
      // 23505 = unique_violation (username UNIQUE).
      if (error && typeof error === "object" && (error as { code?: string }).code === "23505") {
        throw new DuplicateUsernameError(account.username);
      }
      throw error;
    }
  }

  async getAccountByUsername(username: string): Promise<Account | null> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts WHERE username = $1",
      [username],
    );
    const row = result.rows[0];
    return row ? accountFromRow(row) : null;
  }

  async getAccountById(id: string): Promise<Account | null> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? accountFromRow(row) : null;
  }

  async listAccounts(): Promise<Account[]> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts ORDER BY created_at",
    );
    return result.rows.map((row) => accountFromRow(row));
  }

  async setInitialPassword(accountId: string, hash: string): Promise<boolean> {
    return !!hash && this.updateBrowserAccess(accountId, { expectedHash: "", passwordHash: hash });
  }

  private sessionFromRow(row: Record<string, unknown>): Session {
    return {
      ...(row.remote_device ? { remoteDevice: String(row.remote_device) } : {}),
      ...(row.remote_origin ? { remoteOrigin: String(row.remote_origin) } : {}),
      ...(row.remote_entry === "opentunnel" || row.remote_entry === "proxy" || row.remote_entry === "lan" ? { remoteEntry: row.remote_entry } : {}),
      id: String(row.id),
      accountId: String(row.account_id),
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
    };
  }

  async listRemoteSessions(accountId: string, now: string): Promise<Session[]> {
    await this.ensureSchema();
    const result = await this.pool.query(
      `SELECT id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry
       FROM sessions WHERE account_id = $1 AND expires_at > $2 AND remote_device IS NOT NULL ORDER BY created_at DESC`,
      [accountId, now],
    );
    return result.rows.map(row => this.sessionFromRow(row));
  }

  async createSession(session: Session, expectedHash?: string): Promise<boolean> {
    await this.ensureSchema();
    // FOR SHARE serializes a successful insert with the password UPDATE. Its
    // following DELETE sees this insert even when the reset had to wait.
    const result = await this.pool.query(
      `INSERT INTO sessions (id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry)
       SELECT $1,$2,$3,$4,$5,$6,$7 WHERE $8::text IS NULL OR EXISTS (
         SELECT 1 FROM accounts WHERE id = $2 AND password_hash = $8 FOR SHARE)`,
      [session.id, session.accountId, session.expiresAt, session.createdAt, session.remoteDevice ?? null,
        session.remoteOrigin ?? null, session.remoteEntry ?? null, expectedHash ?? null],
    );
    return result.rowCount === 1;
  }

  async getSession(id: string): Promise<Session | null> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "SELECT id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry FROM sessions WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? this.sessionFromRow(row) : null;
  }

  async deleteSession(id: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM sessions WHERE id = $1", [id]);
  }

  async adoptDefaultAccount(input: { username: string; passwordHash: string }): Promise<void> {
    await this.ensureSchema();
    try {
      await this.pool.query("UPDATE accounts SET username = $1, password_hash = $2 WHERE id = $3", [
        input.username,
        input.passwordHash,
        DEFAULT_ACCOUNT_ID,
      ]);
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "23505") {
        throw new DuplicateUsernameError(input.username);
      }
      throw error;
    }
  }

  async setAccountPassword(accountId: string, passwordHash: string): Promise<void> {
    await this.updateBrowserAccess(accountId, { passwordHash });
  }

  async updateBrowserAccess(accountId: string, change: BrowserAccessChange): Promise<boolean> {
    const toggle = "requireLanAuth" in change;
    if (toggle && (accountId !== DEFAULT_ACCOUNT_ID || !change.expectedHash)) return false;
    return this.withTransaction(async client => {
      const updated = await client.query(
        "UPDATE accounts SET password_hash = COALESCE($1, password_hash) WHERE id = $2 AND ($3::text IS NULL OR password_hash = $3)",
        [toggle ? null : change.passwordHash, accountId, change.expectedHash ?? null]);
      if (!updated.rowCount) return false;
      if (toggle && change.requireLanAuth) {
        await client.query("INSERT INTO app_settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO UPDATE SET value = '1'", [LAN_AUTH_SETTING_KEY]);
      } else if (accountId === DEFAULT_ACCOUNT_ID && (toggle || !change.passwordHash)) {
        await client.query("DELETE FROM app_settings WHERE key = $1", [LAN_AUTH_SETTING_KEY]);
      }
      await client.query("DELETE FROM sessions WHERE account_id = $1 AND (NOT $2::boolean OR remote_entry = 'lan')", [accountId, toggle]);
      const s = change.replacement;
      if (s) await client.query(
        "INSERT INTO sessions (id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [s.id, accountId, s.expiresAt, s.createdAt, s.remoteDevice, s.remoteOrigin, s.remoteEntry]);
      return true;
    });
  }

  async deleteSessionsForAccount(accountId: string, exceptSessionId?: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM sessions WHERE account_id = $1 AND ($2::text IS NULL OR id <> $2)", [
      accountId,
      exceptSessionId ?? null,
    ]);
  }

  async upsertDriveSpaceCache(entry: DriveSpaceCacheEntry): Promise<void> {
    if (!Number.isFinite(entry.totalBytes) || !Number.isFinite(entry.usedBytes)) return;
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO drive_space_cache (storage_id, total_bytes, used_bytes, probed_at) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (storage_id) DO UPDATE SET total_bytes = EXCLUDED.total_bytes, used_bytes = EXCLUDED.used_bytes, probed_at = EXCLUDED.probed_at",
      [entry.storageId, Math.trunc(entry.totalBytes), Math.trunc(entry.usedBytes), entry.probedAt],
    );
  }

  async getDriveSpaceCache(storageId: string): Promise<DriveSpaceCacheEntry | null> {
    await this.ensureSchema();
    const result = await this.pool.query<{
      storage_id: string;
      total_bytes: string | number;
      used_bytes: string | number;
      probed_at: string;
    }>("SELECT storage_id, total_bytes, used_bytes, probed_at FROM drive_space_cache WHERE storage_id = $1", [
      storageId,
    ]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      storageId: String(row.storage_id),
      totalBytes: Number(row.total_bytes),
      usedBytes: Number(row.used_bytes),
      probedAt: String(row.probed_at),
    };
  }

  async upsertEpisodeCopies(copies: readonly EpisodeCopy[]): Promise<void> {
    if (copies.length === 0) return;
    await this.ensureSchema();
    await this.withTransaction(async (client) => {
      for (const copy of copies) {
        const explicitStatus = copy.fileStatus ?? null;
        const explicitVerifiedAt = copy.verifiedAt ?? null;
        await client.query(
          "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
            "VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, COALESCE($9::text, 'present'), $10::text, $11::jsonb, $12::text) " +
            "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET " +
            // Unknown facts (no file ids, no size, no quality) never erase known ones.
            "file_ids = CASE WHEN jsonb_array_length(EXCLUDED.file_ids) > 0 THEN EXCLUDED.file_ids ELSE episode_copies.file_ids END, " +
            "subtitle_files = CASE WHEN jsonb_array_length(EXCLUDED.file_ids) > 0 AND episode_copies.file_ids <> EXCLUDED.file_ids THEN EXCLUDED.subtitle_files WHEN jsonb_array_length(EXCLUDED.subtitle_files) > 0 THEN EXCLUDED.subtitle_files ELSE episode_copies.subtitle_files END, " +
            "binding_source = CASE WHEN jsonb_array_length(EXCLUDED.file_ids) > 0 AND episode_copies.file_ids <> EXCLUDED.file_ids THEN EXCLUDED.binding_source ELSE COALESCE(EXCLUDED.binding_source, episode_copies.binding_source) END, " +
            "size_bytes = COALESCE(EXCLUDED.size_bytes, episode_copies.size_bytes), " +
            "quality = CASE WHEN episode_copies.run_id = 'virtual_emby_backfill' THEN EXCLUDED.quality " +
            "WHEN jsonb_array_length(episode_copies.file_ids) > 0 AND jsonb_array_length(EXCLUDED.file_ids) > 0 AND episode_copies.file_ids <> EXCLUDED.file_ids THEN EXCLUDED.quality ELSE COALESCE(EXCLUDED.quality, episode_copies.quality) END, " +
            "run_id = EXCLUDED.run_id, recorded_at = EXCLUDED.recorded_at, " +
            // Preserve existing missing_on_drive tombstone when an inventory refresh omits fileStatus
            // for the same physical fileIds; reset only when explicit or when genuinely new fileIds land.
            "file_status = CASE " +
            "  WHEN $9::text IS NOT NULL THEN $9::text " +
            "  WHEN jsonb_array_length(EXCLUDED.file_ids) = 0 OR episode_copies.file_ids = EXCLUDED.file_ids THEN episode_copies.file_status " +
            "  ELSE 'present' END, " +
            "verified_at = CASE " +
            "  WHEN $10::text IS NOT NULL THEN $10::text " +
            "  WHEN $9::text IS NOT NULL THEN NULL " +
            "  WHEN jsonb_array_length(EXCLUDED.file_ids) = 0 OR episode_copies.file_ids = EXCLUDED.file_ids THEN episode_copies.verified_at " +
            "  ELSE NULL END",
          [
            copy.trackedSeasonId,
            copy.episodeCode,
            copy.storageId,
            JSON.stringify(copy.fileIds),
            copy.sizeBytes !== null && Number.isFinite(copy.sizeBytes) ? Math.trunc(copy.sizeBytes) : null,
            copy.quality,
            copy.runId,
            copy.recordedAt,
            explicitStatus,
            explicitVerifiedAt,
            JSON.stringify(copy.subtitleFiles ?? []),
            copy.bindingSource ?? null,
          ],
        );
      }
    });
  }

  async upsertIndexedEpisodeCopies(copies: readonly EpisodeCopy[]): Promise<number> {
    if (copies.length === 0) return 0;
    await this.ensureSchema();
    let changed = 0;
    await this.withTransaction(async (client) => {
      for (const copy of copies) {
        const res = await client.query(
          "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
            "VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, COALESCE($9::text, 'present'), $10::text, $11::jsonb, $12::text) " +
            "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET file_ids = EXCLUDED.file_ids, size_bytes = COALESCE(EXCLUDED.size_bytes, episode_copies.size_bytes), quality = CASE WHEN episode_copies.run_id = 'virtual_emby_backfill' THEN EXCLUDED.quality ELSE COALESCE(EXCLUDED.quality, episode_copies.quality) END, subtitle_files = EXCLUDED.subtitle_files, binding_source = EXCLUDED.binding_source, run_id = EXCLUDED.run_id, recorded_at = EXCLUDED.recorded_at, verified_at = EXCLUDED.verified_at " +
            "WHERE episode_copies.file_status = 'present' AND jsonb_array_length(episode_copies.file_ids) = 0",
          [copy.trackedSeasonId, copy.episodeCode, copy.storageId, JSON.stringify(copy.fileIds), copy.sizeBytes, copy.quality, copy.runId, copy.recordedAt, copy.fileStatus ?? null, copy.verifiedAt ?? null, JSON.stringify(copy.subtitleFiles ?? []), copy.bindingSource ?? null],
        );
        changed += Number(res.rowCount ?? 0);
      }
    });
    return changed;
  }

  async insertEpisodeCopiesIfAbsent(copies: readonly EpisodeCopy[]): Promise<number> {
    if (copies.length === 0) return 0;
    await this.ensureSchema();
    let inserted = 0;
    await this.withTransaction(async (client) => {
      for (const copy of copies) {
        const res = await client.query(
          "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
            "VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, COALESCE($9::text, 'present'), $10::text, $11::jsonb, $12::text) " +
            "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO NOTHING",
          [
            copy.trackedSeasonId,
            copy.episodeCode,
            copy.storageId,
            JSON.stringify(copy.fileIds),
            copy.sizeBytes !== null && Number.isFinite(copy.sizeBytes) ? Math.trunc(copy.sizeBytes) : null,
            copy.quality,
            copy.runId,
            copy.recordedAt,
            copy.fileStatus ?? null,
            copy.verifiedAt ?? null,
            JSON.stringify(copy.subtitleFiles ?? []),
            copy.bindingSource ?? null,
          ],
        );
        inserted += Number(res.rowCount ?? 0);
      }
    });
    return inserted;
  }

  async markEpisodeCopyFileMissing(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileId: string;
    verifiedAt: string;
  }): Promise<boolean> {
    await this.ensureSchema();
    let changed = false;
    await this.withTransaction(async (client) => {
      const params = [input.trackedSeasonId, input.episodeCode, input.storageId];
      const state = await client.query<{payload: EpisodeState}>(
        "SELECT payload FROM episode_states WHERE tracked_season_id=$1 AND episode_code=$2 AND connected_storage_id=$3 FOR SHARE", params);
      const { rows } = await client.query<Pick<EpisodeCopy, "fileIds" | "fileStatus" | "verifiedAt" | "bindingSource">>(
        'SELECT file_ids AS "fileIds", file_status AS "fileStatus", verified_at AS "verifiedAt", binding_source AS "bindingSource" FROM episode_copies ' +
        "WHERE tracked_season_id=$1 AND episode_code=$2 AND storage_id=$3 FOR UPDATE", params);
      const next = pruneMissingFile(rows[0], state.rows[0]?.payload, input.fileId);
      if (!next) return;
      changed = true;
      const values = [...params, JSON.stringify(next.fileIds), next.fileStatus, input.verifiedAt];
      if (rows.length) {
        await client.query("UPDATE episode_copies SET file_ids=$4::jsonb,file_status=$5,verified_at=$6 " +
          "WHERE tracked_season_id=$1 AND episode_code=$2 AND storage_id=$3", values);
      } else {
        // A new acquisition may have won the race to create this row.
        await client.query("INSERT INTO episode_copies (tracked_season_id,episode_code,storage_id,file_ids,file_status,verified_at,recorded_at,run_id) " +
          "VALUES ($1,$2,$3,$4::jsonb,$5,$6,$6,'') ON CONFLICT DO NOTHING", values);
      }
    });
    return changed;
  }

  async verifyCopyStatus(expected: EpisodeCopy, status: EpisodeCopyFileStatus, verifiedAt: string, nextFileIds?: readonly string[]): Promise<boolean> {
    await this.ensureSchema();
    const updated = nextFileIds?.length
      ? await this.pool.query(
          "UPDATE episode_copies SET file_status=$1, verified_at=$2, file_ids=$11::jsonb WHERE tracked_season_id=$3 AND episode_code=$4 AND storage_id=$5 " +
          "AND file_ids=$6::jsonb AND run_id=$7 AND recorded_at=$8 AND file_status=$9 AND verified_at IS NOT DISTINCT FROM $10",
          [status, verifiedAt, expected.trackedSeasonId, expected.episodeCode, expected.storageId, JSON.stringify(expected.fileIds),
            expected.runId, expected.recordedAt, expected.fileStatus ?? "present", expected.verifiedAt ?? null, JSON.stringify([...nextFileIds])],
        )
      : await this.pool.query(
          "UPDATE episode_copies SET file_status=$1, verified_at=$2 WHERE tracked_season_id=$3 AND episode_code=$4 AND storage_id=$5 " +
          "AND file_ids=$6::jsonb AND run_id=$7 AND recorded_at=$8 AND file_status=$9 AND verified_at IS NOT DISTINCT FROM $10",
          [status, verifiedAt, expected.trackedSeasonId, expected.episodeCode, expected.storageId, JSON.stringify(expected.fileIds),
            expected.runId, expected.recordedAt, expected.fileStatus ?? "present", expected.verifiedAt ?? null],
        );
    return updated.rowCount === 1;
  }

  async setEpisodeCopyFileStatus(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileStatus: EpisodeCopyFileStatus;
    verifiedAt: string;
  }): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at) " +
        "VALUES ($1, $2, $3, '[]'::jsonb, NULL, NULL, '', $4, $5, $6) " +
        "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET " +
        "file_status = EXCLUDED.file_status, verified_at = EXCLUDED.verified_at",
      [
        input.trackedSeasonId,
        input.episodeCode,
        input.storageId,
        input.verifiedAt,
        input.fileStatus,
        input.verifiedAt,
      ],
    );
  }

  async listEpisodeCopies(trackedSeasonId: string): Promise<EpisodeCopy[]> {
    await this.ensureSchema();
    const result = await this.pool.query<PgEpisodeCopyRow>(
      "SELECT tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source " +
        "FROM episode_copies WHERE tracked_season_id = $1 ORDER BY episode_code, storage_id",
      [trackedSeasonId],
    );
    return result.rows.map((row) => mapPgEpisodeCopyRow(row));
  }

  async listEpisodeCopiesForSeasons(trackedSeasonIds: readonly string[]): Promise<EpisodeCopy[]> {
    if (trackedSeasonIds.length === 0) return [];
    await this.ensureSchema();
    const result = await this.pool.query<PgEpisodeCopyRow>(
      "SELECT tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source " +
        "FROM episode_copies WHERE tracked_season_id = ANY($1::text[]) ORDER BY tracked_season_id, episode_code, storage_id",
      [[...trackedSeasonIds]],
    );
    return result.rows.map((row) => mapPgEpisodeCopyRow(row));
  }

  async upsertPlaybackProgress(entry: PlaybackProgress): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) " +
        "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
        "position_ticks = EXCLUDED.position_ticks, duration_ticks = EXCLUDED.duration_ticks, " +
        "played = EXCLUDED.played, play_count = EXCLUDED.play_count, last_played_at = EXCLUDED.last_played_at, reset_at = " +
        "CASE WHEN $12::boolean THEN EXCLUDED.reset_at ELSE playback_progress.reset_at END",
      [
        entry.accountId,
        Math.trunc(entry.tmdbId),
        entry.mediaType,
        Math.trunc(entry.seasonNumber),
        Math.trunc(entry.episodeNumber),
        Math.max(0, Math.trunc(entry.positionTicks)),
        Math.max(0, Math.trunc(entry.durationTicks)),
        Boolean(entry.played),
        Math.max(0, Math.trunc(entry.playCount)),
        entry.lastPlayedAt,
        entry.resetAt ?? null,
        entry.resetAt !== undefined,
      ],
    );
  }

  async commitPlaybackReport(report: PlaybackReportWriteInput): Promise<PlaybackReportResult> {
    await this.ensureSchema();
    const wkey = normalizePlaybackWriterKey(report.item);
    const session = playbackReportSessionId(report);
    return this.withTransaction(async (client) => {
      // Lock/serialize writer state per canonical item key even before the first row exists.
      // Shared title lock + exclusive item lock avoids deadlocks with title-level invalidation and sync projection.
      const titleKey = playbackTitleLockKey(wkey.accountId, wkey.mediaNamespace, wkey.tmdbId);
      const itemKey = playbackItemLockKey(wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber);
      await acquirePlaybackLocks(client, new Map([[titleKey, "shared"]]), [itemKey]);
      const writerRes = await client.query<{
        account_id: string; media_namespace: "movie" | "tv"; tmdb_id: number; season_number: number; episode_number: number;
        source: "web" | "emby"; session_id: string; generation: string | number; last_order: string | number | null;
        terminal: boolean; resumed: boolean; last_receipt_json: string | null; updated_at: string;
      }>(
        "SELECT account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at " +
          "FROM playback_writers WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND season_number = $4 AND episode_number = $5 FOR UPDATE",
        [wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber],
      );
      const wRow = writerRes.rows[0];
      const writer: PlaybackWriterRecord | null = wRow
        ? {
            accountId: wRow.account_id,
            mediaNamespace: wRow.media_namespace,
            tmdbId: Number(wRow.tmdb_id),
            seasonNumber: Number(wRow.season_number),
            episodeNumber: Number(wRow.episode_number),
            source: wRow.source,
            sessionId: wRow.session_id,
            generation: Number(wRow.generation),
            lastOrder: wRow.last_order === null ? null : Number(wRow.last_order),
            terminal: Boolean(wRow.terminal),
            resumed: Boolean(wRow.resumed),
            lastReceiptJson: wRow.last_receipt_json,
            updatedAt: wRow.updated_at,
          }
        : null;
      let sessionState: PlaybackWriterSessionRecord | null = null;
      if (session !== undefined) {
        const sRes = await client.query<{
          account_id: string; media_namespace: "movie" | "tv"; tmdb_id: number; season_number: number; episode_number: number;
          source: "web" | "emby"; session_id: string; generation: string | number; last_order: string | number | null;
          terminal: boolean; resumed: boolean; retired: boolean; updated_at: string;
        }>(
          "SELECT account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, retired, updated_at " +
            "FROM playback_writer_sessions WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND season_number = $4 AND episode_number = $5 AND source = $6 AND session_id = $7 FOR UPDATE",
          [wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber, report.source, session],
        );
        const sRow = sRes.rows[0];
        if (sRow) {
          sessionState = {
            accountId: sRow.account_id,
            mediaNamespace: sRow.media_namespace,
            tmdbId: Number(sRow.tmdb_id),
            seasonNumber: Number(sRow.season_number),
            episodeNumber: Number(sRow.episode_number),
            source: sRow.source,
            sessionId: sRow.session_id,
            generation: Number(sRow.generation),
            lastOrder: sRow.last_order === null ? null : Number(sRow.last_order),
            terminal: Boolean(sRow.terminal),
            resumed: Boolean(sRow.resumed),
            retired: Boolean(sRow.retired),
            updatedAt: sRow.updated_at,
          };
        }
      }
      const pRes = await client.query<PgPlaybackProgressRow>(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          "FROM playback_progress WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $3 AND season_number = $4 AND episode_number = $5 FOR UPDATE",
        [report.item.accountId, wkey.tmdbId, report.item.mediaType, wkey.seasonNumber, wkey.episodeNumber],
      );
      const existing = pRes.rows[0] ? mapPgPlaybackProgressRow(pRes.rows[0]) : null;
      const decision = evaluatePlaybackReportDecision({ report, existing, writer, sessionState });
      if (decision.upsertRow) {
        const entry = decision.upsertRow;
        await client.query(
          "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
            "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) " +
            "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
            "position_ticks = EXCLUDED.position_ticks, duration_ticks = EXCLUDED.duration_ticks, " +
            "played = EXCLUDED.played, play_count = EXCLUDED.play_count, last_played_at = EXCLUDED.last_played_at, reset_at = " +
            "CASE WHEN $12::boolean THEN EXCLUDED.reset_at ELSE playback_progress.reset_at END",
          [
            entry.accountId,
            Math.trunc(entry.tmdbId),
            entry.mediaType,
            Math.trunc(entry.seasonNumber),
            Math.trunc(entry.episodeNumber),
            Math.max(0, Math.trunc(entry.positionTicks)),
            Math.max(0, Math.trunc(entry.durationTicks)),
            Boolean(entry.played),
            Math.max(0, Math.trunc(entry.playCount)),
            entry.lastPlayedAt,
            entry.resetAt ?? null,
            entry.resetAt !== undefined,
          ],
        );
      }
      if (decision.retirePendingSessions) {
        await client.query(
          "UPDATE playback_writer_sessions SET retired = true, updated_at = $6 " +
            "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND season_number = $4 AND episode_number = $5 " +
            "AND retired = false AND generation = 0",
          [
            wkey.accountId,
            wkey.mediaNamespace,
            wkey.tmdbId,
            wkey.seasonNumber,
            wkey.episodeNumber,
            report.now,
          ],
        );
      }
      for (const s of [decision.retiredSession, decision.nextSession]) {
        if (!s) continue;
        await client.query(
          "INSERT INTO playback_writer_sessions (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, retired, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id) DO UPDATE SET " +
            "generation = EXCLUDED.generation, last_order = EXCLUDED.last_order, terminal = EXCLUDED.terminal, resumed = EXCLUDED.resumed, retired = EXCLUDED.retired, updated_at = EXCLUDED.updated_at",
          [s.accountId, s.mediaNamespace, s.tmdbId, s.seasonNumber, s.episodeNumber, s.source, s.sessionId, s.generation, s.lastOrder, s.terminal, s.resumed, s.retired, s.updatedAt],
        );
      }
      if (decision.nextWriter) {
        const w = decision.nextWriter;
        await client.query(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "source = EXCLUDED.source, session_id = EXCLUDED.session_id, generation = EXCLUDED.generation, last_order = EXCLUDED.last_order, " +
            "terminal = EXCLUDED.terminal, resumed = EXCLUDED.resumed, last_receipt_json = EXCLUDED.last_receipt_json, updated_at = EXCLUDED.updated_at",
          [w.accountId, w.mediaNamespace, w.tmdbId, w.seasonNumber, w.episodeNumber, w.source, w.sessionId, w.generation, w.lastOrder, w.terminal, w.resumed, w.lastReceiptJson, w.updatedAt],
        );
      }
      return decision.result;
    });
  }

  async invalidatePlaybackWriters(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    seasonNumber?: number;
    episodeNumber?: number;
    now: string;
  }): Promise<void> {
    await this.ensureSchema();
    const isMovie = input.mediaType === "movie";
    const ns: "movie" | "tv" = isMovie ? "movie" : "tv";
    const tmdbId = Math.trunc(input.tmdbId);
    const sNum = isMovie ? 1 : input.seasonNumber === undefined ? undefined : Math.trunc(input.seasonNumber);
    const eNum = isMovie ? 1 : input.episodeNumber === undefined ? undefined : Math.trunc(input.episodeNumber);
    const hasExactItem = sNum !== undefined && eNum !== undefined;
    const titleKey = playbackTitleLockKey(input.accountId, ns, tmdbId);
    const clauses = ["account_id = $1", "media_namespace = $2", "tmdb_id = $3"];
    const filterParams: Array<string | number> = [input.accountId, ns, tmdbId];
    if (sNum !== undefined) {
      filterParams.push(sNum);
      clauses.push(`season_number = $${filterParams.length}`);
    }
    if (eNum !== undefined) {
      filterParams.push(eNum);
      clauses.push(`episode_number = $${filterParams.length}`);
    }
    const whereSql = clauses.join(" AND ");
    const nowParam = `$${filterParams.length + 1}`;
    await this.withTransaction(async (client) => {
      if (hasExactItem) {
        const itemKey = playbackItemLockKey(input.accountId, ns, tmdbId, sNum, eNum);
        await acquirePlaybackLocks(client, new Map([[titleKey, "shared"]]), [itemKey]);
        await client.query(
          `UPDATE playback_writer_sessions SET retired = true, updated_at = ${nowParam} WHERE ${whereSql} AND retired = false`,
          [...filterParams, input.now],
        );
        await client.query(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, 'web', '', 1, NULL, true, false, NULL, $6) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = EXCLUDED.updated_at",
          [input.accountId, ns, tmdbId, sNum, eNum, input.now],
        );
      } else {
        await acquirePlaybackLocks(client, new Map([[titleKey, "exclusive"]]), []);
        await client.query(
          `UPDATE playback_writer_sessions SET retired = true, updated_at = ${nowParam} WHERE ${whereSql} AND retired = false`,
          [...filterParams, input.now],
        );
        await client.query(
          `UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = ${nowParam} WHERE ${whereSql}`,
          [...filterParams, input.now],
        );
      }
    });
  }

  async markPlaybackEpisodes(input: PlaybackEpisodeMark): Promise<void> {
    input.signal?.throwIfAborted();
    const targets = distinctPlaybackEpisodes(input.targets);
    const { accountId, tmdbId, mediaType, source, played, now } = input;
    if (!targets.length) return;
    await this.ensureSchema();
    await this.withTransaction(async (client) => {
      const titleKey = playbackTitleLockKey(accountId, "tv", tmdbId);
      await acquirePlaybackLocks(client, new Map([[titleKey, "exclusive"]]), []);
      input.signal?.throwIfAborted();
      // Zip the arrays so a sparse selection cannot turn into a season × episode cross product.
      const params = [accountId, tmdbId, targets.map(t => t.seasonNumber), targets.map(t => t.episodeNumber), now];
      const selected = "unnest($3::int[], $4::int[]) AS selected(season, episode)";
      if (played) {
        await client.query(`
          INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number,
            position_ticks, duration_ticks, played, play_count, last_played_at)
          SELECT $1, $2, $6, season, episode, 0, 0, true, 1, $5 FROM ${selected}
          ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET
            position_ticks = 0, played = true, last_played_at = excluded.last_played_at,
            play_count = playback_progress.play_count + CASE WHEN playback_progress.played THEN 0 ELSE 1 END`,
          [...params, mediaType]);
      } else {
        await client.query(`
          UPDATE playback_progress SET position_ticks = 0, played = false, last_played_at = $5 FROM ${selected}
          WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $6 AND season_number = season AND episode_number = episode
            AND (played OR position_ticks <> 0 OR last_played_at <> '')`, [...params, mediaType]);
      }
      await client.query(`
        UPDATE playback_writer_sessions SET retired = true, updated_at = $5 FROM ${selected}
        WHERE account_id = $1 AND media_namespace = 'tv' AND tmdb_id = $2
          AND season_number = season AND episode_number = episode AND NOT retired
          AND (session_id <> '' OR generation = 0)`, params);
      await client.query(`
        INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number,
          source, session_id, generation, terminal, resumed, updated_at)
        SELECT $1, 'tv', $2, season, episode, $6, '', 1, true, false, $5 FROM ${selected}
        ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET
          source = excluded.source, session_id = '', generation = playback_writers.generation + 1, last_order = NULL,
          terminal = true, resumed = false, last_receipt_json = NULL, updated_at = excluded.updated_at`,
        [...params, source]);
      input.signal?.throwIfAborted();
    });
  }

  async markTitlePlaybackProgress(input: {
    accountId: string;
    mediaType: MediaType;
    tmdbId: number;
    played: boolean;
    targets?: ReadonlyArray<{ seasonNumber: number; episodeNumber: number }>;
    now: string;
  }): Promise<{ changed: boolean }> {
    await this.ensureSchema();
    const tmdbId = Math.trunc(input.tmdbId);
    const isMovie = input.mediaType === "movie";
    const ns: "movie" | "tv" = isMovie ? "movie" : "tv";
    const titleKey = playbackTitleLockKey(input.accountId, ns, tmdbId);
    let changed = false;
    await this.withTransaction(async (client) => {
      await acquirePlaybackLocks(client, new Map([[titleKey, "exclusive"]]), []);
      const existingRes = await client.query<PgPlaybackProgressRow>(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          `FROM playback_progress WHERE account_id = $1 AND tmdb_id = $2 AND ${isMovie ? "media_type = 'movie'" : "media_type != 'movie'"} FOR UPDATE`,
        [input.accountId, tmdbId],
      );
      const existingRows = existingRes.rows.map(mapPgPlaybackProgressRow);

      if (!input.played) {
        for (const row of existingRows) {
          if (!row.played && row.positionTicks === 0 && !row.lastPlayedAt) continue;
          changed = true;
          await client.query(
            "UPDATE playback_progress SET position_ticks = 0, played = false, last_played_at = $6 " +
              "WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $3 AND season_number = $4 AND episode_number = $5",
            [input.accountId, tmdbId, row.mediaType, row.seasonNumber, row.episodeNumber, input.now],
          );
        }
        await client.query(
          "UPDATE playback_writer_sessions SET retired = true, updated_at = $4 " +
            "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND retired = false",
          [input.accountId, ns, tmdbId, input.now],
        );
        await client.query(
          "UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = $4 " +
            "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3",
          [input.accountId, ns, tmdbId, input.now],
        );
        return;
      }

      const targets = isMovie
        ? [{ seasonNumber: 1, episodeNumber: 1 }]
        : input.targets && input.targets.length > 0
          ? input.targets
          : [{ seasonNumber: 1, episodeNumber: 1 }];
      const existingMap = new Map(existingRows.map((r) => [`${r.seasonNumber}:${r.episodeNumber}`, r]));
      const touched = new Set<string>();
      for (const t of targets) {
        const sNum = Math.trunc(t.seasonNumber);
        const eNum = Math.trunc(t.episodeNumber);
        const prev = existingMap.get(`${sNum}:${eNum}`);
        changed = true;
        await client.query(
          "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
            "VALUES ($1, $2, $3, $4, $5, 0, $6, true, $7, $8, NULL) " +
            "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
            "position_ticks = 0, duration_ticks = EXCLUDED.duration_ticks, played = true, play_count = EXCLUDED.play_count, last_played_at = EXCLUDED.last_played_at",
          [input.accountId, tmdbId, input.mediaType, sNum, eNum, prev?.durationTicks ?? 0, prev?.played ? prev.playCount : (prev?.playCount ?? 0) + 1, input.now],
        );
        await client.query(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, 'web', '', 1, NULL, true, false, NULL, $6) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = EXCLUDED.updated_at",
          [input.accountId, ns, tmdbId, sNum, eNum, input.now],
        );
        touched.add(`${sNum}:${eNum}`);
      }
      await client.query(
        "UPDATE playback_writer_sessions SET retired = true, updated_at = $4 " +
          "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND retired = false",
        [input.accountId, ns, tmdbId, input.now],
      );
      const otherWriters = await client.query<{ season_number: number | string; episode_number: number | string }>(
        "SELECT season_number, episode_number FROM playback_writers WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3",
        [input.accountId, ns, tmdbId],
      );
      for (const w of otherWriters.rows) {
        const sNum = Number(w.season_number);
        const eNum = Number(w.episode_number);
        if (touched.has(`${sNum}:${eNum}`)) continue;
        await client.query(
          "UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = true, resumed = false, updated_at = $6 " +
            "WHERE account_id = $1 AND media_namespace = $2 AND tmdb_id = $3 AND season_number = $4 AND episode_number = $5",
          [input.accountId, ns, tmdbId, sNum, eNum, input.now],
        );
      }
    });
    return { changed };
  }

  async getPlaybackProgress(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeNumber: number;
  }): Promise<PlaybackProgress | null> {
    await this.ensureSchema();
    const result = await this.pool.query<PgPlaybackProgressRow>(
      "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
        "FROM playback_progress WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $3 AND season_number = $4 AND episode_number = $5",
      [
        input.accountId,
        Math.trunc(input.tmdbId),
        input.mediaType,
        Math.trunc(input.seasonNumber),
        Math.trunc(input.episodeNumber),
      ],
    );
    const row = result.rows[0];
    return row ? mapPgPlaybackProgressRow(row) : null;
  }

  async listPlaybackProgress(
    accountId: string,
    filter?: { tmdbId?: number; mediaType?: MediaType },
  ): Promise<PlaybackProgress[]> {
    await this.ensureSchema();
    const clauses = ["account_id = $1"];
    const params: Array<string | number> = [accountId];
    if (filter?.mediaType !== undefined) {
      params.push(filter.mediaType);
      clauses.push(`media_type = $${params.length}`);
    }
    if (filter?.tmdbId !== undefined) {
      params.push(Math.trunc(filter.tmdbId));
      clauses.push(`tmdb_id = $${params.length}`);
    }
    const result = await this.pool.query<PgPlaybackProgressRow>(
      "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
        `FROM playback_progress WHERE ${clauses.join(" AND ")} ORDER BY last_played_at DESC`,
      params,
    );
    return result.rows.map((row) => mapPgPlaybackProgressRow(row));
  }

  async upsertLocalSubtitle(
    entry: LocalSubtitle,
    options?: { maxPerEpisode?: number },
  ): Promise<{ subtitle: LocalSubtitle; deduplicated: boolean }> {
    await this.ensureSchema();
    const tmdbId = Math.trunc(entry.tmdbId);
    const seasonNumber = Math.trunc(entry.seasonNumber);
    const sizeBytes = Math.max(0, Math.trunc(entry.sizeBytes));
    const cols =
      "id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `local_subtitles:${entry.accountId}:${entry.mediaType}:${tmdbId}:${seasonNumber}:${entry.episodeCode}`,
      ]);
      const existing = await client.query<PgLocalSubtitleRow>(
        `SELECT ${cols} FROM local_subtitles ` +
          "WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $3 AND season_number = $4 AND episode_code = $5 AND sha256 = $6",
        [entry.accountId, tmdbId, entry.mediaType, seasonNumber, entry.episodeCode, entry.sha256],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return { subtitle: mapPgLocalSubtitleRow(existing.rows[0]), deduplicated: true };
      }
      if (options?.maxPerEpisode !== undefined) {
        const countRes = await client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM local_subtitles " +
            "WHERE account_id = $1 AND tmdb_id = $2 AND media_type = $3 AND season_number = $4 AND episode_code = $5",
          [entry.accountId, tmdbId, entry.mediaType, seasonNumber, entry.episodeCode],
        );
        if (Number(countRes.rows[0]?.cnt ?? 0) >= options.maxPerEpisode) {
          await client.query("ROLLBACK");
          throw new Error(
            `LOCAL_SUBTITLE_LIMIT_REACHED: ${entry.episodeCode} already has ${options.maxPerEpisode} local subtitles`,
          );
        }
      }
      const inserted = await client.query<PgLocalSubtitleRow>(
        `INSERT INTO local_subtitles (${cols}) ` +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) " +
          `RETURNING ${cols}`,
        [
          entry.id,
          entry.accountId,
          tmdbId,
          entry.mediaType,
          seasonNumber,
          entry.episodeCode,
          entry.fileName,
          entry.storageKey,
          entry.ext,
          entry.codec,
          entry.language,
          entry.title,
          Boolean(entry.isForced),
          Boolean(entry.isHearingImpaired),
          sizeBytes,
          entry.sha256,
          entry.source,
          entry.sourceRef ?? null,
          entry.createdAt,
        ],
      );
      await client.query("COMMIT");
      return { subtitle: mapPgLocalSubtitleRow(inserted.rows[0]!), deduplicated: false };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listLocalSubtitles(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber?: number;
    episodeCode?: string;
  }): Promise<LocalSubtitle[]> {
    await this.ensureSchema();
    const clauses = ["account_id = $1", "media_type = $2", "tmdb_id = $3"];
    const params: Array<string | number> = [input.accountId, input.mediaType, Math.trunc(input.tmdbId)];
    if (input.seasonNumber !== undefined) {
      params.push(Math.trunc(input.seasonNumber));
      clauses.push(`season_number = $${params.length}`);
    }
    if (input.episodeCode !== undefined) {
      params.push(input.episodeCode);
      clauses.push(`episode_code = $${params.length}`);
    }
    const result = await this.pool.query<PgLocalSubtitleRow>(
      "SELECT id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at " +
        `FROM local_subtitles WHERE ${clauses.join(" AND ")}`,
      params,
    );
    return result.rows
      .map((row) => mapPgLocalSubtitleRow(row))
      .sort(
        (a, b) =>
          a.seasonNumber - b.seasonNumber ||
          compareEpisodeCodes(a.episodeCode, b.episodeCode) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
  }

  async listAllLocalSubtitles(accountId: string): Promise<LocalSubtitle[]> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<PgLocalSubtitleRow>("SELECT * FROM local_subtitles WHERE account_id = $1 ORDER BY created_at ASC, id ASC", [accountId]);
    return rows.map(mapPgLocalSubtitleRow);
  }

  async getLocalSubtitleById(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    await this.ensureSchema();
    const result = await this.pool.query<PgLocalSubtitleRow>(
      "SELECT id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at " +
        "FROM local_subtitles WHERE account_id = $1 AND id = $2",
      [input.accountId, input.id],
    );
    return result.rows[0] ? mapPgLocalSubtitleRow(result.rows[0]) : null;
  }

  async deleteLocalSubtitle(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    await this.ensureSchema();
    const result = await this.pool.query<PgLocalSubtitleRow>(
      "DELETE FROM local_subtitles WHERE account_id = $1 AND id = $2 " +
        "RETURNING id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at",
      [input.accountId, input.id],
    );
    return result.rows[0] ? mapPgLocalSubtitleRow(result.rows[0]) : null;
  }

  async listTitlesMissingGenreIndex(accountId: string): Promise<GenreIndexTarget[]> {
    await this.ensureSchema();
    const result = await this.pool.query<GenreIndexTarget>(`
      SELECT t.id, t.payload->>'type' AS type, t.payload->'tmdbId' AS "tmdbId" FROM media_titles t
      WHERE NOT (t.payload ? 'genres') AND t.id IN (
        SELECT media_title_id FROM tracked_seasons WHERE account_id = $1 AND id NOT LIKE 'staging-janitor%'
      ) ORDER BY t.id`, [accountId]);
    return result.rows;
  }

  async compareAndSetTitleGenres(input: GenreIndexFill): Promise<boolean> {
    const genres = normalizeGenreIds(input.genres);
    if (!genres) return false;
    await this.ensureSchema();
    const result = await this.pool.query(`
      UPDATE media_titles t SET payload = jsonb_set(t.payload, '{genres}', $5::jsonb)
      WHERE t.id = $1 AND t.payload->>'type' = $2 AND t.payload->'tmdbId' = $3::jsonb
        AND NOT (t.payload ? 'genres') AND EXISTS (
          SELECT 1 FROM tracked_seasons s WHERE s.media_title_id = t.id AND s.account_id = $4
            AND s.id NOT LIKE 'staging-janitor%'
        )`, [input.id, input.type, json(input.tmdbId), input.accountId, json(genres)]);
    return result.rowCount === 1;
  }

  async getTmdbEnrichment(input: {
    tmdbKind: TmdbEnrichmentKind;
    tmdbId: number;
    seasonNumber: number;
  }): Promise<TmdbEnrichmentRecord | null> {
    await this.ensureSchema();
    const result = await this.pool.query<PgTmdbEnrichmentRow>(
      "SELECT tmdb_kind, tmdb_id, season_number, payload, fetched_at " +
        "FROM tmdb_enrichment_cache WHERE tmdb_kind = $1 AND tmdb_id = $2 AND season_number = $3",
      [input.tmdbKind, Math.trunc(input.tmdbId), Math.trunc(input.seasonNumber)],
    );
    return result.rows[0] ? mapPgTmdbEnrichmentRow(result.rows[0]) : null;
  }

  async listTmdbEnrichments(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentRecord[]> {
    if (keys.length === 0) return [];
    await this.ensureSchema();
    const movieIds = [...new Set(keys.filter((k) => k.tmdbKind === "movie").map((k) => Math.trunc(k.tmdbId)))];
    const tvIds = [...new Set(keys.filter((k) => k.tmdbKind === "tv").map((k) => Math.trunc(k.tmdbId)))];
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (movieIds.length > 0) {
      params.push(movieIds);
      clauses.push(`(tmdb_kind = 'movie' AND tmdb_id = ANY($${params.length}::int[]))`);
    }
    if (tvIds.length > 0) {
      params.push(tvIds);
      clauses.push(`(tmdb_kind = 'tv' AND tmdb_id = ANY($${params.length}::int[]))`);
    }
    if (clauses.length === 0) return [];
    const result = await this.pool.query<PgTmdbEnrichmentRow>(
      `SELECT tmdb_kind, tmdb_id, season_number, payload, fetched_at FROM tmdb_enrichment_cache WHERE ${clauses.join(" OR ")}`,
      params,
    );
    return result.rows.map(mapPgTmdbEnrichmentRow).filter((r): r is TmdbEnrichmentRecord => r !== null);
  }

  async listTmdbEnrichmentMeta(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentMeta[]> {
    if (keys.length === 0) return [];
    await this.ensureSchema();
    const movieIds = [...new Set(keys.filter((k) => k.tmdbKind === "movie").map((k) => Math.trunc(k.tmdbId)))];
    const tvIds = [...new Set(keys.filter((k) => k.tmdbKind === "tv").map((k) => Math.trunc(k.tmdbId)))];
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (movieIds.length > 0) {
      params.push(movieIds);
      clauses.push(`(tmdb_kind = 'movie' AND tmdb_id = ANY($${params.length}::int[]))`);
    }
    if (tvIds.length > 0) {
      params.push(tvIds);
      clauses.push(`(tmdb_kind = 'tv' AND tmdb_id = ANY($${params.length}::int[]))`);
    }
    if (clauses.length === 0) return [];
    const result = await this.pool.query<{
      tmdb_kind: string;
      tmdb_id: number | string;
      season_number: number | string;
      status: string | null;
      broadcast_checked: boolean;
      genre_ids: unknown;
      fetched_at: string;
    }>(
      `SELECT tmdb_kind, tmdb_id, season_number, CASE WHEN jsonb_typeof(payload->'status') = 'string' THEN payload->>'status' ELSE NULL END AS status, payload ? 'lastEpisodeToAir' AS broadcast_checked, payload->'genreIds' AS genre_ids, fetched_at ` +
        `FROM tmdb_enrichment_cache WHERE (${clauses.join(" OR ")}) AND (` +
        `(season_number = 0 AND jsonb_typeof(payload->'genres') = 'array' AND jsonb_typeof(payload->'studios') = 'array' AND jsonb_typeof(payload->'people') = 'array' AND (payload->'status' IS NULL OR jsonb_typeof(payload->'status') = 'string')) ` +
        `OR (season_number > 0 AND tmdb_kind = 'tv' AND jsonb_typeof(payload->'episodes') = 'array' AND jsonb_typeof(payload->'seasonNumber') = 'number' AND payload->'seasonNumber' = to_jsonb(season_number))` +
        `)`,
      params,
    );
    const out: TmdbEnrichmentMeta[] = [];
    for (const row of result.rows) {
      if (row.tmdb_kind !== "movie" && row.tmdb_kind !== "tv") continue;
      const tmdbId = Number(row.tmdb_id);
      const seasonNumber = Number(row.season_number);
      if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) continue;
      const genreIds = seasonNumber === 0 && normalizeGenreIds(row.genre_ids);
      out.push({
        ...(genreIds ? { genreIds } : {}),
        tmdbKind: row.tmdb_kind,
        tmdbId,
        seasonNumber,
        ...(row.status ? { status: String(row.status) } : {}),
        ...(row.broadcast_checked ? { broadcastChecked: true } : {}),
        fetchedAt: String(row.fetched_at),
      });
    }
    return out;
  }

  async upsertTmdbEnrichment(record: TmdbEnrichmentRecord): Promise<void> {
    assertValidTmdbEnrichmentRecord(record);
    await this.ensureSchema();
    const seasonNumber = Math.trunc(record.seasonNumber);
    const payload = seasonNumber === 0 ? record.titleData : record.seasonData;
    await this.pool.query(
      "INSERT INTO tmdb_enrichment_cache (tmdb_kind, tmdb_id, season_number, payload, fetched_at) " +
        "VALUES ($1, $2, $3, $4::jsonb, $5) " +
        "ON CONFLICT (tmdb_kind, tmdb_id, season_number) DO UPDATE SET " +
        "payload = EXCLUDED.payload, fetched_at = EXCLUDED.fetched_at",
      [record.tmdbKind, Math.trunc(record.tmdbId), seasonNumber, json(payload), record.fetchedAt],
    );
  }

  async appendMuseMessage(entry: MuseMessageRecord): Promise<void> {
    if (entry.role !== "user" && entry.role !== "assistant") {
      throw new Error(`Invalid Muse message role: ${String(entry.role)}`);
    }
    if (entry.channel !== "web" && entry.channel !== "telegram" && entry.channel !== "wechat") {
      throw new Error(`Invalid Muse message channel: ${String(entry.channel)}`);
    }
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO muse_messages (id, account_id, role, parts_json, channel, created_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6) " +
        "ON CONFLICT (id) DO UPDATE SET parts_json = EXCLUDED.parts_json, channel = EXCLUDED.channel " +
        "WHERE muse_messages.account_id = EXCLUDED.account_id AND muse_messages.role = EXCLUDED.role",
      [entry.id, entry.accountId, entry.role, entry.partsJson, entry.channel, entry.createdAt],
    );
  }

  async getMuseMessageById(accountId: string, messageId: string): Promise<MuseMessageRecord | null> {
    await this.ensureSchema();
    type Row = {
      id: string;
      account_id: string;
      role: string;
      parts_json: string;
      channel: string;
      created_at: string;
    };
    const res = await this.pool.query<Row>(
      `SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages ` +
        `WHERE id = $1 AND account_id = $2 AND ${MUSE_VALID_SQL_PREDICATE}`,
      [messageId, accountId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      accountId: row.account_id,
      role: row.role as MuseMessageRecord["role"],
      partsJson: row.parts_json,
      channel: row.channel as MuseMessageRecord["channel"],
      createdAt: row.created_at,
    };
  }

  async findMuseMessageByToolCallId(accountId: string, toolCallId: string): Promise<MuseMessageRecord | null> {
    await this.ensureSchema();
    type Row = {
      id: string;
      account_id: string;
      role: string;
      parts_json: string;
      channel: string;
      created_at: string;
    };
    const res = await this.pool.query<Row>(
      `SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages ` +
        `WHERE account_id = $1 AND role = 'assistant' AND ${MUSE_VALID_SQL_PREDICATE} AND strpos(parts_json, $2) > 0 ` +
        `ORDER BY created_at DESC, id DESC`,
      [accountId, toolCallId],
    );
    for (const row of res.rows) {
      try {
        const parsed = JSON.parse(row.parts_json) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.some((p) => p && typeof p === "object" && (p as { toolCallId?: unknown }).toolCallId === toolCallId)
        ) {
          return {
            id: row.id,
            accountId: row.account_id,
            role: row.role as MuseMessageRecord["role"],
            partsJson: row.parts_json,
            channel: row.channel as MuseMessageRecord["channel"],
            createdAt: row.created_at,
          };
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
    await this.ensureSchema();
    const res = await this.pool.query(
      "UPDATE muse_messages SET parts_json = $1 WHERE id = $2 AND account_id = $3 AND parts_json = $4",
      [nextPartsJson, messageId, accountId, expectedPartsJson],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listMuseMessages(
    accountId: string,
    options?: {
      limit?: number;
      after?: { createdAt: string; id: string };
      before?: { createdAt: string; id: string };
    },
  ): Promise<MuseMessageRecord[]> {
    await this.ensureSchema();
    const rawLimit = options?.limit;
    const limit = Math.max(
      1,
      Math.min(500, typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 60),
    );
    type Row = {
      id: string;
      account_id: string;
      role: string;
      parts_json: string;
      channel: string;
      created_at: string;
    };
    const validPredicate = MUSE_VALID_SQL_PREDICATE;
    const result = options?.after
      ? await this.pool.query<Row>(
          "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
            `WHERE account_id = $1 AND ${validPredicate} AND (created_at > $2 OR (created_at = $2 AND id > $3)) ` +
            "ORDER BY created_at ASC, id ASC LIMIT $4",
          [accountId, options.after.createdAt, options.after.id, limit],
        )
      : options?.before
        ? await this.pool.query<Row>(
            "SELECT id, account_id, role, parts_json, channel, created_at FROM (" +
              "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
              `WHERE account_id = $1 AND ${validPredicate} AND (created_at < $2 OR (created_at = $2 AND id < $3)) ` +
              "ORDER BY created_at DESC, id DESC LIMIT $4" +
              ") sub ORDER BY created_at ASC, id ASC",
            [accountId, options.before.createdAt, options.before.id, limit],
          )
        : await this.pool.query<Row>(
            "SELECT id, account_id, role, parts_json, channel, created_at FROM (" +
              "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
              `WHERE account_id = $1 AND ${validPredicate} ORDER BY created_at DESC, id DESC LIMIT $2` +
              ") sub ORDER BY created_at ASC, id ASC",
            [accountId, limit],
          );
    const out: MuseMessageRecord[] = [];
    for (const row of result.rows) {
      if (row.role !== "user" && row.role !== "assistant") continue;
      if (row.channel !== "web" && row.channel !== "telegram" && row.channel !== "wechat") continue;
      out.push({
        id: String(row.id),
        accountId: String(row.account_id),
        role: row.role,
        partsJson: String(row.parts_json),
        channel: row.channel as MuseChannel,
        createdAt: String(row.created_at),
      });
    }
    return out;
  }

  async searchMuseMessages(
    accountId: string,
    query: string,
    options?: { excludeMessageIds?: readonly string[]; limit?: number },
  ): Promise<MuseMessageSearchHit[]> {
    if (!accountId || accountId === "acct_unauthenticated") return [];
    const tokens = parseMuseSearchTokens(query);
    if (tokens.length === 0) return [];
    await this.ensureSchema();

    const limit = Math.min(20, Math.max(1, Math.floor(options?.limit ?? 8)));
    const excludeIds = (options?.excludeMessageIds ?? []).filter(Boolean).slice(0, 200);
    const excludeSet = new Set(excludeIds);
    const params: unknown[] = [accountId];
    const whereClauses = [`account_id = $1`, MUSE_VALID_SQL_PREDICATE];

    if (excludeIds.length > 0) {
      params.push(excludeIds);
      whereClauses.push(`NOT (id = ANY($${params.length}::text[]))`);
    }
    for (const tok of tokens) {
      params.push(`%${escapeSqlLike(tok)}%`);
      whereClauses.push(`parts_json ILIKE $${params.length} ESCAPE '\\'`);
    }
    const scanCap = Math.min(200, Math.max(48, limit * 8));
    params.push(scanCap);

    const result = await this.pool.query<{
      id: string;
      role: string;
      parts_json: string;
      created_at: string;
    }>(
      `SELECT id, role, parts_json, created_at FROM muse_messages ` +
        `WHERE ${whereClauses.join(" AND ")} ` +
        `ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );

    const hits: MuseMessageSearchHit[] = [];
    for (const row of result.rows) {
      if (row.role !== "user" && row.role !== "assistant") continue;
      if (excludeSet.has(row.id)) continue;
      const text = extractSearchableMuseMessageText(String(row.parts_json));
      if (!matchesMuseSearchTokens(text, tokens)) continue;
      hits.push({
        id: String(row.id),
        role: row.role,
        snippet: buildMuseMessageSearchSnippet(text, tokens, 240),
        createdAt: String(row.created_at),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async deleteMuseMessage(accountId: string, messageId: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM muse_messages WHERE account_id = $1 AND id = $2", [
      accountId,
      messageId,
    ]);
  }

  async clearMuseMessages(accountId: string): Promise<void> {
    await this.ensureSchema();
    await this.withTransaction(async (client) => {
      // Ensure the per-account epoch row exists BEFORE FOR UPDATE so concurrent first-time
      // clears and compactions serialize on the exact same locked row.
      await client.query(
        "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, '0') " +
          "ON CONFLICT (account_id, key) DO NOTHING",
        [accountId, MUSE_THREAD_EPOCH_SETTING_KEY],
      );
      const row = await client.query<{ value: string }>(
        "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2 FOR UPDATE",
        [accountId, MUSE_THREAD_EPOCH_SETTING_KEY],
      );
      await client.query("DELETE FROM muse_messages WHERE account_id = $1", [accountId]);
      await client.query("DELETE FROM muse_threads WHERE account_id = $1", [accountId]);
      const nextEpoch = String((Number(row.rows[0]?.value) || 0) + 1);
      await client.query(
        "UPDATE account_settings SET value = $3 WHERE account_id = $1 AND key = $2",
        [accountId, MUSE_THREAD_EPOCH_SETTING_KEY, nextEpoch],
      );
    });
  }

  async getMuseThread(accountId: string): Promise<MuseThreadRecord | null> {
    await this.ensureSchema();
    const result = await this.pool.query<{
      account_id: string;
      summary: string;
      compacted_through_id: string;
      compacted_through_created_at: string;
      last_prompt_tokens: number;
      compacted_count: number;
      updated_at: string;
    }>(
      "SELECT account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at FROM muse_threads WHERE account_id = $1",
      [accountId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      accountId: String(row.account_id),
      summary: String(row.summary),
      compactedThroughId: String(row.compacted_through_id),
      ...(row.compacted_through_created_at
        ? { compactedThroughCreatedAt: String(row.compacted_through_created_at) }
        : {}),
      ...(Number(row.last_prompt_tokens) > 0
        ? { lastPromptTokens: Number(row.last_prompt_tokens) }
        : {}),
      compactedCount: Number(row.compacted_count) || 0,
      updatedAt: String(row.updated_at),
    };
  }

  async upsertMuseThread(entry: MuseThreadRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO muse_threads (account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7) " +
        "ON CONFLICT (account_id) DO UPDATE SET summary = EXCLUDED.summary, compacted_through_id = EXCLUDED.compacted_through_id, compacted_through_created_at = EXCLUDED.compacted_through_created_at, last_prompt_tokens = EXCLUDED.last_prompt_tokens, compacted_count = EXCLUDED.compacted_count, updated_at = EXCLUDED.updated_at",
      [
        entry.accountId,
        entry.summary,
        entry.compactedThroughId,
        entry.compactedThroughCreatedAt ?? "",
        entry.lastPromptTokens ?? 0,
        entry.compactedCount,
        entry.updatedAt,
      ],
    );
  }

  async compareAndUpsertMuseThread(
    entry: MuseThreadRecord,
    expectedCompactedThroughId: string | null,
    expectedEpoch?: string | null,
  ): Promise<boolean> {
    await this.ensureSchema();
    return this.withTransaction(async (client) => {
      if (expectedEpoch !== undefined) {
        await client.query(
          "INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, '0') " +
            "ON CONFLICT (account_id, key) DO NOTHING",
          [entry.accountId, MUSE_THREAD_EPOCH_SETTING_KEY],
        );
        const epochRow = await client.query<{ value: string }>(
          "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2 FOR UPDATE",
          [entry.accountId, MUSE_THREAD_EPOCH_SETTING_KEY],
        );
        const currentRaw = epochRow.rows[0]?.value ?? null;
        const normCurrent = currentRaw && currentRaw !== "0" ? currentRaw : "0";
        const normExpected = expectedEpoch && expectedEpoch !== "0" ? expectedEpoch : "0";
        if (normCurrent !== normExpected) return false;
      }
      if (expectedCompactedThroughId === null) {
        const res = await client.query(
          "INSERT INTO muse_threads (account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at) " +
            "VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (account_id) DO NOTHING",
          [
            entry.accountId,
            entry.summary,
            entry.compactedThroughId,
            entry.compactedThroughCreatedAt ?? "",
            entry.lastPromptTokens ?? 0,
            entry.compactedCount,
            entry.updatedAt,
          ],
        );
        return Number(res.rowCount ?? 0) === 1;
      }
      const res = await client.query(
        "UPDATE muse_threads SET summary = $1, compacted_through_id = $2, compacted_through_created_at = $3, last_prompt_tokens = $4, compacted_count = $5, updated_at = $6 " +
          "WHERE account_id = $7 AND compacted_through_id = $8",
        [
          entry.summary,
          entry.compactedThroughId,
          entry.compactedThroughCreatedAt ?? "",
          entry.lastPromptTokens ?? 0,
          entry.compactedCount,
          entry.updatedAt,
          entry.accountId,
          expectedCompactedThroughId,
        ],
      );
      return Number(res.rowCount ?? 0) === 1;
    });
  }

  async upsertMuseSpace(entry: MuseSpaceRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO muse_spaces (id, account_id, slug, title, kind, spec_json, pinned, status, updated_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) " +
        "ON CONFLICT (account_id, slug) DO UPDATE SET " +
        "title = EXCLUDED.title, kind = EXCLUDED.kind, spec_json = EXCLUDED.spec_json, " +
        "pinned = EXCLUDED.pinned, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at",
      [
        entry.id,
        entry.accountId,
        entry.slug,
        entry.title,
        entry.kind,
        entry.specJson,
        Boolean(entry.pinned),
        entry.status,
        entry.updatedAt,
      ],
    );
  }

  async listMuseSpaces(accountId: string): Promise<MuseSpaceRecord[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{
      id: string;
      account_id: string;
      slug: string;
      title: string;
      kind: string;
      spec_json: string;
      pinned: boolean;
      status: string;
      updated_at: string;
    }>(
      "SELECT id, account_id, slug, title, kind, spec_json, pinned, status, updated_at " +
        "FROM muse_spaces WHERE account_id = $1 ORDER BY pinned DESC, updated_at DESC",
      [accountId],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      accountId: String(row.account_id),
      slug: String(row.slug),
      title: String(row.title),
      kind: normalizeMuseSpaceKind(row.kind),
      specJson: String(row.spec_json),
      pinned: Boolean(row.pinned),
      status: row.status === "archived" ? "archived" : "active",
      updatedAt: String(row.updated_at),
    }));
  }

  async deleteMuseSpace(accountId: string, slug: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM muse_spaces WHERE account_id = $1 AND slug = $2", [accountId, slug]);
  }

  async upsertUserMemory(entry: UserMemoryRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO user_memories (id, account_id, key, content, updated_at) " +
        "VALUES ($1, $2, $3, $4, $5) " +
        "ON CONFLICT (account_id, key) DO UPDATE SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at",
      [entry.id, entry.accountId, entry.key, entry.content, entry.updatedAt],
    );
  }

  async listUserMemories(accountId: string): Promise<UserMemoryRecord[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{
      id: string;
      account_id: string;
      key: string;
      content: string;
      updated_at: string;
    }>(
      "SELECT id, account_id, key, content, updated_at FROM user_memories WHERE account_id = $1 ORDER BY updated_at DESC",
      [accountId],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      accountId: String(row.account_id),
      key: String(row.key),
      content: String(row.content),
      updatedAt: String(row.updated_at),
    }));
  }

  async deleteUserMemory(accountId: string, key: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query("DELETE FROM user_memories WHERE account_id = $1 AND key = $2", [accountId, key]);
  }

  async obtainedEpisodesForSeason(
    trackedSeasonId: string,
    accountId: string = DEFAULT_ACCOUNT_ID,
  ): Promise<CrossDriveEpisodeOwnership[]> {
    await this.ensureSchema();
    const copies = await this.listEpisodeCopies(trackedSeasonId);
    const result = await this.pool.query<{
      connected_storage_id: string;
      payload: EpisodeState;
    }>(
      "SELECT e.connected_storage_id AS connected_storage_id, e.payload AS payload " +
        "FROM episode_states e " +
        "JOIN tracked_seasons ts ON e.tracked_season_id = ts.id AND e.connected_storage_id = ts.connected_storage_id " +
        "WHERE e.tracked_season_id = $1 AND ts.account_id = $2 " +
        `ORDER BY (ts.payload->>'latestAiredEpisode')::int DESC NULLS LAST, e.connected_storage_id COLLATE "C"`,
      [trackedSeasonId, accountId],
    );
    const byDrive = new Map<string, EpisodeState[]>();
    for (const row of result.rows) {
      const list = byDrive.get(row.connected_storage_id) ?? [];
      list.push(row.payload);
      byDrive.set(row.connected_storage_id, list);
    }
    const ownedStorages = new Set(
      (await this.listConnectedStorages(accountId)).map((s) => s.id),
    );
    for (const sid of byDrive.keys()) {
      if (sid !== UNSCOPED_STORAGE) ownedStorages.add(sid);
    }
    return buildCrossDriveEpisodeOwnership({
      driveEpisodeBuckets: [...byDrive.entries()].map(([storageId, episodes]) => ({
        storageId,
        episodes,
      })),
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
    await this.ensureSchema();
    const recordedAt = input.now ?? new Date().toISOString();
    const expiresAt = input.permanent
      ? null
      : new Date(new Date(recordedAt).getTime() + (input.ttlMs ?? MAGNET_DEAD_LINK_TTL_MS)).toISOString();
    // Idempotent: keep the first record (when it was first proven dead).
    await this.pool.query(
      "INSERT INTO dead_links (key, kind, reason, permanent, expires_at, recorded_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING",
      [input.key, input.kind, input.reason, input.permanent, expiresAt, recordedAt],
    );
  }

  async listDeadLinkKeys(options?: { now?: string; permanentOnly?: boolean }): Promise<string[]> {
    await this.ensureSchema();
    // Permanent deaths (expires_at NULL) always filter; soft ones only until their
    // own expiry (so an unresolvable magnet's longer TTL is honored per-record).
    const now = options?.now ?? new Date().toISOString();
    const result = await this.pool.query(
      "SELECT key FROM dead_links WHERE expires_at IS NULL OR expires_at > $1",
      [options?.permanentOnly ? null : now],
    );
    return result.rows.map((row) => String(row.key));
  }

  async listAgentMemories(input: Parameters<AgentMemoryStore["listAgentMemories"]>[0]): Promise<AgentMemory[]> {
    await this.ensureSchema();
    const result = await this.pool.query<AgentMemoryRow>(
      "SELECT * FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3 ORDER BY updated_at DESC, name ASC",
      [input.accountId, input.scope, agentMemoryTitleKeyColumn(input.scope, input.titleKey)],
    );
    return result.rows.map(agentMemoryFromRow);
  }

  async upsertAgentMemory(input: Parameters<AgentMemoryStore["upsertAgentMemory"]>[0]): Promise<AgentMemory> {
    const titleKey = agentMemoryTitleKeyColumn(input.entry.scope, input.titleKey);
    return this.withTransaction(async (client) => {
    if (input.maxEntries !== undefined) {
      // Serialize writers of THIS scope for the rest of the transaction, so the count
      // below and the insert cannot interleave with another writer (no overshoot).
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `agent_memories:${input.accountId}:${input.entry.scope}:${titleKey}`,
      ]);
      const exists = await client.query(
        "SELECT 1 FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3 AND name = $4",
        [input.accountId, input.entry.scope, titleKey, input.entry.name],
      );
      if (exists.rowCount === 0) {
        const count = await client.query<{ n: string }>(
          "SELECT count(*) AS n FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3",
          [input.accountId, input.entry.scope, titleKey],
        );
        const n = Number(count.rows[0]?.n ?? 0);
        if (n >= input.maxEntries) throw memoryFullError(input.entry.scope, n, input.maxEntries);
      }
    }
    const result = await client.query<AgentMemoryRow>(
      "INSERT INTO agent_memories (id, account_id, scope, title_key, name, description, kind, body, provider, created_at, updated_at, last_used_at, source_run_id) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, NULL, $11) " +
        "ON CONFLICT (account_id, scope, title_key, name) DO UPDATE SET description = EXCLUDED.description, kind = EXCLUDED.kind, " +
        "body = EXCLUDED.body, provider = EXCLUDED.provider, updated_at = EXCLUDED.updated_at, " +
        "source_run_id = COALESCE(EXCLUDED.source_run_id, agent_memories.source_run_id) " +
        // The drive guard is part of the conflict update itself: it holds even when two
        // first writes race (no row to lock yet) — the loser hits the conflict and the
        // WHERE, and gets no row back.
        "WHERE $12::text IS NULL OR agent_memories.provider IS NULL OR agent_memories.provider = $12::text " +
        "OR agent_memories.provider = $13::text RETURNING *",
      [
        `mem_${globalThis.crypto.randomUUID()}`,
        input.accountId,
        input.entry.scope,
        titleKey,
        input.entry.name,
        input.entry.description,
        input.entry.kind,
        input.entry.body,
        input.entry.provider ?? null,
        input.now,
        input.sourceRunId ?? null,
        input.onlyDrive ?? null,
        input.legacyDrive ?? null,
      ],
    );
    if (result.rows.length === 0) {
      const stored = await client.query<{ provider: string | null }>(
        "SELECT provider FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3 AND name = $4",
        [input.accountId, input.entry.scope, titleKey, input.entry.name],
      );
      throw memoryOtherDriveError(input.entry.scope, input.entry.name, stored.rows[0]?.provider ?? "another drive", input.onlyDrive ?? "");
    }
    return agentMemoryFromRow(result.rows[0]!);
    });
  }

  async deleteAgentMemory(input: Parameters<AgentMemoryStore["deleteAgentMemory"]>[0]): Promise<boolean> {
    await this.ensureSchema();
    const titleKey = agentMemoryTitleKeyColumn(input.scope, input.titleKey);
    // One conditional statement: a note of another drive is never matched, whatever
    // was inserted or re-tagged concurrently.
    const result = await this.pool.query(
      "DELETE FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3 AND name = $4 " +
        "AND ($5::text IS NULL OR provider IS NULL OR provider = $5::text OR provider = $6::text)",
      [input.accountId, input.scope, titleKey, input.name, input.onlyDrive ?? null, input.legacyDrive ?? null],
    );
    if ((result.rowCount ?? 0) > 0) return true;
    if (!input.onlyDrive) return false;
    // Nothing deleted: tell "absent" apart from "another drive's note".
    const stored = await this.pool.query<{ provider: string | null }>(
      "SELECT provider FROM agent_memories WHERE account_id = $1 AND scope = $2 AND title_key = $3 AND name = $4",
      [input.accountId, input.scope, titleKey, input.name],
    );
    const provider = stored.rows[0]?.provider;
    if (provider && !memoryDriveAllows(provider, input.onlyDrive, input.legacyDrive)) throw memoryOtherDriveError(input.scope, input.name, provider, input.onlyDrive);
    return false;
  }

  async listCuePosterPaths(accountId: string) {
    await this.ensureSchema();
    const result = await this.pool.query<{ path: string }>(`
      SELECT DISTINCT t.payload->>'posterPath' AS path FROM media_titles t
      JOIN tracked_seasons s ON s.media_title_id = t.id
      WHERE s.account_id = $1 AND s.id NOT LIKE 'staging-janitor%' AND t.payload->>'posterPath' <> ''
      ORDER BY path LIMIT $2`, [accountId, CUE_POSTER_PREVIEW_LIMIT]);
    return result.rows.map(row => row.path);
  }

  async listAgentMemoryWorks(accountId: string) {
    await this.ensureSchema();
    const result = await this.pool.query<{ key: string; title: string | null; count: number }>(`
      SELECT m.title_key AS key, t.payload->>'title' AS title, count(*)::integer AS count
      FROM agent_memories m LEFT JOIN media_titles t ON t.id = m.title_key
      WHERE m.account_id = $1 AND m.scope = 'title'
      GROUP BY m.title_key, t.payload->>'title' ORDER BY max(m.updated_at) DESC, m.title_key`, [accountId]);
    return result.rows;
  }

  async getMediaTitleName(titleKey: string): Promise<string | null> {
    await this.ensureSchema();
    const result = await this.pool.query<{ title: string | null }>("SELECT payload->>'title' AS title FROM media_titles WHERE id = $1", [titleKey]);
    return result.rows[0]?.title ?? null;
  }

  async summarizeAgentMemories(input: { accountId: string; since: string }): Promise<AgentMemorySummary> {
    await this.ensureSchema();
    const counts = await this.pool.query<{ title_entries: string; title_works: string; global_entries: string; created_since: string }>(
      "SELECT " +
        "COUNT(*) FILTER (WHERE scope = 'title') AS title_entries, " +
        "COUNT(DISTINCT title_key) FILTER (WHERE scope = 'title') AS title_works, " +
        "COUNT(*) FILTER (WHERE scope = 'global') AS global_entries, " +
        "COUNT(*) FILTER (WHERE created_at >= $2) AS created_since " +
        "FROM agent_memories WHERE account_id = $1",
      [input.accountId, input.since],
    );
    const latest = await this.pool.query<{ scope: AgentMemoryScope; title_key: string; updated_at: string }>(
      "SELECT scope, title_key, updated_at FROM agent_memories WHERE account_id = $1 ORDER BY updated_at DESC LIMIT 1",
      [input.accountId],
    );
    const c = counts.rows[0]!;
    const l = latest.rows[0];
    return {
      titleEntries: Number(c.title_entries),
      titleWorks: Number(c.title_works),
      globalEntries: Number(c.global_entries),
      createdSince: Number(c.created_since),
      latest: l ? { scope: l.scope, titleKey: l.title_key || null, updatedAt: l.updated_at } : null,
    };
  }

  async touchAgentMemories(input: Parameters<AgentMemoryStore["touchAgentMemories"]>[0]): Promise<void> {
    await this.ensureSchema();
    if (input.ids.length === 0) return;
    await this.pool.query("UPDATE agent_memories SET last_used_at = $1 WHERE account_id = $2 AND id = ANY($3::text[])", [
      input.now,
      input.accountId,
      input.ids,
    ]);
  }

  // ---- user requests (see user-requests.ts)
  async createUserMessage(input: Parameters<UserRequestStore["createUserMessage"]>[0]): Promise<UserMessage> {
    const id = input.id?.trim() || `msg_${globalThis.crypto.randomUUID()}`;
    return this.withTransaction(async (client) => {
      // The EXISTS sees only the statement snapshot, so on its own a claim committing
      // concurrently could leave this message non-urgent (harmless: it would wait for
      // the patrol). The work lock, shared with claimUserMessages, makes urgent exact.
      await lockUserMessageWork(client, input);
      const result = await client.query<UserMessageRow>(
        "INSERT INTO user_messages (id, account_id, drive, title_key, body, episode_tags, status, urgent, run_id, reply, created_at, updated_at, processed_at) " +
          "VALUES ($1, $2, $3, $4, $5, $6, 'pending', EXISTS (SELECT 1 FROM user_messages WHERE account_id = $2 AND drive = $3 AND title_key = $4 AND status = 'processing'), NULL, NULL, $7, $7, NULL) " +
          "ON CONFLICT (id) DO NOTHING RETURNING *",
        [id, input.accountId, input.drive, input.titleKey, input.body, JSON.stringify(input.episodeTags), input.now],
      );
      // Read the winner in a separate statement, after any concurrent insert commits.
      const row = result.rows[0] ?? (await client.query<UserMessageRow>(
        "SELECT * FROM user_messages WHERE id = $1 AND account_id = $2 AND drive = $3 AND title_key = $4",
        [id, input.accountId, input.drive, input.titleKey],
      )).rows[0];
      if (!row) throw new Error("User message ID is unavailable");
      return userMessageFromRow(row);
    });
  }

  async getUserMessage(input: Parameters<UserRequestStore["getUserMessage"]>[0]): Promise<UserMessage | null> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<UserMessageRow>(
      "SELECT * FROM user_messages WHERE id = $1 AND account_id = $2", [input.id, input.accountId],
    );
    return rows[0] ? userMessageFromRow(rows[0]) : null;
  }

  async listUserMessages(scope: UserMessageScope): Promise<UserMessage[]> {
    await this.ensureSchema();
    const result = await this.pool.query<UserMessageRow>(
      "SELECT * FROM user_messages WHERE account_id = $1 AND drive = $2 AND title_key = $3 AND status <> 'withdrawn' ORDER BY created_at DESC, id DESC",
      [scope.accountId, scope.drive, scope.titleKey],
    );
    return result.rows.map(userMessageFromRow);
  }

  async editUserMessage(input: Parameters<UserRequestStore["editUserMessage"]>[0]): Promise<UserMessage | null> {
    await this.ensureSchema();
    const result = await this.pool.query<UserMessageRow>(
      "UPDATE user_messages SET body = $1, episode_tags = $2, updated_at = $3 WHERE id = $4 AND account_id = $5 AND status = 'pending' RETURNING *",
      [input.body, JSON.stringify(input.episodeTags), input.now, input.id, input.accountId],
    );
    return result.rows[0] ? userMessageFromRow(result.rows[0]) : null;
  }

  async withdrawUserMessage(input: Parameters<UserRequestStore["withdrawUserMessage"]>[0]): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "UPDATE user_messages SET status = 'withdrawn', updated_at = $1 WHERE id = $2 AND account_id = $3 AND status = 'pending'",
      [input.now, input.id, input.accountId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markUserMessagesUrgent(input: Parameters<UserRequestStore["markUserMessagesUrgent"]>[0]): Promise<number> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "UPDATE user_messages SET urgent = true, updated_at = $1 WHERE account_id = $2 AND drive = $3 AND title_key = $4 AND status = 'pending'",
      [input.now, input.accountId, input.drive, input.titleKey],
    );
    return result.rowCount ?? 0;
  }

  async clearUserMessagesUrgent(input: Parameters<UserRequestStore["clearUserMessagesUrgent"]>[0]): Promise<number> {
    await this.ensureSchema();
    return clearUserMessagesUrgentWith(this.pool, input, input.now);
  }

  async claimUserMessages(input: Parameters<UserRequestStore["claimUserMessages"]>[0]): Promise<UserMessage[]> {
    return this.withTransaction(async (client) => {
      // Same lock as createUserMessage, so a create overlapping this claim sees it.
      await lockUserMessageWork(client, input);
      // One UPDATE … RETURNING: a concurrent edit/withdraw either lands before (and is
      // claimed as edited) or finds status <> 'pending' and does nothing.
      const result = await client.query<UserMessageRow>(
        // Idempotent per run: a run requeued after a crash re-claims its own messages.
        "UPDATE user_messages SET status = 'processing', run_id = $1, updated_at = $2 WHERE account_id = $3 AND drive = $4 AND title_key = $5 AND (status = 'pending' OR (status = 'processing' AND run_id = $1)) RETURNING *",
        [input.runId, input.now, input.accountId, input.drive, input.titleKey],
      );
      return result.rows.map(userMessageFromRow).sort(compareUserMessagesCreated);
    });
  }

  async finishUserMessages(input: Parameters<UserRequestStore["finishUserMessages"]>[0]): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "UPDATE user_messages SET status = 'done', reply = $1, processed_at = $2, updated_at = $2 WHERE run_id = $3 AND status = 'processing'",
      [JSON.stringify(input.reply), input.now, input.runId],
    );
  }

  async releaseUserMessages(input: Parameters<UserRequestStore["releaseUserMessages"]>[0]): Promise<void> {
    await this.ensureSchema();
    await releaseUserMessagesWith(this.pool, input.runId, input.now, input.urgent ?? true);
  }

  async releaseOrphanedUserMessages(input: { now: string; finishedBefore: string }): Promise<number> {
    await this.ensureSchema();
    // A processing message whose run is gone, or finished before the cutoff: back to
    // pending for the patrol (not urgent), like every other way a run ends unfinished.
    const result = await this.pool.query(
      "UPDATE user_messages SET status = 'pending', urgent = false, run_id = NULL, updated_at = $1 WHERE status = 'processing' AND NOT EXISTS (" +
        "SELECT 1 FROM workflow_runs r WHERE r.id = user_messages.run_id AND (r.payload->>'status' IN ('queued', 'running') " +
        "OR r.payload->>'finishedAt' >= $2))",
      [input.now, input.finishedBefore],
    );
    return result.rowCount ?? 0;
  }

  async listWorksWithProcessingMessages(): Promise<UserMessageScope[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{ account_id: string; drive: string; title_key: string }>(
      "SELECT DISTINCT account_id, drive, title_key FROM user_messages WHERE status = 'processing' ORDER BY account_id, drive, title_key",
    );
    return result.rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async listWorksWithPendingMessages(input: { urgentOnly: boolean }): Promise<UserMessageScope[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{ account_id: string; drive: string; title_key: string }>(
      `SELECT DISTINCT account_id, drive, title_key FROM user_messages WHERE status = 'pending'${input.urgentOnly ? " AND urgent" : ""} ORDER BY account_id, drive, title_key`,
    );
    return result.rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async listPendingReplacements(scope: UserMessageScope): Promise<PendingReplacement[]> {
    await this.ensureSchema();
    const result = await this.pool.query<PendingReplacementRow>(
      "SELECT * FROM pending_replacements WHERE account_id = $1 AND drive = $2 AND title_key = $3 ORDER BY episode",
      [scope.accountId, scope.drive, scope.titleKey],
    );
    return result.rows.map(pendingReplacementFromRow);
  }

  async listWorksWithPendingReplacements(): Promise<UserMessageScope[]> {
    await this.ensureSchema();
    const result = await this.pool.query<{ account_id: string; drive: string; title_key: string }>(
      "SELECT DISTINCT account_id, drive, title_key FROM pending_replacements ORDER BY account_id, drive, title_key",
    );
    return result.rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async addPendingReplacements(input: Parameters<UserRequestStore["addPendingReplacements"]>[0]): Promise<void> {
    await this.ensureSchema();
    if (input.episodes.length === 0) return;
    await this.pool.query(
      "INSERT INTO pending_replacements (account_id, drive, title_key, episode, message_id, requested_at) " +
        "SELECT $1, $2, $3, e, $5, $6 FROM unnest($4::text[]) AS e ON CONFLICT DO NOTHING",
      [input.accountId, input.drive, input.titleKey, input.episodes, input.messageId, input.now],
    );
  }

  async removePendingReplacements(input: Parameters<UserRequestStore["removePendingReplacements"]>[0]): Promise<number> {
    await this.ensureSchema();
    const result = await this.pool.query(
      "DELETE FROM pending_replacements WHERE account_id = $1 AND drive = $2 AND title_key = $3 AND episode = ANY($4::text[])",
      [input.accountId, input.drive, input.titleKey, input.episodes],
    );
    return result.rowCount ?? 0;
  }

  async addRejectedResources(input: Parameters<UserRequestStore["addRejectedResources"]>[0]): Promise<void> {
    await this.ensureSchema();
    await this.withTransaction(async (client) => {
      for (const i of input.items) {
        await client.query(
          "INSERT INTO rejected_resources (id, account_id, title_key, episode, link_key, label, size_bytes, reason, message_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
          [`rej_${globalThis.crypto.randomUUID()}`, input.accountId, input.titleKey, i.episode, i.linkKey, i.label, i.sizeBytes, i.reason, i.messageId, input.now],
        );
      }
    });
  }

  async listRejectedResources(input: { accountId: string; titleKey: string }): Promise<RejectedResource[]> {
    await this.ensureSchema();
    const result = await this.pool.query<RejectedResourceRow>(
      "SELECT * FROM rejected_resources WHERE account_id = $1 AND title_key = $2 ORDER BY created_at, id",
      [input.accountId, input.titleKey],
    );
    return result.rows.map(rejectedResourceFromRow);
  }

  async upsertEpisodeSource(input: EpisodeSource): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      "INSERT INTO episode_sources (account_id, drive, title_key, episode, link_key, label, size_bytes, run_id, recorded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) " +
        "ON CONFLICT (account_id, drive, title_key, episode) DO UPDATE SET link_key = EXCLUDED.link_key, label = EXCLUDED.label, size_bytes = EXCLUDED.size_bytes, run_id = EXCLUDED.run_id, recorded_at = EXCLUDED.recorded_at",
      [input.accountId, input.drive, input.titleKey, input.episode, input.linkKey, input.label, input.sizeBytes, input.runId, input.recordedAt],
    );
  }

  async listEpisodeSources(scope: UserMessageScope): Promise<EpisodeSource[]> {
    await this.ensureSchema();
    const result = await this.pool.query<EpisodeSourceRow>(
      "SELECT * FROM episode_sources WHERE account_id = $1 AND drive = $2 AND title_key = $3 ORDER BY episode",
      [scope.accountId, scope.drive, scope.titleKey],
    );
    return result.rows.map(episodeSourceFromRow);
  }

  async listLandingSources(input: Parameters<UserRequestStore["listLandingSources"]>[0]): Promise<LandingSource[]> {
    if (input.fileIds.length === 0) return [];
    await this.ensureSchema();
    // An unbound work ("") is stored under the sentinel, never NULL (see storageFromColumn).
    const storage = input.drive === "" ? UNSCOPED_STORAGE : input.drive;
    // jsonb_array_elements* throws on a non-array: the CASE guards read one as [].
    const result = await this.pool.query<{ file_id: string; url: string | null; title: string | null }>(
      "SELECT f.id AS file_id, " +
        "CASE WHEN jsonb_typeof(c->'providerPayload'->'url') = 'string' AND c->'providerPayload'->>'url' <> '' " +
        "THEN c->'providerPayload'->>'url' END AS url, " +
        "c->>'title' AS title " +
        "FROM transfer_attempts t " +
        "JOIN workflow_runs r ON r.id = t.workflow_run_id " +
        "CROSS JOIN LATERAL jsonb_array_elements_text(" +
        "CASE WHEN jsonb_typeof(t.payload->'materializedFileIds') = 'array' THEN t.payload->'materializedFileIds' ELSE '[]'::jsonb END" +
        ") WITH ORDINALITY AS f(id, ord) " +
        "JOIN resource_snapshots s ON s.workflow_run_id = t.workflow_run_id " +
        "CROSS JOIN LATERAL jsonb_array_elements(" +
        "CASE WHEN jsonb_typeof(s.payload->'candidates') = 'array' THEN s.payload->'candidates' ELSE '[]'::jsonb END" +
        ") AS c " +
        "WHERE r.account_id = $1 AND r.connected_storage_id = $2 AND f.id = ANY($3::text[]) " +
        "AND c->>'id' = t.candidate_id " +
        "ORDER BY r.payload->>'startedAt', r.id, t.ordinal, f.ord, s.ordinal",
      [input.accountId, storage, input.fileIds],
    );
    return result.rows.map((r) => ({ fileId: String(r.file_id), url: r.url === null ? null : String(r.url), title: String(r.title ?? "") }));
  }

  async listLinkHistory(input: Parameters<UserRequestStore["listLinkHistory"]>[0]): Promise<LinkHistoryRow[]> {
    await this.ensureSchema();
    // An unbound work ("") is stored under the sentinel, never NULL (see storageFromColumn).
    const storage = input.drive === "" ? UNSCOPED_STORAGE : input.drive;
    // One row per attempt. jsonb_array_elements throws on a non-array, so a bad
    // candidates payload reads as [] (no url) instead of failing the read. fate is
    // parsed in JS, same as the other engines.
    const exclude = input.excludeRunId !== undefined;
    const params: unknown[] = [input.accountId, storage, input.titleKey, input.since];
    if (exclude) params.push(input.excludeRunId);
    const result = await this.pool.query<{ url: string | null; started_at: string | null; materialized_count: number | null; fate: unknown }>(
      "SELECT (" +
        "SELECT CASE WHEN jsonb_typeof(c.elem->'providerPayload'->'url') = 'string' AND c.elem->'providerPayload'->>'url' <> '' " +
        "THEN c.elem->'providerPayload'->>'url' END " +
        "FROM resource_snapshots s " +
        "CROSS JOIN LATERAL jsonb_array_elements(" +
        "CASE WHEN jsonb_typeof(s.payload->'candidates') = 'array' THEN s.payload->'candidates' ELSE '[]'::jsonb END" +
        ") WITH ORDINALITY AS c(elem, ord) " +
        "WHERE s.workflow_run_id = t.workflow_run_id AND c.elem->>'id' = t.candidate_id " +
        "ORDER BY s.ordinal, c.ord LIMIT 1" +
        ") AS url, " +
        "r.payload->>'startedAt' AS started_at, " +
        "CASE WHEN jsonb_typeof(t.payload->'materializedFileIds') = 'array' THEN jsonb_array_length(t.payload->'materializedFileIds') ELSE 0 END AS materialized_count, " +
        "t.payload->'fate' AS fate " +
        "FROM transfer_attempts t " +
        "JOIN workflow_runs r ON r.id = t.workflow_run_id " +
        "JOIN tracked_seasons ts ON ts.id = r.tracked_season_id AND ts.connected_storage_id = r.connected_storage_id " +
        "WHERE r.account_id = $1 AND r.connected_storage_id = $2 AND ts.media_title_id = $3 " +
        "AND r.payload->>'startedAt' >= $4" +
        (exclude ? " AND r.id <> $5" : "") +
        " ORDER BY r.payload->>'startedAt', r.id, t.ordinal",
      params,
    );
    const out: LinkHistoryRow[] = [];
    for (const row of result.rows) {
      const mapped = linkHistoryFromStored({
        url: row.url,
        startedAt: row.started_at,
        materializedCount: row.materialized_count,
        fate: row.fate,
      });
      if (mapped) out.push(mapped);
    }
    return out;
  }

  // ---- private ----

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async loadWorkflowRunSnapshot(
    executor: Queryable,
    workflowRunId: string,
  ): Promise<PersistedWorkflowRunSnapshot | null> {
    await this.ensureSchema();
    const runRow = await executor.query(
      "SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = $1",
      [workflowRunId],
    );
    const workflowRun = (runRow.rows[0]?.payload as WorkflowRun | undefined) ?? null;
    if (!workflowRun) {
      return null;
    }
    const accountId = (runRow.rows[0]?.account_id as string | undefined) ?? DEFAULT_ACCOUNT_ID;
    // Collapse the UNSCOPED_STORAGE sentinel back to null for the domain snapshot — the
    // sentinel is an internal NOT-NULL detail and must never leak into connectedStorageId
    // (matches SQLite + InMemory). The season/episode lookups below re-collapse via
    // `?? UNSCOPED_STORAGE`, so scoping stays correct.
    const rawStorage = (runRow.rows[0]?.connected_storage_id as string | null | undefined) ?? null;
    const connectedStorageId = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;
    // Scope the season to THIS run's drive: tracked_seasons PK is
    // (id, connected_storage_id), so the same season id can exist on multiple drives
    // with different per-drive payloads (storageDirectoryId, totals, status). Loading
    // by id alone could hydrate the wrong drive's season and break cross-drive isolation.
    const season = await this.selectOne<TrackedSeason>(
      executor,
      "SELECT payload FROM tracked_seasons WHERE id = $1 AND connected_storage_id = $2",
      [workflowRun.trackedSeasonId, connectedStorageId ?? UNSCOPED_STORAGE],
    );
    if (!season) {
      throw new Error(`Missing tracked season ${workflowRun.trackedSeasonId} for workflow run ${workflowRun.id}`);
    }
    const title = await this.requireTitle(executor, season);
    return withDerivedEpisodeSummaries({
      accountId,
      connectedStorageId,
      title,
      season,
      workflowRun,
      episodes: await this.selectEpisodeStates(executor, season.id, connectedStorageId ?? UNSCOPED_STORAGE),
      resourceSnapshots: await this.selectMany<ResourceSnapshot>(
        executor,
        "SELECT payload FROM resource_snapshots WHERE workflow_run_id = $1 ORDER BY ordinal",
        [workflowRun.id],
      ),
      decisions: await this.selectMany<AgentDecision>(
        executor,
        "SELECT payload FROM agent_decisions WHERE workflow_run_id = $1 ORDER BY ordinal",
        [workflowRun.id],
      ),
      transferAttempts: await this.selectMany<TransferAttempt>(
        executor,
        "SELECT payload FROM transfer_attempts WHERE workflow_run_id = $1 ORDER BY ordinal",
        [workflowRun.id],
      ),
      notifications: await this.selectMany<NotificationEvent>(
        executor,
        "SELECT payload FROM notifications WHERE workflow_run_id = $1 ORDER BY ordinal",
        [workflowRun.id],
      ),
    });
  }

  private async replaceWorkflowRunSnapshot(
    client: PoolClient,
    snapshot: PersistWorkflowRunSnapshotInput,
    /** runOnly: write the run and its child rows only — the title, season record and
     *  episode states stay as stored (a keepCurrentEpisodes reservation). */
    options: { runOnly?: boolean } = {},
  ): Promise<void> {
    // A re-persist may omit accountId/connectedStorageId (the worker finalize path
    // doesn't re-thread them). upsertWorkflowRun preserves the stored values on
    // conflict, but the season upsert + episode bucket delete/insert key on
    // (id, connected_storage_id) — falling back to the unscoped sentinel would write
    // those into a DIFFERENT bucket than reads resolve, silently dropping the update.
    // Resolve the run's stored scope first (mirrors the InMemory oracle).
    const existing = await client.query<{
      account_id: string | null;
      connected_storage_id: string | null;
    }>("SELECT account_id, connected_storage_id FROM workflow_runs WHERE id = $1", [
      snapshot.workflowRun.id,
    ]);
    const accountId =
      snapshot.accountId ?? existing.rows[0]?.account_id ?? DEFAULT_ACCOUNT_ID;
    const connectedStorageId =
      snapshot.connectedStorageId ?? existing.rows[0]?.connected_storage_id ?? UNSCOPED_STORAGE;
    const writeSeasonState = options.runOnly !== true;
    if (writeSeasonState) {
      const titleResult = await client.query<{ payload: MediaTitle }>(`INSERT INTO media_titles (id, payload) VALUES ($1, $2::jsonb)
        ON CONFLICT (id) DO UPDATE SET payload = CASE
          WHEN NOT (excluded.payload ? 'genres') AND jsonb_typeof(media_titles.payload->'genres') = 'array'
          THEN jsonb_set(excluded.payload, '{genres}', media_titles.payload->'genres') ELSE excluded.payload END
        RETURNING payload`,
      [snapshot.title.id, json(withTitleGenres(snapshot.title))]);
      if (titleResult.rows[0]?.payload) {
        snapshot.title = titleResult.rows[0].payload;
      }
      await this.upsertTrackedSeason(client, snapshot.season, accountId, connectedStorageId);
    }
    await this.upsertWorkflowRun(client, snapshot.workflowRun, accountId, connectedStorageId);
    await this.deleteWorkflowRunChildren(client, snapshot.workflowRun.id);

    if (writeSeasonState) {
      // Scope to THIS drive's episodes — never wipe another drive's episodes for the same season.
      await client.query(
        "DELETE FROM episode_states WHERE tracked_season_id = $1 AND connected_storage_id = $2",
        [snapshot.season.id, connectedStorageId],
      );
      for (const episode of snapshot.episodes) {
        await client.query(
          "INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES ($1, $2, $3, $4::jsonb)",
          [snapshot.season.id, connectedStorageId, episode.episodeCode, json(episode)],
        );
      }
    }
    // Snapshot ids are content-addressed and can legitimately recur; keep
    // persistence idempotent on the id instead of crashing on a duplicate.
    for (const [ordinal, resourceSnapshot] of snapshot.resourceSnapshots.entries()) {
      await client.query(
        "INSERT INTO resource_snapshots (id, workflow_run_id, ordinal, payload) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO NOTHING",
        [resourceSnapshot.id, snapshot.workflowRun.id, ordinal, json(resourceSnapshot)],
      );
    }
    for (const [ordinal, decision] of snapshot.decisions.entries()) {
      await client.query(
        "INSERT INTO agent_decisions (workflow_run_id, ordinal, snapshot_id, payload) VALUES ($1, $2, $3, $4::jsonb)",
        [snapshot.workflowRun.id, ordinal, decision.snapshotId, json(decision)],
      );
    }
    for (const [ordinal, attempt] of snapshot.transferAttempts.entries()) {
      await client.query(
        "INSERT INTO transfer_attempts (id, workflow_run_id, ordinal, candidate_id, payload) VALUES ($1, $2, $3, $4, $5::jsonb)",
        [attempt.id, snapshot.workflowRun.id, ordinal, attempt.candidateId, json(attempt)],
      );
    }
    for (const [ordinal, notification] of snapshot.notifications.entries()) {
      await client.query(
        "INSERT INTO notifications (id, workflow_run_id, ordinal, payload) VALUES ($1, $2, $3, $4::jsonb)",
        [notification.id, snapshot.workflowRun.id, ordinal, json(notification)],
      );
    }
  }

  private async upsertTrackedSeason(
    client: PoolClient,
    season: TrackedSeason,
    accountId: string = DEFAULT_ACCOUNT_ID,
    connectedStorageId: string | null = null,
  ): Promise<void> {
    // account_id / connected_storage_id are set on first insert and PRESERVED on
    // conflict (ownership + workspace are immutable; re-saves only update payload).
    await client.query(
      "INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES ($1, $2, $3, $4, $5::jsonb) " +
        "ON CONFLICT (id, connected_storage_id) DO UPDATE SET media_title_id = EXCLUDED.media_title_id, payload = EXCLUDED.payload",
      [season.id, season.mediaTitleId, accountId, connectedStorageId, json(season)],
    );
  }

  private async upsertWorkflowRun(
    client: PoolClient,
    workflowRun: WorkflowRun,
    accountId: string = DEFAULT_ACCOUNT_ID,
    connectedStorageId: string | null = null,
  ): Promise<void> {
    // account_id / connected_storage_id set on insert, preserved on conflict — so
    // claim/requeue/progress updates (which don't know the owner) never clobber it.
    await client.query(
      "INSERT INTO workflow_runs (id, tracked_season_id, account_id, connected_storage_id, payload) VALUES ($1, $2, $3, $4, $5::jsonb) " +
        "ON CONFLICT (id) DO UPDATE SET tracked_season_id = EXCLUDED.tracked_season_id, payload = EXCLUDED.payload",
      [workflowRun.id, workflowRun.trackedSeasonId, accountId, connectedStorageId, json(workflowRun)],
    );
  }

  private async deleteWorkflowRunChildren(
    client: PoolClient,
    workflowRunId: string,
  ): Promise<void> {
    await client.query("DELETE FROM notifications WHERE workflow_run_id = $1", [workflowRunId]);
    await client.query("DELETE FROM transfer_attempts WHERE workflow_run_id = $1", [workflowRunId]);
    await client.query("DELETE FROM agent_decisions WHERE workflow_run_id = $1", [workflowRunId]);
    // NOTE: do NOT delete agent_steps here. This runs on every saveWorkflowRunSnapshot
    // (re-persist) to clear children the snapshot RE-INSERTS. agent_steps are written
    // incrementally by the trace sink and are NOT in the snapshot, so deleting them here
    // would wipe a completed run's trace at finalize. Cross-attempt clearing is handled
    // by clearAgentSteps (sink start); true teardown is in cancel/untrack.
    await client.query("DELETE FROM resource_snapshots WHERE workflow_run_id = $1", [workflowRunId]);
  }

  private async expireStaleActiveWorkflowRuns(
    client: PoolClient,
    input: ReserveWorkflowRunInput,
  ): Promise<void> {
    if (!input.staleActiveRunStartedBefore) {
      return;
    }
    const snapshot = workflowSnapshotFromReservation(input);
    // Only expire stale runs on the SAME drive being reserved, and clear only that
    // drive's episodes — never touch another drive's runs/episodes for the season.
    const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;
    const staleRuns = (await this.selectWorkflowRuns(client, snapshot.season.id, connectedStorageId)).filter(
      (workflowRun) =>
        workflowRun.kind === snapshot.workflowRun.kind &&
        isActiveWorkflowStatus(workflowRun.status) &&
        isStaleActiveWorkflowRun(workflowRun, input.staleActiveRunStartedBefore!),
    );
    for (const staleRun of staleRuns) {
      const expiredRun = expireWorkflowRun(staleRun, input.staleFinishedAt ?? snapshot.workflowRun.startedAt);
      await this.upsertWorkflowRun(client, expiredRun);
      if (staleRun.repair) continue;
      await client.query(
        "DELETE FROM episode_states WHERE tracked_season_id = $1 AND connected_storage_id = $2",
        [snapshot.season.id, connectedStorageId],
      );
    }
  }

  private async requireTitle(executor: Queryable, season: TrackedSeason): Promise<MediaTitle> {
    const title = await this.selectOne<MediaTitle>(
      executor,
      "SELECT payload FROM media_titles WHERE id = $1",
      [season.mediaTitleId],
    );
    if (!title) {
      throw new Error(`Missing media title ${season.mediaTitleId} for tracked season ${season.id}`);
    }
    return title;
  }

  private async selectEpisodeStates(
    executor: Queryable,
    trackedSeasonId: string,
    connectedStorageId: string,
  ): Promise<EpisodeState[]> {
    const episodes = await this.selectMany<EpisodeState>(
      executor,
      "SELECT payload FROM episode_states WHERE tracked_season_id = $1 AND connected_storage_id = $2",
      [trackedSeasonId, connectedStorageId],
    );
    return episodes.sort((a, b) => episodeNumberFromCode(a.episodeCode) - episodeNumberFromCode(b.episodeCode));
  }

  private async selectWorkflowRuns(
    executor: Queryable,
    trackedSeasonId: string,
    connectedStorageId: string | null = null,
  ): Promise<WorkflowRun[]> {
    return this.selectMany<WorkflowRun>(
      executor,
      "SELECT payload FROM workflow_runs WHERE tracked_season_id = $1 " +
        "AND ($2::text IS NULL OR connected_storage_id = $2)",
      [trackedSeasonId, connectedStorageId],
    );
  }

  private async selectWorkflowRunsForTitle(
    executor: Queryable,
    mediaTitleId: string,
    accountId: string,
    connectedStorageId: string | null = null,
  ): Promise<WorkflowRun[]> {
    // media_titles is global (shared cache); ownership lives on tracked_seasons —
    // so the title-level active-run lock must be scoped to the reserving
    // (account, storage): two drives may each track the same title independently.
    return this.selectMany<WorkflowRun>(
      executor,
      "SELECT wr.payload AS payload FROM workflow_runs wr " +
        "JOIN tracked_seasons ts ON wr.tracked_season_id = ts.id " +
        "WHERE ts.media_title_id = $1 AND wr.account_id = $2 " +
        "AND ($3::text IS NULL OR wr.connected_storage_id = $3)",
      [mediaTitleId, accountId, connectedStorageId],
    );
  }

  private async allWorkflowRuns(executor: Queryable): Promise<WorkflowRun[]> {
    return this.selectMany<WorkflowRun>(executor, "SELECT payload FROM workflow_runs", []);
  }

  private async allWorkflowRunsForAccount(executor: Queryable, accountId: string): Promise<WorkflowRun[]> {
    return this.selectMany<WorkflowRun>(
      executor,
      "SELECT payload FROM workflow_runs WHERE account_id = $1",
      [accountId],
    );
  }

  private async selectOne<T>(executor: Queryable, sql: string, params: unknown[]): Promise<T | null> {
    await this.ensureSchema();
    const result = await executor.query(sql, params);
    return (result.rows[0]?.payload as T) ?? null;
  }

  private async selectMany<T>(executor: Queryable, sql: string, params: unknown[]): Promise<T[]> {
    await this.ensureSchema();
    const result = await executor.query(sql, params);
    return result.rows.map((row) => row.payload as T);
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

interface PgEpisodeCopyRow {
  tracked_season_id: string;
  episode_code: string;
  storage_id: string;
  file_ids: unknown;
  size_bytes: string | number | null;
  quality: string | null;
  run_id: string;
  recorded_at: string;
  file_status: string | null;
  verified_at: string | null;
  subtitle_files?: unknown;
  binding_source?: string | null;
}

function mapPgEpisodeCopyRow(row: PgEpisodeCopyRow): EpisodeCopy {
  const out: EpisodeCopy = {
    trackedSeasonId: String(row.tracked_season_id),
    episodeCode: String(row.episode_code),
    storageId: String(row.storage_id),
    fileIds: Array.isArray(row.file_ids) ? row.file_ids.map(String) : [],
    sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
    quality: row.quality ?? null,
    runId: String(row.run_id),
    recordedAt: String(row.recorded_at),
  };
  if (row.file_status === "missing_on_drive") {
    out.fileStatus = "missing_on_drive";
  }
  if (row.verified_at) {
    out.verifiedAt = String(row.verified_at);
  }
  const subtitleFiles = Array.isArray(row.subtitle_files)
    ? row.subtitle_files.filter(
        (f): f is { fileId: string; name: string; sizeBytes: number } =>
          Boolean(f) && typeof f.fileId === "string" && typeof f.name === "string" && typeof f.sizeBytes === "number",
      )
    : [];
  if (subtitleFiles.length > 0) {
    out.subtitleFiles = subtitleFiles;
  }
  if (
    row.binding_source === "agent" ||
    row.binding_source === "explicit_name" ||
    row.binding_source === "directory_mapper" ||
    row.binding_source === "legacy"
  ) {
    out.bindingSource = row.binding_source;
  }
  return out;
}

interface PgPlaybackProgressRow {
  account_id: string;
  tmdb_id: number | string;
  media_type: string;
  season_number: number | string;
  episode_number: number | string;
  position_ticks: number | string;
  duration_ticks: number | string;
  played: boolean;
  play_count: number | string;
  last_played_at: string;
  reset_at: string | null;
}

function mapPgPlaybackProgressRow(row: PgPlaybackProgressRow): PlaybackProgress {
  return {
    accountId: String(row.account_id),
    tmdbId: Number(row.tmdb_id),
    mediaType: row.media_type as MediaType,
    seasonNumber: Number(row.season_number),
    episodeNumber: Number(row.episode_number),
    positionTicks: Number(row.position_ticks),
    durationTicks: Number(row.duration_ticks),
    played: Boolean(row.played),
    playCount: Number(row.play_count),
    lastPlayedAt: String(row.last_played_at),
    ...(row.reset_at == null ? {} : { resetAt: row.reset_at }),
  };
}

interface PgLocalSubtitleRow {
  id: string;
  account_id: string;
  tmdb_id: number | string;
  media_type: string;
  season_number: number | string;
  episode_code: string;
  file_name: string;
  storage_key: string;
  ext: string;
  codec: string;
  language: string;
  title: string;
  is_forced: boolean;
  is_hearing_impaired: boolean;
  size_bytes: number | string;
  sha256: string;
  source: string;
  source_ref: string | null;
  created_at: string;
}

function mapPgLocalSubtitleRow(row: PgLocalSubtitleRow): LocalSubtitle {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    tmdbId: Number(row.tmdb_id),
    mediaType: row.media_type as MediaType,
    seasonNumber: Number(row.season_number),
    episodeCode: String(row.episode_code),
    fileName: String(row.file_name),
    storageKey: String(row.storage_key),
    ext: row.ext as LocalSubtitleExt,
    codec: row.codec as LocalSubtitleCodec,
    language: String(row.language),
    title: String(row.title),
    isForced: Boolean(row.is_forced),
    isHearingImpaired: Boolean(row.is_hearing_impaired),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    source: row.source as LocalSubtitleSource,
    ...(row.source_ref ? { sourceRef: String(row.source_ref) } : {}),
    createdAt: String(row.created_at),
  };
}

function accountFromRow(row: Record<string, unknown>): Account {
  return {
    id: String(row.id),
    username: String(row.username),
    passwordHash: String(row.password_hash),
    groupId: (row.group_id as string | null | undefined) ?? null,
    isOwner: Boolean(row.is_owner),
    createdAt: String(row.created_at),
  };
}

function connectedStorageFromRow(row: Record<string, unknown>): ConnectedStorage {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    provider: String(row.provider),
    providerUid: String(row.provider_uid),
    label: (row.label as string | null | undefined) ?? null,
    payload: row.payload,
    rootCid: (row.root_cid as string | null | undefined) ?? null,
    moviesCid: (row.movies_cid as string | null | undefined) ?? null,
    tvCid: (row.tv_cid as string | null | undefined) ?? null,
    animeCid: (row.anime_cid as string | null | undefined) ?? null,
    status: (row.status as "active" | "frozen" | null | undefined) ?? "active",
    frozenReason: (row.frozen_reason as string | null | undefined) ?? null,
    frozenAt: (row.frozen_at as string | null | undefined) ?? null,
    createdAt: String(row.created_at),
  };
}

/** processing(runId) → pending (urgent or not), on the pool or inside a transaction. */
async function releaseUserMessagesWith(db: Pick<PoolClient, "query">, runId: string, now: string, urgent: boolean): Promise<void> {
  await db.query(
    "UPDATE user_messages SET status = 'pending', urgent = $3, run_id = NULL, updated_at = $1 WHERE run_id = $2 AND status = 'processing'",
    [now, runId, urgent],
  );
}

/** Transaction-scoped lock on one work's user messages (create vs claim). */
async function lockUserMessageWork(client: PoolClient, scope: UserMessageScope): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `user_messages:${scope.accountId}:${scope.drive}:${scope.titleKey}`,
  ]);
}

/** Transaction-scoped lock on one title's runs on one drive, taken first by a
 *  title-exclusive (or requireTrackedSeason) reservation and by untrackTitle, so
 *  neither decides on rows the other is changing. A null drive and the unscoped
 *  sentinel are the same rows, so they are the same lock. */
async function lockWorkflowTitle(
  client: PoolClient,
  accountId: string,
  connectedStorageId: string | null | undefined,
  mediaTitleId: string,
): Promise<void> {
  const drive = connectedStorageId === UNSCOPED_STORAGE ? "" : (connectedStorageId ?? "");
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`workflow_title:${accountId}:${drive}:${mediaTitleId}`]);
}

/** This work's pending messages → not urgent (they wait for the patrol), on the pool or
 *  inside a transaction. Returns how many changed. */
async function clearUserMessagesUrgentWith(db: Pick<PoolClient, "query">, work: UserMessageScope, now: string): Promise<number> {
  const result = await db.query(
    "UPDATE user_messages SET urgent = false, updated_at = $1 WHERE account_id = $2 AND drive = $3 AND title_key = $4 AND status = 'pending' AND urgent",
    [now, work.accountId, work.drive, work.titleKey],
  );
  return result.rowCount ?? 0;
}

/** The work (account, drive, title) of a stored run: its own row plus its season's. */
async function workOfRunWith(db: Pick<PoolClient, "query">, runId: string): Promise<UserMessageScope | null> {
  const result = await db.query<{ account_id: string | null; connected_storage_id: string | null; media_title_id: string }>(
    "SELECT r.account_id, r.connected_storage_id, s.media_title_id FROM workflow_runs r " +
      "JOIN tracked_seasons s ON s.id = r.tracked_season_id AND s.connected_storage_id = r.connected_storage_id WHERE r.id = $1",
    [runId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const storage = row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id;
  return { accountId: row.account_id ?? DEFAULT_ACCOUNT_ID, drive: userMessageDrive(storage), titleKey: row.media_title_id };
}

interface PgTmdbEnrichmentRow {
  tmdb_kind: string;
  tmdb_id: number | string;
  season_number: number | string;
  payload: unknown;
  fetched_at: string;
}

function mapPgTmdbEnrichmentRow(row: PgTmdbEnrichmentRow): TmdbEnrichmentRecord | null {
  return decodeTmdbEnrichmentRow({
    tmdbKind: row.tmdb_kind,
    tmdbId: row.tmdb_id,
    seasonNumber: row.season_number,
    payload: row.payload,
    fetchedAt: row.fetched_at,
  });
}
