import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { siblingSchedule } from "./season-sync.js";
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
} from "./domain.js";
import type {
  AgentDecision,
  AgentStep,
  CrossDriveEpisodeOwnership,
  DriveSpaceCacheEntry,
  EpisodeCopy,
  EpisodeCopyFileStatus,
  EpisodeState,
  LocalSubtitle,
  LocalSubtitleCodec,
  LocalSubtitleExt,
  LocalSubtitleSource,
  MediaTitle,
  MediaType,
  MuseChannel,
  MuseMessageRecord,
  MuseSpaceRecord,
  MuseThreadRecord,
  NotificationEvent,
  PlaybackProgress,
  ResourceSnapshot,
  TmdbEnrichmentKind,
  TmdbEnrichmentMeta,
  TmdbEnrichmentRecord,
  TrackedSeason,
  TransferAttempt,
  UserMemoryRecord,
  WorkflowKind,
  WorkflowRun,
  WorkflowRunProgress,
} from "./domain.js";
import type { DeadLink } from "./acquisition-v2/dead-links.js";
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
import { MAGNET_DEAD_LINK_TTL_MS } from "./acquisition-v2/dead-links.js";
import { LAN_AUTH_SETTING_KEY, type BrowserAccessChange } from "./account-credentials.js";
import type {
  Account,
  ConnectedStorage,
  Session,
  UpsertConnectedStorageInput,
} from "./account-credentials.js";
import { normalizeScope, scopeMatches, type ScopeArg, type WorkflowScope } from "./workflow-scope.js";
import {
  claimableQueuedRuns,
  claimWorkflowRun,
  cloneWorkflowValue,
  compareTrackedSeasonStates,
  DuplicateUsernameError,
  expireWorkflowRun,
  workflowRunActivitySql,
  type WorkflowRunActivity,
  type WorkflowRunActivityQuery,
  isActiveWorkflowStatus,
  isPrunableFinishedRun,
  isQueueClaimableKind,
  isSameRunningReservation,
  isStaleActiveWorkflowRun,
  MUSE_THREAD_EPOCH_SETTING_KEY,
  MUSE_TOOL_CALL_SETTING_PREFIX,
  MUSE_VALID_SQL_PREDICATE,
  SYNC_LOCAL_PRESENCE_SQL,
  credentialRowsSql, credentialUpdate, type CredentialRow,
  SYNC_PROJECTION_TABLES, syncProjectionColumns, type SyncProjectionTable, type SyncProjectionRow,
  readSyncProjectionSql, syncProjectionTables, syncProjectionStatements, SYNC_LOCAL_CONFIG_KEY, SYNC_DRIVE_ALIASES_KEY, SYNC_STATE_SELECT, syncStateWriteStatement, syncPortableDriveKey, type SyncStateResetGuard,
  type SyncProjection, type SyncProjectionCommit, type SyncStateKey, type SyncStateRow, type SyncStateWrite, type SyncStateReceipt,
  buildMuseMessageSearchSnippet,
  escapeSqlLike,
  extractSearchableMuseMessageText,
  isPrunableMuseToolCallSetting,
  matchesMuseSearchTokens,
  normalizeMuseSpaceKind,
  parseMuseSearchTokens,
  passesQueuedRunDriveFilter,
  recoverOrphanRunningRun,
  reservationRequiresTrackedSeason,
  tearsDownTrackingOnCancel,
  retriedWorkflowRun,
  seasonScopeKey,
  titleBlockFilter,
  UNSCOPED_STORAGE,
  validateWorkflowRunSnapshot,
  findStagingRecoveryIn,
  withDerivedEpisodeSummaries,
  WorkflowRunReservationLostError,
  workflowSnapshotFromReservation,
  type MuseMessageSearchHit,
} from "./repository.js";
import type {
  GenreIndexFill, GenreIndexTarget,
  PersistedWorkflowRunSnapshot,
  PersistWorkflowRunSnapshotInput,
  QueuedRunDriveFilter,
  ReserveWorkflowRunInput,
  SaveWorkflowRunSnapshotInput,
  PlaybackSeason,
  PlaybackSeasonScope,
  TrackedSeasonState,
  WorkflowRepository,
  WorkflowRunReservationResult,
} from "./repository.js";

/**
 * The SQLite schema mirrors the Postgres schema (`packages/workflow/src/postgres.ts`),
 * with `text` payload columns instead of `jsonb` (SQLite has no jsonb; payloads are
 * JSON.stringify'd text). The tree-model scope columns (account_id,
 * connected_storage_id) and the composite primary keys that Postgres reaches through
 * a chain of idempotent ALTERs are declared inline here — a fresh SQLite database
 * needs the FINAL shape up front, not the migration steps. The acct_default seed row
 * matches Postgres so later tasks behave identically.
 */
export const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS media_titles (
    id text PRIMARY KEY,
    payload text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tracked_seasons (
    id text NOT NULL,
    media_title_id text NOT NULL,
    account_id text NOT NULL DEFAULT 'acct_default',
    connected_storage_id text NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (id, connected_storage_id)
  );
  CREATE INDEX IF NOT EXISTS media_titles_tmdb_type ON media_titles (json_extract(payload, '$.tmdbId'), json_extract(payload, '$.type'));
  CREATE INDEX IF NOT EXISTS tracked_seasons_title_account ON tracked_seasons (media_title_id, account_id);
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id text PRIMARY KEY,
    tracked_season_id text NOT NULL,
    account_id text NOT NULL DEFAULT 'acct_default',
    connected_storage_id text NOT NULL,
    payload text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS episode_states (
    tracked_season_id text NOT NULL,
    connected_storage_id text NOT NULL,
    episode_code text NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (tracked_season_id, connected_storage_id, episode_code)
  );
  CREATE TABLE IF NOT EXISTS resource_snapshots (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal integer NOT NULL,
    payload text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_decisions (
    workflow_run_id text NOT NULL,
    ordinal integer NOT NULL,
    snapshot_id text NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (workflow_run_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS agent_steps (
    workflow_run_id text NOT NULL,
    ordinal integer NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (workflow_run_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS transfer_attempts (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal integer NOT NULL,
    candidate_id text NOT NULL,
    payload text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id text PRIMARY KEY,
    workflow_run_id text NOT NULL,
    ordinal integer NOT NULL,
    payload text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    key text PRIMARY KEY,
    value text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS account_settings (
    account_id text NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (account_id, key)
  );
  CREATE INDEX IF NOT EXISTS account_settings_key_prefix ON account_settings (key, substr(value, 1, 64));
  DROP INDEX IF EXISTS account_settings_key_value;
  CREATE TABLE IF NOT EXISTS dead_links (
    key text PRIMARY KEY,
    kind text NOT NULL,
    reason text NOT NULL,
    permanent integer NOT NULL DEFAULT 1,
    expires_at text,
    recorded_at text NOT NULL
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
    urgent integer NOT NULL DEFAULT 0,
    run_id text,
    reply text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    processed_at text
  );
  CREATE INDEX IF NOT EXISTS user_messages_work ON user_messages (account_id, drive, title_key, status);
  CREATE INDEX IF NOT EXISTS user_messages_pending ON user_messages (status, urgent);
  CREATE INDEX IF NOT EXISTS user_messages_run ON user_messages (run_id);
  CREATE INDEX IF NOT EXISTS workflow_runs_season_account ON workflow_runs (tracked_season_id, account_id);
  CREATE INDEX IF NOT EXISTS notifications_workflow_run ON notifications (workflow_run_id);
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
    size_bytes integer,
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
    size_bytes integer,
    run_id text NOT NULL,
    recorded_at text NOT NULL,
    PRIMARY KEY (account_id, drive, title_key, episode)
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id text PRIMARY KEY,
    username text UNIQUE NOT NULL,
    password_hash text NOT NULL DEFAULT '',
    group_id text,
    is_owner integer NOT NULL DEFAULT 0,
    created_at text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    expires_at text NOT NULL,
    created_at text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS connected_storages (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    provider text NOT NULL,
    provider_uid text NOT NULL,
    label text,
    payload text NOT NULL,
    root_cid text,
    movies_cid text,
    tv_cid text,
    anime_cid text,
    status text NOT NULL DEFAULT 'active',
    frozen_reason text,
    frozen_at text,
    created_at text NOT NULL,
    UNIQUE (provider, provider_uid)
  );
  CREATE TABLE IF NOT EXISTS drive_space_cache (
    storage_id text PRIMARY KEY,
    total_bytes integer NOT NULL,
    used_bytes integer NOT NULL,
    probed_at text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS episode_copies (
    tracked_season_id text NOT NULL,
    episode_code text NOT NULL,
    storage_id text NOT NULL,
    file_ids text NOT NULL,
    size_bytes integer,
    quality text,
    run_id text NOT NULL,
    recorded_at text NOT NULL,
    file_status text NOT NULL DEFAULT 'present',
    verified_at text,
    subtitle_files text NOT NULL DEFAULT '[]',
    binding_source text,
    PRIMARY KEY (tracked_season_id, episode_code, storage_id)
  );
  CREATE TABLE IF NOT EXISTS playback_progress (
    account_id text NOT NULL,
    tmdb_id integer NOT NULL,
    media_type text NOT NULL,
    season_number integer NOT NULL,
    episode_number integer NOT NULL,
    position_ticks integer NOT NULL DEFAULT 0,
    duration_ticks integer NOT NULL DEFAULT 0,
    played integer NOT NULL DEFAULT 0,
    play_count integer NOT NULL DEFAULT 0,
    last_played_at text NOT NULL,
    PRIMARY KEY (account_id, tmdb_id, media_type, season_number, episode_number)
  );
  CREATE TABLE IF NOT EXISTS playback_writers (
    account_id text NOT NULL,
    media_namespace text NOT NULL,
    tmdb_id integer NOT NULL,
    season_number integer NOT NULL,
    episode_number integer NOT NULL,
    source text NOT NULL,
    session_id text NOT NULL,
    generation integer NOT NULL DEFAULT 0,
    last_order integer,
    terminal integer NOT NULL DEFAULT 0,
    resumed integer NOT NULL DEFAULT 0,
    last_receipt_json text,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, media_namespace, tmdb_id, season_number, episode_number)
  );
  CREATE TABLE IF NOT EXISTS playback_writer_sessions (
    account_id text NOT NULL,
    media_namespace text NOT NULL,
    tmdb_id integer NOT NULL,
    season_number integer NOT NULL,
    episode_number integer NOT NULL,
    source text NOT NULL,
    session_id text NOT NULL,
    generation integer NOT NULL DEFAULT 0,
    last_order integer,
    terminal integer NOT NULL DEFAULT 0,
    resumed integer NOT NULL DEFAULT 0,
    retired integer NOT NULL DEFAULT 0,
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
    tmdb_id integer NOT NULL,
    media_type text NOT NULL,
    season_number integer NOT NULL,
    episode_code text NOT NULL,
    file_name text NOT NULL,
    storage_key text NOT NULL,
    ext text NOT NULL,
    codec text NOT NULL,
    language text NOT NULL,
    title text NOT NULL,
    is_forced integer NOT NULL DEFAULT 0,
    is_hearing_impaired integer NOT NULL DEFAULT 0,
    size_bytes integer NOT NULL DEFAULT 0,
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
    tmdb_id integer NOT NULL,
    season_number integer NOT NULL,
    payload text NOT NULL,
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
  CREATE TABLE IF NOT EXISTS muse_spaces (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL DEFAULT 'custom',
    spec_json text NOT NULL,
    pinned integer NOT NULL DEFAULT 0,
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
  INSERT INTO accounts (id, username, password_hash, is_owner, created_at)
    VALUES ('acct_default', 'default', '', 1, '1970-01-01T00:00:00.000Z')
    ON CONFLICT (id) DO NOTHING;
`;

// Use the (season, drive) prefix of the episode primary key, including for
// unbound drives. json() embeds objects instead of double-encoding each one.
const SEASON_EPISODES_SQL = `(SELECT json_group_array(json(e.payload)) FROM episode_states e
  WHERE e.tracked_season_id = s.id AND e.connected_storage_id = s.connected_storage_id)`;

function parseSeasonEpisodes(payload: string): EpisodeState[] {
  return (JSON.parse(payload) as EpisodeState[])
    .sort((a, b) => episodeNumberFromCode(a.episodeCode) - episodeNumberFromCode(b.episodeCode));
}

// Lazy-load the native better-sqlite3 at CALL time (the desktop path), NOT at module
// evaluation time. This keeps `import "@media-track/workflow"` (container, Vercel
// serverless demo — Postgres-only) free of the native module, so those paths never pay
// the native load and can't hard-crash on a platform where better-sqlite3 isn't built.
const requireNative = createRequire(import.meta.url);

export function createSqliteWorkflowRepository(options: { path: string }): SqliteWorkflowRepository {
  let DatabaseCtor: typeof import("better-sqlite3");
  try {
    DatabaseCtor = requireNative("better-sqlite3") as typeof import("better-sqlite3");
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(
      "SQLite mode is enabled (MEDIA_TRACK_SQLITE_PATH is set) but the optional native " +
        "dependency 'better-sqlite3' could not be loaded. Install it (e.g. `npm install` " +
        "without --no-optional) and ensure it is built for this platform's Node/Electron ABI " +
        `(desktop builds: @electron/rebuild). Original error: ${cause}`,
      { cause: error },
    );
  }
  return new SqliteWorkflowRepository(new DatabaseCtor(options.path));
}

// better-sqlite3 treats ?NNN as named placeholders.
function bindSync(values: unknown[]) {
  const bindings: Record<number, unknown> = {};
  for (let i = 0; i < values.length; i++) bindings[i + 1] = values[i];
  return bindings;
}

function orderProjection(table: SyncProjectionTable, rows: SyncProjectionRow[]) {
  const keys = SYNC_PROJECTION_TABLES[table][0].split(" ");
  return rows.sort((a, b) => {
    for (const key of keys) {
      const x = a[key], y = b[key];
      if (x === y) continue;
      if (typeof x === "number" && typeof y === "number") return x - y;
      // SQLite's default BINARY collation orders UTF-8, not UTF-16.
      const left = String(x), right = String(y);
      if (!/[\uD800-\uDFFF]/.test(left) && !/[\uD800-\uDFFF]/.test(right)) return left < right ? -1 : 1;
      return Buffer.compare(Buffer.from(left), Buffer.from(right));
    }
    return 0;
  });
}

export class SqliteWorkflowRepository implements WorkflowRepository {
  private readonly syncStatements = new Map<string, Database.Statement>();
  private readonly snapshots = new WeakMap<SyncProjection, { accountId: string; version: number; writes: number }>();

  private syncStatement(sql: string) {
    let statement = this.syncStatements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      if (this.syncStatements.size >= 128) this.syncStatements.delete(this.syncStatements.keys().next().value!);
      this.syncStatements.set(sql, statement);
    }
    return statement;
  }

  constructor(private readonly db: Database.Database) {
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    // The retired full-value settings index can contain plaintext credentials.
    const secureDelete = this.db.pragma("secure_delete", { simple: true });
    this.db.pragma("secure_delete = ON");
    this.db.exec(SQLITE_SCHEMA);
    this.db.pragma("secure_delete = " + secureDelete);
    this.ensureMigrations();
  }

  /** Idempotent column migrations for existing on-disk SQLite databases (e.g. Electron installs). */
  private ensureMigrations(): void {
    this.db.transaction(() => {
      const sessionCols = this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
      if (!sessionCols.some(c => c.name === "remote_device")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN remote_device TEXT");
      }
      for (const column of ["remote_entry", "remote_origin"]) {
        if (!sessionCols.some(c => c.name === column)) {
          this.db.exec("ALTER TABLE sessions ADD COLUMN " + column + " TEXT");
        }
      }
      this.db.exec("DELETE FROM sessions WHERE remote_entry IS NULL OR remote_entry NOT IN ('opentunnel', 'proxy', 'lan') OR remote_origin IS NULL");
    }).immediate();
    const progressColumns = this.db.prepare("PRAGMA table_info(playback_progress)").all() as Array<{ name: string }>;
    if (!progressColumns.some(c => c.name === "reset_at")) this.db.exec("ALTER TABLE playback_progress ADD COLUMN reset_at TEXT");
    const copyCols = new Set(
      (this.db.prepare("PRAGMA table_info(episode_copies)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!copyCols.has("file_status")) {
      this.db.exec("ALTER TABLE episode_copies ADD COLUMN file_status text NOT NULL DEFAULT 'present'");
    }
    if (!copyCols.has("verified_at")) {
      this.db.exec("ALTER TABLE episode_copies ADD COLUMN verified_at text");
    }
    if (!copyCols.has("subtitle_files")) {
      this.db.exec("ALTER TABLE episode_copies ADD COLUMN subtitle_files text NOT NULL DEFAULT '[]'");
    }
    if (!copyCols.has("binding_source")) {
      this.db.exec("ALTER TABLE episode_copies ADD COLUMN binding_source text");
    }
    const museThreadCols = new Set(
      (this.db.prepare("PRAGMA table_info(muse_threads)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!museThreadCols.has("compacted_through_created_at")) {
      this.db.exec(
        "ALTER TABLE muse_threads ADD COLUMN compacted_through_created_at text NOT NULL DEFAULT ''",
      );
    }
    if (!museThreadCols.has("last_prompt_tokens")) {
      this.db.exec("ALTER TABLE muse_threads ADD COLUMN last_prompt_tokens integer NOT NULL DEFAULT 0");
    }
  }

  close(): void {
    this.syncStatements.clear();
    this.db.close();
  }

  async saveWorkflowRunSnapshot(input: SaveWorkflowRunSnapshotInput): Promise<void> {
    const { keepCurrentEpisodes, requireTrackedSeason, expectedRunning, ...rest } = input;
    validateWorkflowRunSnapshot(rest);
    const snapshot = cloneWorkflowValue(rest);
    const requireTracked = reservationRequiresTrackedSeason({
      ...(requireTrackedSeason === true ? { requireTrackedSeason: true } : {}),
      ...(keepCurrentEpisodes === true ? { keepCurrentEpisodes: true } : {}),
    });
    // better-sqlite3 transactions are synchronous — the check and the write
    // commit together, so an untrack cannot land between them.
    const save = this.db.transaction(() => {
      const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;
      if (expectedRunning) {
        const row = this.db.prepare("SELECT payload FROM workflow_runs WHERE id = ? AND account_id = ? AND connected_storage_id = ?")
          .get(snapshot.workflowRun.id, snapshot.accountId ?? DEFAULT_ACCOUNT_ID, connectedStorageId) as { payload: string } | undefined;
        const current = row && JSON.parse(row.payload) as WorkflowRun;
        if (!isSameRunningReservation(current, expectedRunning)) throw new WorkflowRunReservationLostError();
      }
      if (requireTracked) {
        const tracked = this.db
          .prepare("SELECT 1 FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
          .get(snapshot.season.id, connectedStorageId);
        if (tracked === undefined) return;
      }
      this.replaceWorkflowRunSnapshot(snapshot, { runOnly: keepCurrentEpisodes === true });
    });
    if (expectedRunning) save.immediate();
    else save();
  }

  async reserveWorkflowRun(input: ReserveWorkflowRunInput): Promise<WorkflowRunReservationResult> {
    const snapshot = cloneWorkflowValue(workflowSnapshotFromReservation(input));
    validateWorkflowRunSnapshot(snapshot);
    const accountId = snapshot.accountId ?? DEFAULT_ACCOUNT_ID;
    const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;

    const blocksTitle = titleBlockFilter(input);
    return this.db.transaction((): WorkflowRunReservationResult => {
      // Before anything is written. The transaction is synchronous, so untrackTitle
      // (also one synchronous transaction) runs wholly before or after this.
      if (
        reservationRequiresTrackedSeason(input) &&
        this.db
          .prepare("SELECT 1 FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
          .get(snapshot.season.id, connectedStorageId) === undefined
      ) {
        return { status: "not_tracked" };
      }
      this.expireStaleActiveWorkflowRuns(input);

      if (blocksTitle) {
        const titleActive = this.selectWorkflowRunsForTitle(
          snapshot.season.mediaTitleId,
          accountId,
          connectedStorageId,
        )
          .filter((workflowRun) => isActiveWorkflowStatus(workflowRun.status) && blocksTitle(workflowRun))
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
        if (titleActive) {
          const activeSnapshot = this.loadSnapshot(titleActive.id);
          if (!activeSnapshot) {
            throw new Error(`Missing active workflow run ${titleActive.id}`);
          }
          return { status: "already_active", snapshot: activeSnapshot };
        }
      }

      const activeRun = this.selectWorkflowRuns(snapshot.season.id, connectedStorageId)
        .filter(
          (workflowRun) =>
            workflowRun.kind === snapshot.workflowRun.kind && isActiveWorkflowStatus(workflowRun.status),
        )
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
      if (activeRun) {
        const activeSnapshot = this.loadSnapshot(activeRun.id);
        if (!activeSnapshot) {
          throw new Error(`Missing active workflow run ${activeRun.id}`);
        }
        return { status: "already_active", snapshot: activeSnapshot };
      }

      const existingEpisodes = this.selectEpisodeStates(snapshot.season.id, connectedStorageId);
      if (input.blockIfEpisodeStatesExist === true && existingEpisodes.length > 0) {
        return { status: "already_has_episode_state", episodes: existingEpisodes };
      }

      if (input.keepCurrentEpisodes === true) {
        // Only the run: the title, season record and episode states are not written at
        // all (see postgres.ts). The reply is the run as stored, with the season's current state.
        this.replaceWorkflowRunSnapshot(snapshot, { runOnly: true });
        const reserved = this.loadSnapshot(snapshot.workflowRun.id);
        if (!reserved) {
          throw new Error(`Missing reserved workflow run ${snapshot.workflowRun.id}`);
        }
        return { status: "reserved", snapshot: reserved };
      }

      this.replaceWorkflowRunSnapshot(snapshot);
      if (input.refreshSiblingSchedules) {
        const siblings = this.db.prepare(`SELECT payload, connected_storage_id FROM tracked_seasons
          WHERE account_id = ? AND media_title_id = ? AND json_extract(payload, '$.seasonNumber') = ? AND connected_storage_id <> ?`)
          .all(accountId, snapshot.season.mediaTitleId, snapshot.season.seasonNumber, connectedStorageId) as
          Array<{ payload: string; connected_storage_id: string }>;
        const saveEpisode = this.db.prepare(`INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload)
          VALUES (?, ?, ?, ?) ON CONFLICT (tracked_season_id, connected_storage_id, episode_code)
          DO UPDATE SET payload = excluded.payload WHERE episode_states.payload <> excluded.payload`);
        for (const { payload, connected_storage_id: drive } of siblings) {
          const prior = JSON.parse(payload) as TrackedSeason;
          const next = siblingSchedule(prior, this.selectEpisodeStates(prior.id, drive), snapshot);
          this.upsertTrackedSeason(next.season, accountId, drive);
          for (const ep of next.episodes) saveEpisode.run(prior.id, drive, ep.episodeCode, JSON.stringify(ep));
        }
      }
      return {
        status: "reserved",
        snapshot: withDerivedEpisodeSummaries(cloneWorkflowValue(snapshot)),
      };
    })();
  }

  async getWorkflowRunSnapshot(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot | null> {
    const scope = normalizeScope(scopeArg);
    const snapshot = this.loadSnapshot(workflowRunId);
    if (
      !snapshot ||
      snapshot.accountId !== scope.accountId ||
      (scope.connectedStorageId != null && snapshot.connectedStorageId !== scope.connectedStorageId)
    ) {
      return null;
    }
    return snapshot;
  }

  // ----- snapshot persist + reserve helpers (mirror postgres.ts) -----

  private loadSnapshot(workflowRunId: string): PersistedWorkflowRunSnapshot | null {
    const runRow = this.db
      .prepare("SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = ?")
      .get(workflowRunId) as
      | { payload: string; account_id: string; connected_storage_id: string | null }
      | undefined;
    if (!runRow) {
      return null;
    }
    const workflowRun = JSON.parse(runRow.payload) as WorkflowRun;
    const accountId = runRow.account_id ?? DEFAULT_ACCOUNT_ID;
    // Collapse the UNSCOPED_STORAGE sentinel back to null for the domain snapshot.
    const rawStorage = runRow.connected_storage_id ?? null;
    const connectedStorageId = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;

    // Scope the season to THIS run's drive: tracked_seasons PK is
    // (id, connected_storage_id), so the same season id can exist on multiple drives
    // with different per-drive payloads (storageDirectoryId, totals, status). Loading
    // by id alone could hydrate the wrong drive's season and break cross-drive isolation.
    const seasonRow = this.db
      .prepare("SELECT payload FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
      .get(workflowRun.trackedSeasonId, rawStorage ?? UNSCOPED_STORAGE) as { payload: string } | undefined;
    if (!seasonRow) {
      throw new Error(
        `Missing tracked season ${workflowRun.trackedSeasonId} for workflow run ${workflowRun.id}`,
      );
    }
    const season = JSON.parse(seasonRow.payload) as TrackedSeason;

    const titleRow = this.db
      .prepare("SELECT payload FROM media_titles WHERE id = ?")
      .get(season.mediaTitleId) as { payload: string } | undefined;
    if (!titleRow) {
      throw new Error(`Missing media title ${season.mediaTitleId} for tracked season ${season.id}`);
    }
    const title = JSON.parse(titleRow.payload) as MediaTitle;

    return withDerivedEpisodeSummaries({
      accountId,
      connectedStorageId,
      title,
      season,
      workflowRun,
      episodes: this.selectEpisodeStates(season.id, rawStorage ?? UNSCOPED_STORAGE),
      resourceSnapshots: this.selectChildPayloads<ResourceSnapshot>(
        "SELECT payload FROM resource_snapshots WHERE workflow_run_id = ? ORDER BY ordinal",
        workflowRun.id,
      ),
      decisions: this.selectChildPayloads<AgentDecision>(
        "SELECT payload FROM agent_decisions WHERE workflow_run_id = ? ORDER BY ordinal",
        workflowRun.id,
      ),
      transferAttempts: this.selectChildPayloads<TransferAttempt>(
        "SELECT payload FROM transfer_attempts WHERE workflow_run_id = ? ORDER BY ordinal",
        workflowRun.id,
      ),
      notifications: this.selectChildPayloads<NotificationEvent>(
        "SELECT payload FROM notifications WHERE workflow_run_id = ? ORDER BY ordinal",
        workflowRun.id,
      ),
    });
  }

  private selectChildPayloads<T>(sql: string, workflowRunId: string): T[] {
    const rows = this.db.prepare(sql).all(workflowRunId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as T);
  }

  private replaceWorkflowRunSnapshot(
    snapshot: PersistWorkflowRunSnapshotInput,
    /** runOnly: write the run and its child rows only — the title, season record and
     *  episode states stay as stored (a keepCurrentEpisodes reservation). */
    options: { runOnly?: boolean } = {},
  ): void {
    // A re-persist may omit accountId/connectedStorageId (the worker finalize path
    // doesn't re-thread them). upsertWorkflowRun preserves the stored values on
    // conflict, but the season upsert + episode bucket delete/insert below key on
    // (id, connected_storage_id) — falling back to the unscoped sentinel here would
    // write those into a DIFFERENT bucket than subsequent reads resolve, silently
    // dropping the update. Resolve the run's stored scope first (mirrors the
    // InMemory oracle in repository.ts saveWorkflowRunSnapshot).
    const existing = this.db
      .prepare("SELECT account_id, connected_storage_id FROM workflow_runs WHERE id = ?")
      .get(snapshot.workflowRun.id) as
      | { account_id: string | null; connected_storage_id: string | null }
      | undefined;
    const accountId = snapshot.accountId ?? existing?.account_id ?? DEFAULT_ACCOUNT_ID;
    const connectedStorageId =
      snapshot.connectedStorageId ?? existing?.connected_storage_id ?? UNSCOPED_STORAGE;
    const writeSeasonState = options.runOnly !== true;

    if (writeSeasonState) {
      const titleRow = this.db
        .prepare(
          `INSERT INTO media_titles (id, payload) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET payload = CASE
            WHEN json_type(excluded.payload, '$.genres') IS NULL AND json_type(media_titles.payload, '$.genres') = 'array'
            THEN json_set(excluded.payload, '$.genres', json_extract(media_titles.payload, '$.genres')) ELSE excluded.payload END
           RETURNING payload`,
        )
        .get(snapshot.title.id, JSON.stringify(withTitleGenres(snapshot.title))) as { payload: string } | undefined;
      if (titleRow?.payload) {
        snapshot.title = JSON.parse(titleRow.payload) as MediaTitle;
      }
      this.upsertTrackedSeason(snapshot.season, accountId, connectedStorageId);
    }
    this.upsertWorkflowRun(snapshot.workflowRun, accountId, connectedStorageId);
    this.deleteWorkflowRunChildren(snapshot.workflowRun.id);

    if (writeSeasonState) {
      // Scope to THIS drive's episodes — never wipe another drive's episodes for the season.
      this.db
        .prepare("DELETE FROM episode_states WHERE tracked_season_id = ? AND connected_storage_id = ?")
        .run(snapshot.season.id, connectedStorageId);
      const insertEpisode = this.db.prepare(
        "INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES (?, ?, ?, ?)",
      );
      for (const episode of snapshot.episodes) {
        insertEpisode.run(
          snapshot.season.id,
          connectedStorageId,
          episode.episodeCode,
          JSON.stringify(episode),
        );
      }
    }
    // Snapshot ids are content-addressed and can legitimately recur; keep
    // persistence idempotent on the id instead of crashing on a duplicate.
    const insertSnapshot = this.db.prepare(
      "INSERT INTO resource_snapshots (id, workflow_run_id, ordinal, payload) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
    );
    snapshot.resourceSnapshots.forEach((resourceSnapshot, ordinal) => {
      insertSnapshot.run(
        resourceSnapshot.id,
        snapshot.workflowRun.id,
        ordinal,
        JSON.stringify(resourceSnapshot),
      );
    });
    const insertDecision = this.db.prepare(
      "INSERT INTO agent_decisions (workflow_run_id, ordinal, snapshot_id, payload) VALUES (?, ?, ?, ?)",
    );
    snapshot.decisions.forEach((decision, ordinal) => {
      insertDecision.run(snapshot.workflowRun.id, ordinal, decision.snapshotId, JSON.stringify(decision));
    });
    const insertTransfer = this.db.prepare(
      "INSERT INTO transfer_attempts (id, workflow_run_id, ordinal, candidate_id, payload) VALUES (?, ?, ?, ?, ?)",
    );
    snapshot.transferAttempts.forEach((attempt, ordinal) => {
      insertTransfer.run(
        attempt.id,
        snapshot.workflowRun.id,
        ordinal,
        attempt.candidateId,
        JSON.stringify(attempt),
      );
    });
    const insertNotification = this.db.prepare(
      "INSERT INTO notifications (id, workflow_run_id, ordinal, payload) VALUES (?, ?, ?, ?)",
    );
    snapshot.notifications.forEach((notification, ordinal) => {
      insertNotification.run(
        notification.id,
        snapshot.workflowRun.id,
        ordinal,
        JSON.stringify(notification),
      );
    });
  }

  private upsertTrackedSeason(
    season: TrackedSeason,
    accountId: string = DEFAULT_ACCOUNT_ID,
    connectedStorageId: string = UNSCOPED_STORAGE,
  ): void {
    // account_id / connected_storage_id are part of the PK / set on insert and
    // PRESERVED on conflict (ownership + workspace are immutable; re-saves only
    // update payload).
    this.db
      .prepare(
        "INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (id, connected_storage_id) DO UPDATE SET media_title_id = excluded.media_title_id, payload = excluded.payload",
      )
      .run(season.id, season.mediaTitleId, accountId, connectedStorageId, JSON.stringify(season));
  }

  private upsertWorkflowRun(
    workflowRun: WorkflowRun,
    accountId: string = DEFAULT_ACCOUNT_ID,
    connectedStorageId: string = UNSCOPED_STORAGE,
  ): void {
    // account_id / connected_storage_id set on insert, preserved on conflict — so
    // claim/requeue/progress updates (which don't know the owner) never clobber it.
    this.db
      .prepare(
        "INSERT INTO workflow_runs (id, tracked_season_id, account_id, connected_storage_id, payload) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET tracked_season_id = excluded.tracked_season_id, payload = excluded.payload",
      )
      .run(
        workflowRun.id,
        workflowRun.trackedSeasonId,
        accountId,
        connectedStorageId,
        JSON.stringify(workflowRun),
      );
  }

  private deleteWorkflowRunChildren(workflowRunId: string): void {
    this.db.prepare("DELETE FROM notifications WHERE workflow_run_id = ?").run(workflowRunId);
    this.db.prepare("DELETE FROM transfer_attempts WHERE workflow_run_id = ?").run(workflowRunId);
    this.db.prepare("DELETE FROM agent_decisions WHERE workflow_run_id = ?").run(workflowRunId);
    // NOTE: do NOT delete agent_steps here (see postgres.ts) — they're written
    // incrementally by the trace sink and are NOT part of the snapshot.
    this.db.prepare("DELETE FROM resource_snapshots WHERE workflow_run_id = ?").run(workflowRunId);
  }

  private expireStaleActiveWorkflowRuns(input: ReserveWorkflowRunInput): void {
    if (!input.staleActiveRunStartedBefore) {
      return;
    }
    const snapshot = workflowSnapshotFromReservation(input);
    // Only expire stale runs on the SAME drive being reserved, and clear only that
    // drive's episodes — never touch another drive's runs/episodes for the season.
    const connectedStorageId = snapshot.connectedStorageId ?? UNSCOPED_STORAGE;
    const staleRuns = this.selectWorkflowRuns(snapshot.season.id, connectedStorageId).filter(
      (workflowRun) =>
        workflowRun.kind === snapshot.workflowRun.kind &&
        isActiveWorkflowStatus(workflowRun.status) &&
        isStaleActiveWorkflowRun(workflowRun, input.staleActiveRunStartedBefore!),
    );
    for (const staleRun of staleRuns) {
      const expiredRun = expireWorkflowRun(
        staleRun,
        input.staleFinishedAt ?? snapshot.workflowRun.startedAt,
      );
      this.upsertWorkflowRun(expiredRun);
      if (staleRun.repair) continue;
      this.db
        .prepare("DELETE FROM episode_states WHERE tracked_season_id = ? AND connected_storage_id = ?")
        .run(snapshot.season.id, connectedStorageId);
    }
  }

  private selectEpisodeStates(trackedSeasonId: string, connectedStorageId: string): EpisodeState[] {
    const rows = this.db
      .prepare(
        "SELECT payload FROM episode_states WHERE tracked_season_id = ? AND connected_storage_id = ?",
      )
      .all(trackedSeasonId, connectedStorageId) as Array<{ payload: string }>;
    return rows
      .map((row) => JSON.parse(row.payload) as EpisodeState)
      .sort((a, b) => episodeNumberFromCode(a.episodeCode) - episodeNumberFromCode(b.episodeCode));
  }

  private selectWorkflowRuns(trackedSeasonId: string, connectedStorageId: string): WorkflowRun[] {
    const rows = this.db
      .prepare(
        "SELECT payload FROM workflow_runs WHERE tracked_season_id = ? AND connected_storage_id = ?",
      )
      .all(trackedSeasonId, connectedStorageId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as WorkflowRun);
  }

  private selectWorkflowRunsForTitle(
    mediaTitleId: string,
    accountId: string,
    connectedStorageId: string,
  ): WorkflowRun[] {
    // media_titles is global (shared cache); ownership lives on tracked_seasons —
    // so the title-level active-run lock is scoped to the reserving (account, storage).
    const rows = this.db
      .prepare(
        "SELECT wr.payload AS payload FROM workflow_runs wr " +
          "JOIN tracked_seasons ts ON wr.tracked_season_id = ts.id AND wr.connected_storage_id = ts.connected_storage_id " +
          "WHERE ts.media_title_id = ? AND wr.account_id = ? AND wr.connected_storage_id = ?",
      )
      .all(mediaTitleId, accountId, connectedStorageId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as WorkflowRun);
  }

  async claimNextQueuedWorkflowRun(input: {
    kind: WorkflowKind;
    now: string;
  } & QueuedRunDriveFilter): Promise<PersistedWorkflowRunSnapshot | null> {
    // Read the oldest claimable queued run and flip it to running INSIDE one
    // transaction so two ticks can't double-claim (single-writer + WAL make the
    // read+update atomic). claimableQueuedRuns applies the nextAttemptAt gate + FIFO.
    const claimedRunId = this.db.transaction((): string | null => {
      // Prefilter to queued runs of this kind in SQL (json_extract) rather than
      // scanning every run each tick; claimableQueuedRuns then applies the
      // nextAttemptAt backoff gate + FIFO on that small set.
      const queuedRun = claimableQueuedRuns(this.queuedRunsOfKind(input.kind, input), input.kind, input.now)[0];
      if (!queuedRun) {
        return null;
      }
      const claimedRun = claimWorkflowRun(queuedRun, input.now);
      // upsertWorkflowRun preserves account_id / connected_storage_id on conflict.
      this.upsertWorkflowRun(claimedRun);
      return claimedRun.id;
    })();
    // Cross-account: load WITHOUT an account filter (the worker drains every
    // account's queue; the snapshot carries its own accountId).
    return claimedRunId ? this.loadSnapshot(claimedRunId) : null;
  }

  async requeueRunningWorkflowRuns(now: string = new Date().toISOString()): Promise<number> {
    // Crash recovery: every `running` run → requeue (capped) or terminal fail.
    return this.db.transaction((): number => {
      const running = this.allWorkflowRuns().filter(
        (workflowRun) => workflowRun.status === "running",
      );
      let requeued = 0;
      for (const workflowRun of running) {
        const recovered = recoverOrphanRunningRun(workflowRun, now);
        this.upsertWorkflowRun(recovered.run);
        if (recovered.action === "requeue") requeued += 1;
        // A replace run that will never run again hands its work back to the patrol: its
        // messages go back to pending, and none of the work's messages stays urgent (a run
        // that crashed the worker over and over must not be retried on every idle tick).
        else if (recovered.run.kind === "replace_request") {
          this.releaseUserMessagesSync(recovered.run.id, now, false);
          const work = this.workOfRunSync(recovered.run.id);
          if (work) this.clearUserMessagesUrgentSync(work, now);
        }
      }
      return requeued;
    })();
  }

  async pruneFinishedWorkflowRuns(olderThan: string): Promise<number> {
    return this.db.transaction((): number => {
      const prunable = this.allWorkflowRuns().filter((run) =>
        isPrunableFinishedRun(run, olderThan),
      );
      for (const run of prunable) {
        this.db.prepare("DELETE FROM notifications WHERE workflow_run_id = ?").run(run.id);
        this.db.prepare("DELETE FROM transfer_attempts WHERE workflow_run_id = ?").run(run.id);
        this.db.prepare("DELETE FROM agent_decisions WHERE workflow_run_id = ?").run(run.id);
        this.db.prepare("DELETE FROM agent_steps WHERE workflow_run_id = ?").run(run.id);
        this.db.prepare("DELETE FROM resource_snapshots WHERE workflow_run_id = ?").run(run.id);
        this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(run.id);
      }
      return prunable.length;
    })();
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
    // Scope-filter (account + storage) BEFORE picking the latest: with drive-independent
    // season ids the same season can be active on multiple drives, so taking the latest
    // across all drives and THEN dropping cross-storage could return null even though a
    // scoped active run exists on an older drive. Mirror the InMemory oracle.
    const latest = this.scopedRunRows()
      .filter(
        (row) =>
          row.trackedSeasonId === input.trackedSeasonId &&
          scopeMatches(scope, row.accountId, row.connectedStorageId) &&
          row.kind === input.kind &&
          isActiveWorkflowStatus(row.status),
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    return latest ? this.getWorkflowRunSnapshot(latest.id, scope) : null;
  }

  async listActiveWorkflowRuns(
    scopeArg: ScopeArg = undefined,
  ): Promise<PersistedWorkflowRunSnapshot[]> {
    const scope = normalizeScope(scopeArg);
    const runs = this.allWorkflowRunsForAccount(scope.accountId)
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
    const rows = this.db.prepare(workflowRunActivitySql(true)).all(accountId, finishedSince, limit) as Array<{
      payload: string; title: string; season_number: number; connected_storage_id: string;
    }>;
    return rows.map(row => ({ workflowRun: JSON.parse(row.payload) as WorkflowRun, title: JSON.parse(row.title) as MediaTitle,
      seasonNumber: row.season_number, connectedStorageId: row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id }));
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

  private allWorkflowRuns(): WorkflowRun[] {
    const rows = this.db.prepare("SELECT payload FROM workflow_runs").all() as Array<{
      payload: string;
    }>;
    return rows.map((row) => JSON.parse(row.payload) as WorkflowRun);
  }

  private queuedRunsOfKind(kind: WorkflowKind, filter: QueuedRunDriveFilter): WorkflowRun[] {
    const rows = this.db
      .prepare(
        "SELECT payload, connected_storage_id FROM workflow_runs " +
          "WHERE json_extract(payload, '$.status') = 'queued' AND json_extract(payload, '$.kind') = ?",
      )
      .all(kind) as Array<{ payload: string; connected_storage_id: string | null }>;
    return rows
      .filter((row) => passesQueuedRunDriveFilter(row.connected_storage_id, filter))
      .map((row) => JSON.parse(row.payload) as WorkflowRun);
  }

  private allWorkflowRunsForAccount(accountId: string): WorkflowRun[] {
    const rows = this.db
      .prepare("SELECT payload FROM workflow_runs WHERE account_id = ?")
      .all(accountId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as WorkflowRun);
  }

  async updateWorkflowRunProgress(
    workflowRunId: string,
    progress: WorkflowRunProgress,
  ): Promise<void> {
    // Read the run's payload, clamp percent monotonically (a retry never rewinds the
    // bar), and re-upsert. Unknown run → no-op. upsertWorkflowRun preserves the
    // account/storage columns on conflict. Mirrors postgres.ts.
    const row = this.db
      .prepare("SELECT payload FROM workflow_runs WHERE id = ?")
      .get(workflowRunId) as { payload: string } | undefined;
    if (!row) {
      return;
    }
    const run = JSON.parse(row.payload) as WorkflowRun;
    const previousPercent = run.progress?.percent ?? 0;
    this.upsertWorkflowRun({
      ...run,
      progress: { ...progress, percent: Math.max(previousPercent, progress.percent) },
    });
  }

  async appendAgentStep(workflowRunId: string, step: AgentStep): Promise<void> {
    // Best-effort trace write (fire-and-forget at call sites). Idempotent on
    // (workflow_run_id, ordinal) so a re-emitted step never fails an acquisition.
    this.db
      .prepare(
        "INSERT INTO agent_steps (workflow_run_id, ordinal, payload) VALUES (?, ?, ?) " +
          "ON CONFLICT (workflow_run_id, ordinal) DO NOTHING",
      )
      .run(workflowRunId, step.ordinal, JSON.stringify(step));
  }

  async listAgentSteps(workflowRunId: string, scopeArg: ScopeArg = undefined): Promise<AgentStep[]> {
    // Scope gate reads ONLY the run's two ownership columns (not the full snapshot).
    // Fail-closed: an unknown run isn't visible to any scope. No scope = raw read.
    if (scopeArg !== undefined && !this.runMatchesScope(workflowRunId, scopeArg)) {
      return [];
    }
    return this.selectChildPayloads<AgentStep>(
      "SELECT payload FROM agent_steps WHERE workflow_run_id = ? ORDER BY ordinal",
      workflowRunId,
    );
  }

  /** Lightweight (account, storage) visibility check: reads just the two scope
   *  columns and applies the shared scopeMatches predicate. Fail-closed — an
   *  unknown run is not visible to any scope. Mirrors postgres.ts. */
  private runMatchesScope(workflowRunId: string, scopeArg: ScopeArg): boolean {
    const scope = normalizeScope(scopeArg);
    const owner = this.db
      .prepare("SELECT account_id, connected_storage_id FROM workflow_runs WHERE id = ?")
      .get(workflowRunId) as { account_id: string; connected_storage_id: string | null } | undefined;
    if (!owner) {
      return false;
    }
    const ownerAccount = owner.account_id ?? DEFAULT_ACCOUNT_ID;
    const rawStorage = owner.connected_storage_id ?? null;
    const ownerStorage = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;
    return scopeMatches(scope, ownerAccount, ownerStorage);
  }

  async clearAgentSteps(workflowRunId: string): Promise<void> {
    this.db.prepare("DELETE FROM agent_steps WHERE workflow_run_id = ?").run(workflowRunId);
  }

  async cancelQueuedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "cancelled" | "not_cancellable" }> {
    const scope = normalizeScope(scopeArg);
    return this.db.transaction((): { status: "cancelled" | "not_cancellable" } => {
      const row = this.db
        .prepare("SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = ?")
        .get(workflowRunId) as
        | { payload: string; account_id: string; connected_storage_id: string | null }
        | undefined;
      const run = row ? (JSON.parse(row.payload) as WorkflowRun) : null;
      const owner = row?.account_id ?? DEFAULT_ACCOUNT_ID;
      const rawStorage = row?.connected_storage_id ?? null;
      const ownerStorage = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;
      if (!run || !scopeMatches(scope, owner, ownerStorage) || run.status !== "queued") {
        return { status: "not_cancellable" as const };
      }
      const seasonId = run.trackedSeasonId;
      // Tree model: the (season, drive) being torn down — never touch another drive.
      const storageValue = rawStorage ?? UNSCOPED_STORAGE;
      // The run's own children (a queued run created no 网盘 dirs — pure DB delete).
      this.db.prepare("DELETE FROM notifications WHERE workflow_run_id = ?").run(workflowRunId);
      this.db.prepare("DELETE FROM transfer_attempts WHERE workflow_run_id = ?").run(workflowRunId);
      this.db.prepare("DELETE FROM agent_decisions WHERE workflow_run_id = ?").run(workflowRunId);
      this.db.prepare("DELETE FROM agent_steps WHERE workflow_run_id = ?").run(workflowRunId);
      this.db.prepare("DELETE FROM resource_snapshots WHERE workflow_run_id = ?").run(workflowRunId);
      this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(workflowRunId);

      // Only an init run owns its season's tracking; a cancelled replace_request is
      // just removed, and any messages it held go back to pending.
      if (run.repair || !tearsDownTrackingOnCancel(run.kind)) {
        if (run.kind === "replace_request") {
          // The user cancelled: nothing of this work stays urgent, or the idle scan would
          // queue it again within seconds. It waits for the patrol (or 现在处理).
          const now = new Date().toISOString();
          this.releaseUserMessagesSync(workflowRunId, now, false);
          const season = this.db
            .prepare("SELECT media_title_id FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
            .get(seasonId, storageValue) as { media_title_id: string } | undefined;
          if (season) {
            this.clearUserMessagesUrgentSync(
              { accountId: owner, drive: userMessageDrive(ownerStorage), titleKey: season.media_title_id },
              now,
            );
          }
        }
        return { status: "cancelled" as const };
      }
      // Only tear down the tracking when no OTHER run on the SAME (season, drive)
      // still references it. Scoped to this drive so another drive's tracking survives.
      const others = this.db
        .prepare(
          "SELECT 1 FROM workflow_runs WHERE tracked_season_id = ? AND connected_storage_id = ? LIMIT 1",
        )
        .get(seasonId, storageValue);
      if (!others) {
        this.teardownSeasonScoped(seasonId, storageValue);
      }
      return { status: "cancelled" as const };
    })();
  }

  /** Tear down one (season, drive): delete its episodes + tracked_seasons row, then
   *  delete the global media_titles row only when NO tracked_seasons reference that
   *  title anywhere (another drive tracking the same show must survive). Shared by
   *  cancelQueuedWorkflowRun and untrackTitle. Mirrors postgres.ts. */
  private teardownSeasonScoped(seasonId: string, storageValue: string): void {
    this.db
      .prepare("DELETE FROM episode_states WHERE tracked_season_id = ? AND connected_storage_id = ?")
      .run(seasonId, storageValue);
    const seasonRow = this.db
      .prepare("SELECT payload FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
      .get(seasonId, storageValue) as { payload: string } | undefined;
    this.db
      .prepare("DELETE FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
      .run(seasonId, storageValue);
    if (seasonRow) {
      const season = JSON.parse(seasonRow.payload) as TrackedSeason;
      const sibling = this.db
        .prepare("SELECT 1 FROM tracked_seasons WHERE media_title_id = ? LIMIT 1")
        .get(season.mediaTitleId);
      if (!sibling) {
        this.db.prepare("DELETE FROM media_titles WHERE id = ?").run(season.mediaTitleId);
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
    const targetSeasonIds = [...new Set(states.map((state) => state.season.id))];
    const storageValue = scope.connectedStorageId ?? UNSCOPED_STORAGE;
    const accountId = scope.accountId ?? DEFAULT_ACCOUNT_ID;
    const drive = userMessageDrive(scope.connectedStorageId);
    const titleKey = states[0]!.title.id;

    return this.db.transaction(
      (): { status: "untracked" | "not_found" | "in_flight"; removedSeasons: number } => {
        // In-flight guard: a running run on any target season → refuse, delete nothing.
        // A staging_recovery is hidden and cannot be cancelled, so it does not count.
        const hasRunning = targetSeasonIds.some((seasonId) =>
          this.selectWorkflowRuns(seasonId, storageValue).some(
            (run) => run.status === "running" && run.kind !== "staging_recovery",
          ),
        );
        // …and a queued or running replace_request of the work, whichever season it is
        // recorded on: it covers every season tracked when it starts and writes a record for
        // each when it ends, so a season untracked in between would be tracked again. It stays
        // running until its last write (its terminal record comes after the season records and
        // the request bookkeeping), so once it has ended nothing of it is left to write.
        const replaceActive = this.selectWorkflowRunsForTitle(titleKey, accountId, storageValue).some(
          (run) => run.kind === "replace_request" && isActiveWorkflowStatus(run.status),
        );
        if (hasRunning || replaceActive) {
          return { status: "in_flight" as const, removedSeasons: 0 };
        }
        // For each season: delete all run children + runs, then tear down the season.
        for (const seasonId of targetSeasonIds) {
          const runIds = this.db
            .prepare(
              "SELECT id FROM workflow_runs WHERE tracked_season_id = ? AND connected_storage_id = ?",
            )
            .all(seasonId, storageValue) as Array<{ id: string }>;
          for (const { id } of runIds) {
            this.db.prepare("DELETE FROM notifications WHERE workflow_run_id = ?").run(id);
            this.db.prepare("DELETE FROM transfer_attempts WHERE workflow_run_id = ?").run(id);
            this.db.prepare("DELETE FROM agent_decisions WHERE workflow_run_id = ?").run(id);
            this.db.prepare("DELETE FROM agent_steps WHERE workflow_run_id = ?").run(id);
            this.db.prepare("DELETE FROM resource_snapshots WHERE workflow_run_id = ?").run(id);
          }
          this.db
            .prepare(
              "DELETE FROM workflow_runs WHERE tracked_season_id = ? AND connected_storage_id = ?",
            )
            .run(seasonId, storageValue);
          this.teardownSeasonScoped(seasonId, storageValue);
        }

        // Clean up this work's pending user-request state too, so it doesn't come
        // back to haunt a fresh (re-)track: a stale pending message just keeps
        // producing not_tracked queue attempts, and a stale pending_replacement
        // would revive an old replace request the moment the title is re-tracked.
        // episode_sources and rejected_resources stay — they're useful history if
        // the user re-tracks. Processing messages are untouched (a running run
        // already refused above; nothing here is mid-flight). Untracking the last
        // season still tracked on this drive, one season at a time, is the whole work.
        const workGone = seasonNumber === undefined || this.selectWorkflowRunsForTitle(titleKey, accountId, storageValue).length === 0;
        if (workGone) {
          const now = new Date().toISOString();
          this.db
            .prepare(
              "UPDATE user_messages SET status = 'withdrawn', updated_at = ? WHERE account_id = ? AND drive = ? AND title_key = ? AND status = 'pending'",
            )
            .run(now, accountId, drive, titleKey);
          this.db
            .prepare("DELETE FROM pending_replacements WHERE account_id = ? AND drive = ? AND title_key = ?")
            .run(accountId, drive, titleKey);
        } else {
          const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}E%`;
          this.db
            .prepare(
              "DELETE FROM pending_replacements WHERE account_id = ? AND drive = ? AND title_key = ? AND episode LIKE ?",
            )
            .run(accountId, drive, titleKey, seasonPrefix);
        }

        return { status: "untracked" as const, removedSeasons: targetSeasonIds.length };
      },
    )();
  }

  async retryFailedWorkflowRun(
    workflowRunId: string,
    scopeArg: ScopeArg = undefined,
  ): Promise<{ status: "retried" | "not_retriable" }> {
    const scope = normalizeScope(scopeArg);
    return this.db.transaction((): { status: "retried" | "not_retriable" } => {
      const row = this.db
        .prepare("SELECT payload, account_id, connected_storage_id FROM workflow_runs WHERE id = ?")
        .get(workflowRunId) as
        | { payload: string; account_id: string; connected_storage_id: string | null }
        | undefined;
      const run = row ? (JSON.parse(row.payload) as WorkflowRun) : null;
      const owner = row?.account_id ?? DEFAULT_ACCOUNT_ID;
      const rawStorage = row?.connected_storage_id ?? null;
      const ownerStorage = rawStorage === UNSCOPED_STORAGE ? null : rawStorage;
      // A kind with no queue claimer can never leave `queued` — retrying it would
      // strand the run and re-block the season (see isQueueClaimableKind).
      // A hidden kind is claimable by the worker but must not be reachable here.
      if (
        !run ||
        !scopeMatches(scope, owner, ownerStorage) ||
        run.status !== "failed" ||
        !isQueueClaimableKind(run.kind) ||
        !isUserVisibleWorkflowKind(run.kind)
      ) {
        return { status: "not_retriable" as const };
      }
      // upsertWorkflowRun preserves account_id / connected_storage_id on conflict.
      this.upsertWorkflowRun(retriedWorkflowRun(run, new Date().toISOString()));
      return { status: "retried" as const };
    })();
  }

  async confirmCompletedSeasonEnd({ season, accountId, connectedStorageId }: TrackedSeasonState): Promise<void> {
    if (season.status !== "completed") return;
    this.db.prepare(`UPDATE tracked_seasons SET payload = json_set(payload, '$.broadcastStatus', 'ended')
      WHERE id = ? AND account_id = ? AND connected_storage_id = ? AND json(payload) = ?`)
      .run(season.id, accountId, connectedStorageId ?? UNSCOPED_STORAGE, JSON.stringify(season));
  }

  async getTrackedSeasonState(
    trackedSeasonId: string,
    scopeArg?: ScopeArg,
  ): Promise<TrackedSeasonState | null> {
    const scope = normalizeScope(scopeArg);
    // Tracking survives history pruning and a synced season has no local run.
    // Unpinned reads prefer the furthest broadcast, even on a drive with no local run.
    const drives = this.trackedSeasonRows(scope, trackedSeasonId);
    if (!drives[0]) return null;
    const state = this.readTrackedSeasonState(drives[0]);
    const maxTotalEpisodes = Math.max(...drives.map(d => d.totalEpisodes));
    if (maxTotalEpisodes > state.season.totalEpisodes) state.maxTotalEpisodes = maxTotalEpisodes;
    return state;
  }

  async listPlaybackSeasons(scope: PlaybackSeasonScope): Promise<PlaybackSeason[]> {
    const rows = this.db.prepare(`
      SELECT s.payload, s.connected_storage_id, ${SEASON_EPISODES_SQL} AS episodes
      FROM tracked_seasons s JOIN media_titles t ON t.id = s.media_title_id
      WHERE s.account_id = ? AND json_extract(t.payload, '$.tmdbId') = ? AND json_extract(t.payload, '$.type') = ?
        AND s.id NOT GLOB 'staging-janitor*'
        AND (? IS NULL OR json_extract(s.payload, '$.seasonNumber') = ?)`)
      .all(scope.accountId, scope.tmdbId, scope.mediaType, scope.seasonNumber ?? null, scope.seasonNumber ?? null) as
      Array<{ payload: string; connected_storage_id: string; episodes: string }>;
    return rows.map(row => ({
      connectedStorageId: row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id,
      season: JSON.parse(row.payload) as TrackedSeason,
      episodes: parseSeasonEpisodes(row.episodes),
    }));
  }

  async getTrackedArtwork(type: MediaType, tmdbId: number) {
    const row = this.db.prepare(`
      SELECT NULLIF(json_extract(t.payload, '$.posterPath'), '') AS posterPath,
             NULLIF(json_extract(t.payload, '$.backdropPath'), '') AS backdropPath
      FROM media_titles t
      WHERE json_extract(t.payload, '$.type') = ? AND json_extract(t.payload, '$.tmdbId') = ?
        AND EXISTS (
          SELECT 1 FROM tracked_seasons s
          WHERE s.media_title_id = t.id AND s.id NOT GLOB 'staging-janitor*'
        )
      ORDER BY posterPath IS NULL, backdropPath IS NULL, t.id
      LIMIT 1`).get(type, tmdbId) as { posterPath: string | null; backdropPath: string | null } | undefined;
    return row ?? null;
  }

  async listTrackedSeasonStates(scopeArg?: ScopeArg): Promise<TrackedSeasonState[]> {
    return this.selectTrackedSeasonStates(normalizeScope(scopeArg));
  }

  async listAllTrackedSeasonStates(): Promise<TrackedSeasonState[]> {
    return this.selectTrackedSeasonStates();
  }

  private selectTrackedSeasonStates(scope?: WorkflowScope): TrackedSeasonState[] {
    const rows = this.db.prepare(`
      SELECT s.account_id, s.connected_storage_id, t.payload AS title, s.payload AS season, ${SEASON_EPISODES_SQL} AS episodes
      FROM tracked_seasons s LEFT JOIN media_titles t ON t.id = s.media_title_id
      WHERE s.id NOT GLOB 'staging-janitor*'
        ${scope ? "AND s.account_id = ? AND (? IS NULL OR s.connected_storage_id = ?)" : ""}`)
      .all(...(scope ? [scope.accountId, scope.connectedStorageId, scope.connectedStorageId] : [])) as
      Array<{ account_id: string; connected_storage_id: string; title: string | null; season: string; episodes: string }>;
    return rows.map(row => {
      const season = JSON.parse(row.season) as TrackedSeason;
      if (row.title === null) {
        throw new Error(`Missing media title ${season.mediaTitleId} for tracked season ${season.id}`);
      }
      return {
        accountId: row.account_id,
        connectedStorageId: row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id,
        title: JSON.parse(row.title) as MediaTitle,
        season,
        episodes: parseSeasonEpisodes(row.episodes),
      };
    }).sort(compareTrackedSeasonStates);
  }

  async listEpisodeStates(trackedSeasonId: string, scopeArg?: ScopeArg): Promise<EpisodeState[]> {
    const rows = this.trackedSeasonRows(normalizeScope(scopeArg), trackedSeasonId);
    return cloneWorkflowValue(rows.flatMap(row => this.selectEpisodeStates(trackedSeasonId, row.connectedStorageId ?? UNSCOPED_STORAGE)));
  }

  private trackedSeasonRows(scope: WorkflowScope, id: string) {
    const rows = this.db.prepare(`SELECT id, account_id, connected_storage_id, json_extract(payload, '$.totalEpisodes') AS total
      FROM tracked_seasons s WHERE s.id = ? AND s.account_id = ? AND (? IS NULL OR s.connected_storage_id = ?)
      ORDER BY CAST(json_extract(s.payload, '$.latestAiredEpisode') AS INTEGER) DESC, s.connected_storage_id ASC`)
      .all(id, scope.accountId, scope.connectedStorageId, scope.connectedStorageId) as
      Array<{ id: string; account_id: string; connected_storage_id: string; total: number }>;
    return rows.filter(row => !isStagingJanitorId(row.id)).map(row => ({ trackedSeasonId: row.id, accountId: row.account_id, totalEpisodes: row.total,
      connectedStorageId: row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id }));
  }

  /** Workflow runs for active-run lookups; tracking itself lives in tracked_seasons. */
  private scopedRunRows(): Array<{
    id: string;
    trackedSeasonId: string;
    accountId: string;
    connectedStorageId: string | null;
    startedAt: string;
    kind: WorkflowRun["kind"];
    status: WorkflowRun["status"];
  }> {
    const rows = this.db
      .prepare("SELECT payload, account_id, connected_storage_id FROM workflow_runs")
      .all() as Array<{ payload: string; account_id: string; connected_storage_id: string | null }>;
    // Hides rows the previous janitor wrote.
    return rows.map((row) => {
      const run = JSON.parse(row.payload) as WorkflowRun;
      const rawStorage = row.connected_storage_id ?? null;
      return {
        id: run.id,
        trackedSeasonId: run.trackedSeasonId,
        accountId: row.account_id ?? DEFAULT_ACCOUNT_ID,
        connectedStorageId: rawStorage === UNSCOPED_STORAGE ? null : rawStorage,
        startedAt: run.startedAt,
        kind: run.kind,
        status: run.status,
      };
    }).filter((row) => !isStagingJanitorId(row.id) && !isStagingJanitorId(row.trackedSeasonId));
  }

  private readTrackedSeasonState(row: {
    trackedSeasonId: string;
    accountId: string;
    connectedStorageId: string | null;
  }): TrackedSeasonState {
    const storageValue = row.connectedStorageId ?? UNSCOPED_STORAGE;
    const seasonRow = this.db
      .prepare("SELECT payload FROM tracked_seasons WHERE id = ? AND connected_storage_id = ?")
      .get(row.trackedSeasonId, storageValue) as { payload: string } | undefined;
    if (!seasonRow) {
      throw new Error(`Missing tracked season ${row.trackedSeasonId} on storage ${storageValue}`);
    }
    const season = JSON.parse(seasonRow.payload) as TrackedSeason;
    const titleRow = this.db
      .prepare("SELECT payload FROM media_titles WHERE id = ?")
      .get(season.mediaTitleId) as { payload: string } | undefined;
    if (!titleRow) {
      throw new Error(`Missing media title ${season.mediaTitleId} for tracked season ${season.id}`);
    }
    const title = JSON.parse(titleRow.payload) as MediaTitle;
    return cloneWorkflowValue({
      accountId: row.accountId,
      connectedStorageId: row.connectedStorageId,
      title,
      season,
      episodes: this.selectEpisodeStates(season.id, storageValue),
    });
  }

  async hasSeasonCompletionNotification(trackedSeasonId: string, accountId: string): Promise<boolean> {
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM notifications n JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
          "WHERE wr.tracked_season_id = ? AND wr.account_id = ? " +
          "AND json_extract(n.payload, '$.kind') = 'tracking_completed' LIMIT 1",
      )
      .get(trackedSeasonId, accountId);
    return row !== undefined;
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
    // Push the (account, storage) scope + `since` cutoff into SQL — matching Postgres —
    // so we don't scan every account's notifications and filter in JS. A concrete-storage
    // scope compares the raw column (an unscoped/sentinel row can't match a concrete drive);
    // an account-only scope passes null → the `? IS NULL` arm matches all of the account's
    // drives. ISO-8601 UTC sorts lexicographically = chronologically, so string `>=` on
    // json_extract(createdAt) is a correct inclusive recency cutoff.
    const since = input?.since ?? null;
    const hidden = HIDDEN_NOTIFICATION_KINDS.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        "SELECT n.payload AS payload, wr.connected_storage_id AS connected_storage_id FROM notifications n " +
          "JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
          "WHERE wr.account_id = ? AND (? IS NULL OR wr.connected_storage_id = ?) " +
          "AND (? IS NULL OR json_extract(n.payload, '$.createdAt') >= ?) " +
          "AND (? IS NULL OR wr.tracked_season_id = ?) " +
          `AND COALESCE(json_extract(n.payload, '$.kind'), '') NOT IN (${hidden}) ` +
          "ORDER BY json_extract(n.payload, '$.createdAt') DESC, n.id DESC LIMIT ?",
      )
      .all(scope.accountId, scope.connectedStorageId, scope.connectedStorageId, since, since,
        input?.trackedSeasonId ?? null, input?.trackedSeasonId ?? null, ...HIDDEN_NOTIFICATION_KINDS, input?.limit ?? 100) as Array<{
      payload: string;
      connected_storage_id: string | null;
    }>;
    return rows.map((row) => {
      const parsed = JSON.parse(row.payload) as NotificationEvent;
      const sid = row.connected_storage_id && row.connected_storage_id !== UNSCOPED_STORAGE ? row.connected_storage_id : null;
      return {
        ...parsed,
        ...(parsed.connectedStorageId === undefined && sid ? { connectedStorageId: sid } : {}),
      };
    });
  }

  async listRecentNotificationsWithAccount(input?: {
    limit?: number;
    since?: string;
  }): Promise<Array<{ accountId: string; connectedStorageId: string | null; notification: NotificationEvent }>> {
    // Cross-account: each notification tagged with its run's owning (account, storage).
    // since + ORDER BY + LIMIT in SQL so a large history cannot force a full scan into JS.
    const since = input?.since ?? null;
    const limit = input?.limit ?? 100;
    const hiddenPlaceholders = HIDDEN_NOTIFICATION_KINDS.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        "SELECT n.payload AS payload, wr.account_id AS account_id, wr.connected_storage_id AS connected_storage_id " +
          "FROM notifications n JOIN workflow_runs wr ON n.workflow_run_id = wr.id " +
          "WHERE (? IS NULL OR json_extract(n.payload, '$.createdAt') >= ?) " +
          `AND COALESCE(json_extract(n.payload, '$.kind'), '') NOT IN (${hiddenPlaceholders}) ` +
          "ORDER BY json_extract(n.payload, '$.createdAt') DESC LIMIT ?",
      )
      .all(since, since, ...HIDDEN_NOTIFICATION_KINDS, limit) as Array<{
      payload: string;
      account_id: string;
      connected_storage_id: string | null;
    }>;
    return rows.map((row) => {
      const rawStorage = row.connected_storage_id ?? null;
      return {
        accountId: row.account_id ?? DEFAULT_ACCOUNT_ID,
        connectedStorageId: rawStorage === UNSCOPED_STORAGE ? null : rawStorage,
        notification: JSON.parse(row.payload) as NotificationEvent,
      };
    });
  }

  async getSyncStateRecord(key: SyncStateKey): Promise<SyncStateRow | null> {
    return (this.syncStatement(`${SYNC_STATE_SELECT} WHERE account_id = ? AND coll = ? AND logical_key = ?`)
      .get(key.accountId, key.coll, key.logicalKey) as SyncStateRow | undefined) ?? null;
  }

  async listSyncStateRecords(accountId: string): Promise<SyncStateRow[]> {
    return this.syncStatement(`${SYNC_STATE_SELECT} WHERE account_id = ? ORDER BY coll, logical_key`).all(accountId) as SyncStateRow[];
  }

  async listSyncAcquisitionTickets(accountId: string): Promise<SyncStateRow[]> {
    return this.syncStatement(`${SYNC_STATE_SELECT} WHERE account_id = ? AND coll = 'lease' AND logical_key GLOB 'acquire:*'`)
      .all(accountId) as SyncStateRow[];
  }

  async upsertSyncStateRecord(row: SyncStateWrite): Promise<boolean> {
    const { sql, values } = syncStateWriteStatement(row, true);
    return this.runSyncProjectionStatement(sql, values) === 1;
  }

  async markSyncStatePushed(input: SyncStateReceipt): Promise<boolean> {
    const args = [input.remoteRev, input.pushedHash, input.accountId, input.coll, input.logicalKey];
    const guarded = input.expectedConfig !== undefined;
    return this.syncStatement("UPDATE sync_state SET remote_rev = ?1, pushed_hash = ?2 WHERE account_id = ?3 AND coll = ?4 AND logical_key = ?5" +
      (guarded ? " AND local_hash = ?2 AND EXISTS (SELECT 1 FROM account_settings WHERE account_id = ?3 AND key = ?6 AND value = ?7)" : ""))
      .run(bindSync([...args, ...(guarded ? [SYNC_LOCAL_CONFIG_KEY, input.expectedConfig] : [])])).changes === 1;
  }

  async clearSyncState(accountId: string, replacementConfig?: string, guard?: SyncStateResetGuard): Promise<boolean> {
    return this.db.transaction(() => {
      if (guard) {
        const current = this.syncStatement("SELECT value FROM account_settings WHERE account_id = ? AND key = ?")
          .get(accountId, SYNC_LOCAL_CONFIG_KEY) as { value: string } | undefined;
        if ((current?.value ?? null) !== guard.expectedConfig) return false;
      }
      const upsert = this.syncStatement(
        "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
      );
      this.syncStatement("DELETE FROM sync_state WHERE account_id = ?").run(accountId);
      if (replacementConfig !== undefined) upsert.run(accountId, SYNC_LOCAL_CONFIG_KEY, replacementConfig);
      for (const { key, value } of guard?.settings ?? []) upsert.run(accountId, key, value);
      return true;
    }).immediate();
  }

  private readSyncProjectionRows(accountId: string): SyncProjection {
    return Object.fromEntries(syncProjectionTables.map(table => [table, this.readProjectionTable(table, accountId)])) as SyncProjection;
  }

  private readProjectionTable(table: SyncProjectionTable, accountId: string) {
    return this.syncStatement(readSyncProjectionSql(table, "?1")).all({ 1: accountId }) as SyncProjectionRow[];
  }

  private generation(accountId: string) {
    const version = this.syncStatement("PRAGMA data_version").pluck().get() as number;
    const writes = this.syncStatement("SELECT total_changes()").pluck().get() as number;
    return { accountId, version, writes };
  }

  // Bind the stamp to this connection, account and immutable snapshot only.
  // A clone, another connection or an enclosing transaction cannot reuse it.
  private stamp(rows: SyncProjection, generation: ReturnType<SqliteWorkflowRepository["generation"]>) {
    for (const table of syncProjectionTables) if (!Object.isFrozen(rows[table])) {
      for (const row of rows[table]) Object.freeze(row);
      Object.freeze(rows[table]);
    }
    this.snapshots.set(Object.freeze(rows), generation);
    return rows;
  }

  async readSyncProjection(accountId: string): Promise<SyncProjection> {
    if (this.db.inTransaction) return this.readSyncProjectionRows(accountId);
    return this.db.transaction(() => {
      const generation = this.generation(accountId);
      return this.stamp(this.readSyncProjectionRows(accountId), generation);
    })();
  }

  async readSyncLocalPresence(accountId: string) {
    const row = this.syncStatement(SYNC_LOCAL_PRESENCE_SQL).get({ 1: accountId }) as { localLibrary: number; localDrives: number };
    return { localLibrary: !!row.localLibrary, localDrives: !!row.localDrives };
  }

  private runSyncProjectionStatement(sql: string, values: unknown[]): number {
    return this.syncStatement(sql).run(bindSync(values)).changes;
  }

  async commitSyncProjection(batch: SyncProjectionCommit): Promise<SyncProjection | null> {
    const nested = this.db.inTransaction;
    const raced = new Error("Sync projection changed during reconciliation");
    try {
      return this.db.transaction(() => {
        if (batch.guard && !this.syncStatement("SELECT 1 FROM account_settings WHERE account_id=? AND key=? AND value=?")
          .get(batch.accountId, batch.guard.key, batch.guard.value)) throw raced;
        const stamp = this.snapshots.get(batch.expected);
        const start = this.generation(batch.accountId);
        const fast = !nested && stamp?.accountId === batch.accountId && stamp.version === start.version && stamp.writes === start.writes;
        if (!fast && JSON.stringify(this.readSyncProjectionRows(batch.accountId)) !== JSON.stringify(batch.expected)) throw raced;
        const refresh = new Set<SyncProjectionTable>();
        const inserts = new Map<SyncProjectionTable, SyncProjectionRow[]>();
        let incremental = fast;
        let extraWrites = 0;
        const preservedWriterKeys = new Set(batch.preservePlaybackWriterKeys ?? []);
        for (const state of batch.states) {
          const { sql, values } = syncStateWriteStatement(state, true);
          if (this.runSyncProjectionStatement(sql, values) !== 1) throw raced;
        }
        for (const change of batch.changes) {
          const { table, before, after } = change;
          // Season removal also withdraws messages and may delete shared titles.
          // A new season can reveal pre-existing, formerly out-of-scope files.
          if (table === "tracked_seasons") {
            if (before || !after) incremental = false;
            else {
              refresh.add("media_titles");
              if (this.syncStatement("SELECT 1 FROM episode_states WHERE tracked_season_id=? AND connected_storage_id=? " +
                "UNION ALL SELECT 1 FROM episode_copies WHERE tracked_season_id=? AND storage_id=? LIMIT 1")
                .get(after.id, after.connected_storage_id, after.id, after.connected_storage_id)) incremental = false;
            }
          }
          // Keep the canonical SQL filters for shared titles, settings and
          // updates/deletes. For inserts SQLite RETURNING supplies exact column
          // affinity, NULLs, integer booleans and lossless 64-bit text casts.
          if (before || table === "media_titles" || table === "account_settings" || table === "dead_links") refresh.add(table);
          for (const { sql, values, guardEmpty } of syncProjectionStatements(change, true)) {
            if (guardEmpty) {
              if (this.syncStatement(sql).get(bindSync(values))) throw raced;
            } else if (incremental && !refresh.has(table)) {
              const row = this.syncStatement(sql + " RETURNING " + syncProjectionColumns(table, "")).get(bindSync(values)) as SyncProjectionRow;
              if (!inserts.has(table)) inserts.set(table, []);
              inserts.get(table)!.push(row);
            } else this.runSyncProjectionStatement(sql, values);
          }
          if (table === "playback_progress") {
            const row = after ?? before;
            if (row) {
              const ns = row.media_type === "movie" ? "movie" : "tv";
              const tmdbId = Number(row.tmdb_id);
              const seasonNum = ns === "movie" ? 1 : Number(row.season_number);
              const episodeNum = ns === "movie" ? 1 : Number(row.episode_number);
              const writerTargetKey = JSON.stringify([batch.accountId, ns, Math.trunc(tmdbId), Math.trunc(seasonNum), Math.trunc(episodeNum)]);
              if (!preservedWriterKeys.has(writerTargetKey)) {
                const now = new Date().toISOString();
                const retired = this.db.prepare(
                  "UPDATE playback_writer_sessions SET retired = 1, updated_at = ? " +
                    "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND season_number = ? AND episode_number = ? AND retired = 0",
                ).run(now, batch.accountId, ns, tmdbId, seasonNum, episodeNum);
                const bumped = this.db.prepare(
                  "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
                    "VALUES (?, ?, ?, ?, ?, 'web', '', 1, NULL, 1, 0, NULL, ?) " +
                    "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
                    "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = excluded.updated_at",
                ).run(batch.accountId, ns, tmdbId, seasonNum, episodeNum, now);
                extraWrites += Number(retired.changes ?? 0) + Number(bumped.changes ?? 0);
              }
            }
          }
        }
        const end = this.generation(batch.accountId);
        // Triggers or cascades can affect tables outside the explicit diff.
        if (end.writes - start.writes !== batch.states.length + batch.changes.length + extraWrites) incremental = false;
        if (!incremental) {
          const rows = this.readSyncProjectionRows(batch.accountId);
          return nested ? rows : this.stamp(rows, end);
        }
        const next = { ...batch.expected };
        for (const table of refresh) next[table] = this.readProjectionTable(table, batch.accountId);
        for (const table of syncProjectionTables) {
          const rows = inserts.get(table);
          if (!rows) continue;
          if (refresh.has(table)) continue;
          const episode = table === "episode_copies" || table === "episode_states";
          const scope = table === "episode_copies" ? "storage_id" : "connected_storage_id";
          const seasons = episode && new Set(next.tracked_seasons.map(s => JSON.stringify([s.id, s.connected_storage_id])));
          const visible = rows.filter(r => seasons
            ? seasons.has(JSON.stringify([r.tracked_season_id, r[scope]])) : r.account_id === batch.accountId);
          next[table] = orderProjection(table, [...next[table], ...visible]);
        }
        return this.stamp(next, end);
      }).immediate();
    } catch (error) {
      if (error === raced) return null;
      throw error;
    }
  }

  async migrateCredentials(
    names: readonly string[],
    transform: (row: CredentialRow) => string | null,
    options?: { dryRun?: boolean },
  ) {
    const walCleanedKey = "primary_vault:v1:wal_cleaned";
    const rows = this.db.prepare(credentialRowsSql(names.length, true)).all(bindSync([...names])) as CredentialRow[];
    const updates = rows.flatMap(row => {
      const next = transform(row);
      return next === null ? [] : [credentialUpdate(row, next, true)];
    });
    if (options?.dryRun) return;
    const alreadyCleaned =
      !updates.length &&
      Boolean(this.db.prepare("SELECT 1 FROM app_settings WHERE key = ?").pluck().get(walCleanedKey));
    if (alreadyCleaned) return;
    // Wipe freed cells and retire pre-migration WAL frames on desktop, even when
    // earlier plaintext rows were deleted before upgrade and only remain in WAL.
    const previous = this.db.pragma("secure_delete", { simple: true });
    this.db.pragma("secure_delete = ON");
    try {
      if (updates.length) {
        this.db.transaction(() => {
          for (const { sql, values } of updates) this.db.prepare(sql).run(...values);
          this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(walCleanedKey);
        }).immediate();
      }
      const runTruncateCheckpoint = () => {
        const checkpoint = this.db.pragma("wal_checkpoint(TRUNCATE)") as Array<{
          busy?: number;
          log?: number;
          checkpointed?: number;
        }>;
        const status = checkpoint[0];
        if (
          !status ||
          Number(status.busy ?? 0) !== 0 ||
          (Number(status.log ?? 0) > 0 && Number(status.checkpointed ?? 0) < Number(status.log ?? 0))
        ) {
          throw new Error("SQLite WAL checkpoint busy during credential migration");
        }
      };
      runTruncateCheckpoint();
      // Rebuild the main DB file once so pre-upgrade deleted/rotated plaintext
      // remnants in cell slack or freelist pages (freed while secure_delete was
      // off) are eliminated, and checkpoint those rebuilt pages into mediary.db
      // BEFORE persisting the completion marker.
      this.db.exec("VACUUM");
      runTruncateCheckpoint();
      this.db
        .prepare("INSERT INTO app_settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = '1'")
        .run(walCleanedKey);
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      this.db.pragma("secure_delete = " + previous);
    }
  }

  async getSetting(key: string): Promise<string | null> {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string, guard?: SettingRevision): Promise<void> {
    const revisionKey = patrolRevisionKey(key);
    if (guard) assertPatrolRevisionGuard(revisionKey, guard);
    const upsert = this.db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    if (!revisionKey) {
      upsert.run(key, value);
      return;
    }
    this.db.transaction(() => {
      if (guard) {
        const current = this.db.prepare("SELECT value FROM app_settings WHERE key = ?").pluck().get(revisionKey);
        if ((current ?? null) !== guard.expected) throw new Error("setting_conflict");
      }
      upsert.run(revisionKey, guard?.revision ?? crypto.randomUUID());
      upsert.run(key, value);
    }).immediate();
  }

  async setSettingIfAbsent(key: string, value: string): Promise<string> {
    const revisionKey = patrolRevisionKey(key);
    return this.db.transaction(() => {
      const inserted = this.db
        .prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
        .run(key, value);
      const row = this.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
        | { value: string }
        | undefined;
      const wroteNew = inserted.changes > 0;
      if (!wroteNew && row && row.value.trim().length > 0) {
        return row.value;
      }
      if (!wroteNew) {
        this.db
          .prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(key, value);
      }
      if (revisionKey) {
        this.db
          .prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(revisionKey, crypto.randomUUID());
      }
      return value;
    }).immediate();
  }

  async deleteSetting(key: string): Promise<void> {
    const revisionKey = patrolRevisionKey(key);
    if (!revisionKey) {
      this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
      return;
    }
    this.db.transaction(() => {
      const deleted = this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
      if (deleted.changes > 0) {
        this.db
          .prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(revisionKey, crypto.randomUUID());
      }
    }).immediate();
  }

  async getAccountSetting(accountId: string, key: string): Promise<string | null> {
    const row = this.db
      .prepare("SELECT value FROM account_settings WHERE account_id = ? AND key = ?")
      .get(accountId, key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  async setAccountSetting(accountId: string, key: string, value: string): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
      )
      .run(accountId, key, value);
  }

  async setAccountSettingsBatch(
    accountId: string,
    entries: ReadonlyArray<{ key: string; value: string }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(
      "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
    );
    const tx = this.db.transaction(() => {
      for (const entry of entries) {
        stmt.run(accountId, entry.key, entry.value);
      }
    });
    tx.immediate();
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
    const readStmt = this.db.prepare(
      "SELECT value FROM account_settings WHERE account_id = ? AND key = ?",
    );
    const writeStmt = this.db.prepare(
      "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
    );
    const tx = this.db.transaction(() => {
      for (const guard of guards) {
        const row = readStmt.get(accountId, guard.key) as { value: string } | undefined;
        const current = row?.value ?? null;
        if (current !== guard.expectedValue) {
          return false;
        }
      }
      for (const entry of entries) {
        writeStmt.run(accountId, entry.key, entry.value);
      }
      return true;
    });
    return tx.immediate();
  }

  async pruneExpiredMuseToolCallSettings(accountId: string, nowMs: number): Promise<number> {
    const PAGE_SIZE = 100;
    const MAX_DELETES = 100;
    const escapedPrefix = MUSE_TOOL_CALL_SETTING_PREFIX.replace(/[\\%_]/g, "\\$&");
    const pageStmt = this.db.prepare(
      "SELECT key, value FROM account_settings WHERE account_id = ? AND key LIKE ? ESCAPE '\\' AND key > ? ORDER BY key ASC LIMIT ?",
    );
    // Scan and parse in bounded pages OUTSIDE any write lock so unrelated writers are never blocked,
    // and skip acquiring a write transaction altogether when zero rows qualify for deletion.
    const candidates: Array<{ key: string; value: string }> = [];
    let cursor = "";
    while (candidates.length < MAX_DELETES) {
      const rows = pageStmt.all(accountId, `${escapedPrefix}%`, cursor, PAGE_SIZE) as Array<{
        key: string;
        value: string;
      }>;
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!.key;
      for (const row of rows) {
        if (
          row.key.startsWith(MUSE_TOOL_CALL_SETTING_PREFIX) &&
          isPrunableMuseToolCallSetting(row.value, nowMs, row.key)
        ) {
          candidates.push(row);
          if (candidates.length >= MAX_DELETES) break;
        }
      }
      if (rows.length < PAGE_SIZE) break;
    }
    if (candidates.length === 0) return 0;

    // Guard each deletion by exact `(account_id, key, value)`: `claimDurableToolCall` mints
    // a fresh UUID v4 `token` per claim (validated by `isValidDurableToolCallToken`), so normal
    // transitions produce distinct serialized values and never match an older scan candidate.
    const deleteStmt = this.db.prepare(
      "DELETE FROM account_settings WHERE account_id = ? AND key = ? AND value = ?",
    );
    const tx = this.db.transaction(() => {
      let removed = 0;
      for (const row of candidates) {
        const info = deleteStmt.run(accountId, row.key, row.value);
        removed += Number(info.changes ?? 0);
      }
      return removed;
    });
    return tx.immediate();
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
    if (expectedValue === null) {
      const res = this.db
        .prepare(
          "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO NOTHING",
        )
        .run(accountId, key, nextValue);
      return Number(res.changes ?? 0) === 1;
    }
    const res = this.db
      .prepare(
        "UPDATE account_settings SET value = ? WHERE account_id = ? AND key = ? AND value = ? AND value != ?",
      )
      .run(nextValue, accountId, key, expectedValue, nextValue);
    return Number(res.changes ?? 0) === 1;
  }

  async setAccountSettingIfAbsent(accountId: string, key: string, value: string): Promise<string> {
    return this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO NOTHING")
        .run(accountId, key, value);
      const row = this.db
        .prepare("SELECT value FROM account_settings WHERE account_id = ? AND key = ?")
        .get(accountId, key) as { value: string } | undefined;
      if (row && row.value.trim().length > 0) {
        return row.value;
      }
      this.db
        .prepare(
          "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
        )
        .run(accountId, key, value);
      return value;
    })();
  }

  async findAccountBySetting(key: string, value: string, blindIndex?: string): Promise<Account | null> {
    const rows = this.db
      .prepare(
        "SELECT a.id, a.username, a.password_hash, a.group_id, a.is_owner, a.created_at " +
          "FROM accounts a JOIN account_settings s ON s.account_id = a.id " +
          "WHERE s.key = ? AND substr(s.value, 1, 64) IN (substr(?, 1, 64), ?) " +
          "AND (s.value = ? OR substr(s.value, 1, 64) = ?) LIMIT 2",
      )
      .all(key, value, blindIndex ?? null, value, blindIndex ?? null) as Array<{
      id: string;
      username: string;
      password_hash: string;
      group_id: string | null;
      is_owner: number;
      created_at: string;
    }>;
    // Fail closed if duplicate setting values match multiple accounts.
    if (rows.length !== 1) return null;
    const row = rows[0]!;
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
    // SQLite's schema makes connected_storage_id NOT NULL, so a "legacy null" row is
    // stored as the UNSCOPED_STORAGE sentinel. Pin every sentinel row to its account's
    // earliest-created (primary) drive; skip accounts with no drive. Mirrors the
    // InMemory oracle: move tracked_seasons + workflow_runs + the episode bucket, and
    // count one per moved workflow_run.
    return this.db.transaction((): number => {
      // Earliest-created drive per account = its primary (root) workspace.
      const drives = this.db
        .prepare("SELECT account_id, id FROM connected_storages ORDER BY created_at")
        .all() as Array<{ account_id: string; id: string }>;
      const primaryByAccount = new Map<string, string>();
      for (const drive of drives) {
        if (!primaryByAccount.has(drive.account_id)) {
          primaryByAccount.set(drive.account_id, drive.id);
        }
      }

      const runRows = this.db
        .prepare(
          "SELECT id, tracked_season_id, account_id FROM workflow_runs WHERE connected_storage_id = ?",
        )
        .all(UNSCOPED_STORAGE) as Array<{ id: string; tracked_season_id: string; account_id: string }>;

      let filled = 0;
      const movedSeasons = new Set<string>();
      for (const run of runRows) {
        const primary = primaryByAccount.get(run.account_id ?? DEFAULT_ACCOUNT_ID);
        if (!primary) {
          continue; // account has no drive — leave the legacy row untouched
        }
        this.db
          .prepare("UPDATE workflow_runs SET connected_storage_id = ? WHERE id = ?")
          .run(primary, run.id);
        // Move the season's tracked_seasons row + episode bucket off the sentinel too,
        // once per season, so scoped reads (which read season+drive) still find them.
        const seasonKey = `${run.tracked_season_id} ${primary}`;
        if (!movedSeasons.has(seasonKey)) {
          movedSeasons.add(seasonKey);
          this.db
            .prepare(
              "UPDATE tracked_seasons SET connected_storage_id = ? WHERE id = ? AND connected_storage_id = ?",
            )
            .run(primary, run.tracked_season_id, UNSCOPED_STORAGE);
          this.db
            .prepare(
              "UPDATE episode_states SET connected_storage_id = ? WHERE tracked_season_id = ? AND connected_storage_id = ?",
            )
            .run(primary, run.tracked_season_id, UNSCOPED_STORAGE);
        }
        filled += 1;
      }
      return filled;
    })();
  }

  private connectedStorageFromRow(row: Record<string, unknown>): ConnectedStorage {
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      provider: String(row.provider),
      providerUid: String(row.provider_uid),
      label: (row.label as string | null | undefined) ?? null,
      payload: JSON.parse(String(row.payload)),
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

  async listConnectedStorages(accountId: string): Promise<ConnectedStorage[]> {
    const rows = this.db
      .prepare(
        "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
          "FROM connected_storages WHERE account_id = ? ORDER BY created_at",
      )
      .all(accountId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.connectedStorageFromRow(row));
  }

  async hasAnyConnectedStorage(): Promise<boolean> {
    const row = this.db.prepare("SELECT 1 AS ok FROM connected_storages LIMIT 1").get() as
      | { ok: number }
      | undefined;
    return row !== undefined;
  }

  async upsertConnectedStorage(row: UpsertConnectedStorageInput): Promise<void> {
    // Refuse the multi-user unauthenticated sentinel — binds must never land on a ghost account.
    if (row.accountId === "acct_unauthenticated") {
      throw new Error("cannot bind storage to unauthenticated account");
    }
    // Instance-wide UNIQUE(provider, provider_uid) ownership: on conflict NEVER
    // reassign account_id, and only refresh the row when the SAME account owns it
    // (the WHERE makes a cross-account conflict a no-op — it can't steal or
    // overwrite another account's 网盘). status/frozen are intentionally absent
    // from the column list and the SET, so a re-scan preserves a frozen state.
    this.db
      .prepare(
        "INSERT INTO connected_storages " +
          "(id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (provider, provider_uid) DO UPDATE SET " +
          "label = excluded.label, payload = excluded.payload, " +
          "root_cid = excluded.root_cid, movies_cid = excluded.movies_cid, tv_cid = excluded.tv_cid, anime_cid = excluded.anime_cid " +
          "WHERE connected_storages.account_id = excluded.account_id",
      )
      .run(
        row.id,
        row.accountId,
        row.provider,
        row.providerUid,
        row.label ?? null,
        JSON.stringify(row.payload),
        row.rootCid ?? null,
        row.moviesCid ?? null,
        row.tvCid ?? null,
        row.animeCid ?? null,
        row.createdAt,
      );
  }

  async deleteConnectedStorage(accountId: string, storageId: string): Promise<void> {
    // account_id in the WHERE is fail-closed: can't delete another account's drive.
    this.db
      .prepare("DELETE FROM connected_storages WHERE id = ? AND account_id = ?")
      .run(storageId, accountId);
  }

  async tryUnbindConnectedStorage(
    accountId: string,
    storageId: string,
  ): Promise<
    | { ok: true; storage: ConnectedStorage }
    | { ok: false; reason: "active_runs" | "not_found" }
  > {
    const unbind = this.db.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
            "FROM connected_storages WHERE id = ? AND account_id = ?",
        )
        .get(storageId, accountId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false as const, reason: "not_found" as const };
      }
      const active = this.db
        .prepare(
          "SELECT 1 FROM workflow_runs " +
            "WHERE account_id = ? AND connected_storage_id = ? " +
            "AND json_extract(payload, '$.status') IN ('queued', 'running') " +
            "LIMIT 1",
        )
        .get(accountId, storageId);
      if (active) {
        return { ok: false as const, reason: "active_runs" as const };
      }
      // Preserve the workspace identity even if this is the first sync since upgrading.
      const key = syncPortableDriveKey(String(row.provider), String(row.provider_uid));
      if (key) this.db.prepare(
        "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) " +
        "ON CONFLICT (account_id, key) DO UPDATE SET value = json_patch(account_settings.value, excluded.value)",
      ).run(accountId, SYNC_DRIVE_ALIASES_KEY, JSON.stringify({ [key]: storageId }));
      this.db
        .prepare("DELETE FROM connected_storages WHERE id = ? AND account_id = ?")
        .run(storageId, accountId);
      return { ok: true as const, storage: this.connectedStorageFromRow(row) };
    });
    return unbind();
  }

  async findConnectedStorageByUid(
    provider: string,
    providerUid: string,
  ): Promise<ConnectedStorage | null> {
    const row = this.db
      .prepare(
        "SELECT id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, frozen_reason, frozen_at, created_at " +
          "FROM connected_storages WHERE provider = ? AND provider_uid = ?",
      )
      .get(provider, providerUid) as Record<string, unknown> | undefined;
    return row ? this.connectedStorageFromRow(row) : null;
  }

  async setConnectedStorageStatus(
    storageId: string,
    status: "active" | "frozen",
    frozenReason: string | null,
    frozenAt: string | null,
  ): Promise<void> {
    this.db
      .prepare(
        "UPDATE connected_storages SET status = ?, frozen_reason = ?, frozen_at = ? WHERE id = ?",
      )
      .run(status, frozenReason, frozenAt, storageId);
  }

  private accountFromRow(row: Record<string, unknown>): Account {
    return {
      id: String(row.id),
      username: String(row.username),
      passwordHash: String(row.password_hash),
      groupId: (row.group_id as string | null | undefined) ?? null,
      isOwner: row.is_owner === 1,
      createdAt: String(row.created_at),
    };
  }

  async createAccount(account: Account): Promise<void> {
    try {
      this.db
        .prepare(
          "INSERT INTO accounts (id, username, password_hash, group_id, is_owner, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          account.id,
          account.username,
          account.passwordHash,
          account.groupId,
          account.isOwner ? 1 : 0,
          account.createdAt,
        );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: accounts\.username/.test(error.message)) {
        throw new DuplicateUsernameError(account.username);
      }
      throw error;
    }
  }

  async getAccountByUsername(username: string): Promise<Account | null> {
    const row = this.db
      .prepare(
        "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts WHERE username = ?",
      )
      .get(username) as Record<string, unknown> | undefined;
    return row ? this.accountFromRow(row) : null;
  }

  async getAccountById(id: string): Promise<Account | null> {
    const row = this.db
      .prepare(
        "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts WHERE id = ?",
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.accountFromRow(row) : null;
  }

  async listAccounts(): Promise<Account[]> {
    const rows = this.db
      .prepare(
        "SELECT id, username, password_hash, group_id, is_owner, created_at FROM accounts ORDER BY created_at",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.accountFromRow(row));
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
    const rows = this.db.prepare(
      `SELECT id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry
       FROM sessions WHERE account_id = ? AND expires_at > ? AND remote_device IS NOT NULL ORDER BY created_at DESC`,
    ).all(accountId, now) as Array<Record<string, unknown>>;
    return rows.map(row => this.sessionFromRow(row));
  }

  async createSession(session: Session, expectedHash?: string): Promise<boolean> {
    return this.db.prepare(
      `INSERT INTO sessions (id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry)
       SELECT ?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE id = ? AND password_hash = ?)`,
    ).run(session.id, session.accountId, session.expiresAt, session.createdAt, session.remoteDevice ?? null,
      session.remoteOrigin ?? null, session.remoteEntry ?? null, expectedHash ?? null, session.accountId, expectedHash ?? null).changes === 1;
  }

  async getSession(id: string): Promise<Session | null> {
    const row = this.db
      .prepare("SELECT id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry FROM sessions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.sessionFromRow(row) : null;
  }

  async deleteSession(id: string): Promise<void> {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  async adoptDefaultAccount(input: { username: string; passwordHash: string }): Promise<void> {
    try {
      this.db
        .prepare("UPDATE accounts SET username = ?, password_hash = ? WHERE id = ?")
        .run(input.username, input.passwordHash, DEFAULT_ACCOUNT_ID);
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: accounts\.username/.test(error.message)) {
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
    return this.db.transaction(() => {
      const updated = this.db.prepare(
        "UPDATE accounts SET password_hash = COALESCE(?, password_hash) WHERE id = ? AND (? IS NULL OR password_hash = ?)",
      ).run(toggle ? null : change.passwordHash, accountId, change.expectedHash ?? null, change.expectedHash ?? null);
      if (!updated.changes) return false;
      if (toggle && change.requireLanAuth) {
        this.db.prepare("INSERT INTO app_settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = '1'").run(LAN_AUTH_SETTING_KEY);
      } else if (accountId === DEFAULT_ACCOUNT_ID && (toggle || !change.passwordHash)) {
        this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(LAN_AUTH_SETTING_KEY);
      }
      this.db.prepare("DELETE FROM sessions WHERE account_id = ? AND (? = 0 OR remote_entry = 'lan')").run(accountId, Number(toggle));
      const s = change.replacement;
      if (s) this.db.prepare(
        "INSERT INTO sessions (id, account_id, expires_at, created_at, remote_device, remote_origin, remote_entry) VALUES (?,?,?,?,?,?,?)",
      ).run(s.id, accountId, s.expiresAt, s.createdAt, s.remoteDevice ?? null, s.remoteOrigin ?? null, s.remoteEntry ?? null);
      return true;
    })();
  }

  async deleteSessionsForAccount(accountId: string, exceptSessionId?: string): Promise<void> {
    if (exceptSessionId === undefined) {
      this.db.prepare("DELETE FROM sessions WHERE account_id = ?").run(accountId);
    } else {
      this.db
        .prepare("DELETE FROM sessions WHERE account_id = ? AND id != ?")
        .run(accountId, exceptSessionId);
    }
  }

  async upsertDriveSpaceCache(entry: DriveSpaceCacheEntry): Promise<void> {
    if (!Number.isFinite(entry.totalBytes) || !Number.isFinite(entry.usedBytes)) return;
    this.db
      .prepare(
        "INSERT INTO drive_space_cache (storage_id, total_bytes, used_bytes, probed_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (storage_id) DO UPDATE SET total_bytes = excluded.total_bytes, used_bytes = excluded.used_bytes, probed_at = excluded.probed_at",
      )
      .run(entry.storageId, Math.trunc(entry.totalBytes), Math.trunc(entry.usedBytes), entry.probedAt);
  }

  async getDriveSpaceCache(storageId: string): Promise<DriveSpaceCacheEntry | null> {
    const row = this.db
      .prepare("SELECT storage_id, total_bytes, used_bytes, probed_at FROM drive_space_cache WHERE storage_id = ?")
      .get(storageId) as
      | { storage_id: string; total_bytes: number; used_bytes: number; probed_at: string }
      | undefined;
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
    const stmt = this.db.prepare(
      "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'present'), ?, ?, ?) " +
        "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET " +
        // Unknown facts (no file ids, no size, no quality) never erase known ones.
        "file_ids = CASE WHEN json_array_length(excluded.file_ids) > 0 THEN excluded.file_ids ELSE episode_copies.file_ids END, " +
        "subtitle_files = CASE WHEN json_array_length(excluded.file_ids) > 0 AND episode_copies.file_ids <> excluded.file_ids THEN excluded.subtitle_files WHEN json_array_length(excluded.subtitle_files) > 0 THEN excluded.subtitle_files ELSE episode_copies.subtitle_files END, " +
        "binding_source = CASE WHEN json_array_length(excluded.file_ids) > 0 AND episode_copies.file_ids <> excluded.file_ids THEN excluded.binding_source ELSE COALESCE(excluded.binding_source, episode_copies.binding_source) END, " +
        "size_bytes = COALESCE(excluded.size_bytes, episode_copies.size_bytes), " +
        "quality = CASE WHEN episode_copies.run_id = 'virtual_emby_backfill' THEN excluded.quality " +
        "WHEN json_array_length(episode_copies.file_ids) > 0 AND json_array_length(excluded.file_ids) > 0 AND episode_copies.file_ids <> excluded.file_ids THEN excluded.quality ELSE COALESCE(excluded.quality, episode_copies.quality) END, " +
        "run_id = excluded.run_id, recorded_at = excluded.recorded_at, " +
        // Preserve existing missing_on_drive tombstone when an inventory refresh omits fileStatus
        // for the same physical fileIds; reset only when explicit or when genuinely new fileIds land.
        "file_status = CASE " +
        "  WHEN ? IS NOT NULL THEN ? " +
        "  WHEN json_array_length(excluded.file_ids) = 0 OR episode_copies.file_ids = excluded.file_ids THEN episode_copies.file_status " +
        "  ELSE 'present' END, " +
        "verified_at = CASE " +
        "  WHEN ? IS NOT NULL THEN ? " +
        "  WHEN ? IS NOT NULL THEN NULL " +
        "  WHEN json_array_length(excluded.file_ids) = 0 OR episode_copies.file_ids = excluded.file_ids THEN episode_copies.verified_at " +
        "  ELSE NULL END",
    );
    const tx = this.db.transaction(() => {
      for (const copy of copies) {
        const explicitStatus = copy.fileStatus ?? null;
        const explicitVerifiedAt = copy.verifiedAt ?? null;
        stmt.run(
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
          explicitStatus,
          explicitStatus,
          explicitVerifiedAt,
          explicitVerifiedAt,
          explicitStatus,
        );
      }
    });
    tx.immediate();
  }

  async insertEpisodeCopiesIfAbsent(copies: readonly EpisodeCopy[]): Promise<number> {
    if (copies.length === 0) return 0;
    const stmt = this.db.prepare(
      "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'present'), ?, ?, ?) " +
        "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO NOTHING",
    );
    let inserted = 0;
    const tx = this.db.transaction(() => {
      for (const copy of copies) {
        const res = stmt.run(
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
        );
        inserted += Number(res.changes ?? 0);
      }
    });
    tx();
    return inserted;
  }

  async upsertIndexedEpisodeCopies(copies: readonly EpisodeCopy[]): Promise<number> {
    if (copies.length === 0) return 0;
    const stmt = this.db.prepare(
      "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'present'), ?, ?, ?) " +
        "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET " +
        "file_ids = excluded.file_ids, size_bytes = COALESCE(excluded.size_bytes, episode_copies.size_bytes), " +
        "quality = CASE WHEN episode_copies.run_id = 'virtual_emby_backfill' THEN excluded.quality ELSE COALESCE(excluded.quality, episode_copies.quality) END, " +
        "subtitle_files = excluded.subtitle_files, binding_source = excluded.binding_source, " +
        "run_id = excluded.run_id, recorded_at = excluded.recorded_at, verified_at = excluded.verified_at " +
        "WHERE episode_copies.file_status = 'present' AND json_array_length(episode_copies.file_ids) = 0",
    );
    let changed = 0;
    const tx = this.db.transaction(() => {
      for (const copy of copies) {
        const result = stmt.run(copy.trackedSeasonId, copy.episodeCode, copy.storageId, JSON.stringify(copy.fileIds),
          copy.sizeBytes !== null && Number.isFinite(copy.sizeBytes) ? Math.trunc(copy.sizeBytes) : null,
          copy.quality, copy.runId, copy.recordedAt, copy.fileStatus ?? null, copy.verifiedAt ?? null,
          JSON.stringify(copy.subtitleFiles ?? []), copy.bindingSource ?? null);
        changed += Number(result.changes ?? 0);
      }
    });
    tx.immediate();
    return changed;
  }

  async markEpisodeCopyFileMissing(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileId: string;
    verifiedAt: string;
  }): Promise<boolean> {
    let changed = false;
    this.db.transaction(() => {
      const params = [input.trackedSeasonId, input.episodeCode, input.storageId];
      const state = this.db.prepare("SELECT payload FROM episode_states WHERE tracked_season_id=? AND episode_code=? AND connected_storage_id=?")
        .get(...params) as { payload: string } | undefined;
      const row = this.db.prepare("SELECT file_ids, file_status, verified_at, binding_source FROM episode_copies WHERE tracked_season_id=? AND episode_code=? AND storage_id=?")
        .get(...params) as { file_ids: string; file_status: EpisodeCopyFileStatus; verified_at: string | null;
          binding_source: NonNullable<EpisodeCopy["bindingSource"]> | null } | undefined;
      const next = pruneMissingFile(row && { fileIds: JSON.parse(row.file_ids), fileStatus: row.file_status, verifiedAt: row.verified_at,
        bindingSource: row.binding_source },
        state && JSON.parse(state.payload), input.fileId);
      if (!next) return;
      changed = true;
      this.db.prepare("INSERT INTO episode_copies (tracked_season_id,episode_code,storage_id,file_ids,file_status,verified_at,recorded_at,run_id) " +
        "VALUES (?,?,?,?,?,?,?,'') ON CONFLICT (tracked_season_id,episode_code,storage_id) DO UPDATE SET " +
        "file_ids=excluded.file_ids,file_status=excluded.file_status,verified_at=excluded.verified_at")
        .run(...params, JSON.stringify(next.fileIds), next.fileStatus, input.verifiedAt, input.verifiedAt);
    }).immediate();
    return changed;
  }

  async verifyCopyStatus(expected: EpisodeCopy, status: EpisodeCopyFileStatus, verifiedAt: string, nextFileIds?: readonly string[]): Promise<boolean> {
    const ids = nextFileIds?.length ? JSON.stringify([...nextFileIds]) : null;
    return this.db.prepare(
      ids
        ? "UPDATE episode_copies SET file_status=?, verified_at=?, file_ids=? WHERE tracked_season_id=? AND episode_code=? AND storage_id=? " +
          "AND json(file_ids)=json(?) AND run_id=? AND recorded_at=? AND file_status=? AND verified_at IS ?"
        : "UPDATE episode_copies SET file_status=?, verified_at=? WHERE tracked_season_id=? AND episode_code=? AND storage_id=? " +
          "AND json(file_ids)=json(?) AND run_id=? AND recorded_at=? AND file_status=? AND verified_at IS ?",
    ).run(...(ids ? [status, verifiedAt, ids] : [status, verifiedAt]), expected.trackedSeasonId, expected.episodeCode, expected.storageId, JSON.stringify(expected.fileIds),
      expected.runId, expected.recordedAt, expected.fileStatus ?? "present", expected.verifiedAt ?? null).changes === 1;
  }

  async setEpisodeCopyFileStatus(input: {
    trackedSeasonId: string;
    episodeCode: string;
    storageId: string;
    fileStatus: EpisodeCopyFileStatus;
    verifiedAt: string;
  }): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source) " +
          "VALUES (?, ?, ?, '[]', NULL, NULL, '', ?, ?, ?, '[]', NULL) " +
          "ON CONFLICT (tracked_season_id, episode_code, storage_id) DO UPDATE SET " +
          "file_status = excluded.file_status, verified_at = excluded.verified_at",
      )
      .run(
        input.trackedSeasonId,
        input.episodeCode,
        input.storageId,
        input.verifiedAt,
        input.fileStatus,
        input.verifiedAt,
      );
  }

  async listEpisodeCopies(trackedSeasonId: string): Promise<EpisodeCopy[]> {
    const rows = this.db
      .prepare(
        "SELECT tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source " +
          "FROM episode_copies WHERE tracked_season_id = ? ORDER BY episode_code, storage_id",
      )
      .all(trackedSeasonId) as Array<{
      tracked_season_id: string;
      episode_code: string;
      storage_id: string;
      file_ids: string;
      size_bytes: number | null;
      quality: string | null;
      run_id: string;
      recorded_at: string;
      file_status: string | null;
      verified_at: string | null;
    }>;
    return rows.map((row) => mapSqliteEpisodeCopyRow(row));
  }

  async listEpisodeCopiesForSeasons(trackedSeasonIds: readonly string[]): Promise<EpisodeCopy[]> {
    if (trackedSeasonIds.length === 0) return [];
    const placeholders = trackedSeasonIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        "SELECT tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at, file_status, verified_at, subtitle_files, binding_source " +
          `FROM episode_copies WHERE tracked_season_id IN (${placeholders}) ORDER BY tracked_season_id, episode_code, storage_id`,
      )
      .all(...trackedSeasonIds) as Array<{
      tracked_season_id: string;
      episode_code: string;
      storage_id: string;
      file_ids: string;
      size_bytes: number | null;
      quality: string | null;
      run_id: string;
      recorded_at: string;
      file_status: string | null;
      verified_at: string | null;
    }>;
    return rows.map((row) => mapSqliteEpisodeCopyRow(row));
  }

  async upsertPlaybackProgress(entry: PlaybackProgress): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
          "position_ticks = excluded.position_ticks, duration_ticks = excluded.duration_ticks, " +
          "played = excluded.played, play_count = excluded.play_count, last_played_at = excluded.last_played_at, reset_at = " +
          "CASE WHEN ? THEN excluded.reset_at ELSE playback_progress.reset_at END",
      )
      .run(
        entry.accountId,
        Math.trunc(entry.tmdbId),
        entry.mediaType,
        Math.trunc(entry.seasonNumber),
        Math.trunc(entry.episodeNumber),
        Math.max(0, Math.trunc(entry.positionTicks)),
        Math.max(0, Math.trunc(entry.durationTicks)),
        entry.played ? 1 : 0,
        Math.max(0, Math.trunc(entry.playCount)),
        entry.lastPlayedAt,
        entry.resetAt ?? null,
        entry.resetAt !== undefined ? 1 : 0,
      );
  }

  async commitPlaybackReport(report: PlaybackReportWriteInput): Promise<PlaybackReportResult> {
    const wkey = normalizePlaybackWriterKey(report.item);
    const session = playbackReportSessionId(report);
    return this.db.transaction(() => {
      const wRow = this.db.prepare(
        "SELECT account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at " +
          "FROM playback_writers WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND season_number = ? AND episode_number = ?",
      ).get(wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber) as {
        account_id: string; media_namespace: "movie" | "tv"; tmdb_id: number; season_number: number; episode_number: number;
        source: "web" | "emby"; session_id: string; generation: number; last_order: number | null;
        terminal: number; resumed: number; last_receipt_json: string | null; updated_at: string;
      } | undefined;
      const writer: PlaybackWriterRecord | null = wRow
        ? {
            accountId: wRow.account_id,
            mediaNamespace: wRow.media_namespace,
            tmdbId: wRow.tmdb_id,
            seasonNumber: wRow.season_number,
            episodeNumber: wRow.episode_number,
            source: wRow.source,
            sessionId: wRow.session_id,
            generation: wRow.generation,
            lastOrder: wRow.last_order,
            terminal: Boolean(wRow.terminal),
            resumed: Boolean(wRow.resumed),
            lastReceiptJson: wRow.last_receipt_json,
            updatedAt: wRow.updated_at,
          }
        : null;
      const sRow = session !== undefined
        ? (this.db.prepare(
            "SELECT account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, retired, updated_at " +
              "FROM playback_writer_sessions WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND season_number = ? AND episode_number = ? AND source = ? AND session_id = ?",
          ).get(wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber, report.source, session) as {
            account_id: string; media_namespace: "movie" | "tv"; tmdb_id: number; season_number: number; episode_number: number;
            source: "web" | "emby"; session_id: string; generation: number; last_order: number | null;
            terminal: number; resumed: number; retired: number; updated_at: string;
          } | undefined)
        : undefined;
      const sessionState: PlaybackWriterSessionRecord | null = sRow
        ? {
            accountId: sRow.account_id,
            mediaNamespace: sRow.media_namespace,
            tmdbId: sRow.tmdb_id,
            seasonNumber: sRow.season_number,
            episodeNumber: sRow.episode_number,
            source: sRow.source,
            sessionId: sRow.session_id,
            generation: sRow.generation,
            lastOrder: sRow.last_order,
            terminal: Boolean(sRow.terminal),
            resumed: Boolean(sRow.resumed),
            retired: Boolean(sRow.retired),
            updatedAt: sRow.updated_at,
          }
        : null;
      const pRow = this.db.prepare(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          "FROM playback_progress WHERE account_id = ? AND tmdb_id = ? AND media_type = ? AND season_number = ? AND episode_number = ?",
      ).get(report.item.accountId, wkey.tmdbId, report.item.mediaType, wkey.seasonNumber, wkey.episodeNumber) as SqlitePlaybackProgressRow | undefined;
      const existing = pRow ? mapSqlitePlaybackProgressRow(pRow) : null;
      const decision = evaluatePlaybackReportDecision({ report, existing, writer, sessionState });
      if (decision.upsertRow) {
        const entry = decision.upsertRow;
        this.db.prepare(
          "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
            "position_ticks = excluded.position_ticks, duration_ticks = excluded.duration_ticks, " +
            "played = excluded.played, play_count = excluded.play_count, last_played_at = excluded.last_played_at, reset_at = " +
            "CASE WHEN ? THEN excluded.reset_at ELSE playback_progress.reset_at END",
        ).run(
          entry.accountId,
          Math.trunc(entry.tmdbId),
          entry.mediaType,
          Math.trunc(entry.seasonNumber),
          Math.trunc(entry.episodeNumber),
          Math.max(0, Math.trunc(entry.positionTicks)),
          Math.max(0, Math.trunc(entry.durationTicks)),
          entry.played ? 1 : 0,
          Math.max(0, Math.trunc(entry.playCount)),
          entry.lastPlayedAt,
          entry.resetAt ?? null,
          entry.resetAt !== undefined ? 1 : 0,
        );
      }
      if (decision.retirePendingSessions) {
        this.db.prepare(
          "UPDATE playback_writer_sessions SET retired = 1, updated_at = ? " +
            "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND season_number = ? AND episode_number = ? " +
            "AND retired = 0 AND generation = 0",
        ).run(
          report.now,
          wkey.accountId,
          wkey.mediaNamespace,
          wkey.tmdbId,
          wkey.seasonNumber,
          wkey.episodeNumber,
        );
      }
      for (const s of [decision.retiredSession, decision.nextSession]) {
        if (!s) continue;
        this.db.prepare(
          "INSERT INTO playback_writer_sessions (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, retired, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id) DO UPDATE SET " +
            "generation = excluded.generation, last_order = excluded.last_order, terminal = excluded.terminal, resumed = excluded.resumed, retired = excluded.retired, updated_at = excluded.updated_at",
        ).run(s.accountId, s.mediaNamespace, s.tmdbId, s.seasonNumber, s.episodeNumber, s.source, s.sessionId, s.generation, s.lastOrder, s.terminal ? 1 : 0, s.resumed ? 1 : 0, s.retired ? 1 : 0, s.updatedAt);
      }
      if (decision.nextWriter) {
        const w = decision.nextWriter;
        this.db.prepare(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "source = excluded.source, session_id = excluded.session_id, generation = excluded.generation, last_order = excluded.last_order, " +
            "terminal = excluded.terminal, resumed = excluded.resumed, last_receipt_json = excluded.last_receipt_json, updated_at = excluded.updated_at",
        ).run(w.accountId, w.mediaNamespace, w.tmdbId, w.seasonNumber, w.episodeNumber, w.source, w.sessionId, w.generation, w.lastOrder, w.terminal ? 1 : 0, w.resumed ? 1 : 0, w.lastReceiptJson, w.updatedAt);
      }
      return decision.result;
    }).immediate();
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
    const ns = isMovie ? "movie" : "tv";
    const tmdbId = Math.trunc(input.tmdbId);
    const sNum = isMovie ? 1 : input.seasonNumber === undefined ? undefined : Math.trunc(input.seasonNumber);
    const eNum = isMovie ? 1 : input.episodeNumber === undefined ? undefined : Math.trunc(input.episodeNumber);
    const clauses = ["account_id = ?", "media_namespace = ?", "tmdb_id = ?"];
    const filterParams: Array<string | number> = [input.accountId, ns, tmdbId];
    if (sNum !== undefined) {
      clauses.push("season_number = ?");
      filterParams.push(sNum);
    }
    if (eNum !== undefined) {
      clauses.push("episode_number = ?");
      filterParams.push(eNum);
    }
    const whereSql = clauses.join(" AND ");
    this.db.transaction(() => {
      if (sNum !== undefined && eNum !== undefined) {
        this.db.prepare(
          `UPDATE playback_writer_sessions SET retired = 1, updated_at = ? WHERE ${whereSql} AND retired = 0`,
        ).run(input.now, ...filterParams);
        this.db.prepare(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'web', '', 1, NULL, 1, 0, NULL, ?) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = excluded.updated_at",
        ).run(input.accountId, ns, tmdbId, sNum, eNum, input.now);
      } else {
        this.db.prepare(
          `UPDATE playback_writer_sessions SET retired = 1, updated_at = ? WHERE ${whereSql} AND retired = 0`,
        ).run(input.now, ...filterParams);
        this.db.prepare(
          `UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = ? WHERE ${whereSql}`,
        ).run(input.now, ...filterParams);
      }
    }).immediate();
  }

  async markPlaybackEpisodes(input: PlaybackEpisodeMark): Promise<void> {
    input.signal?.throwIfAborted();
    const targets = distinctPlaybackEpisodes(input.targets);
    const { accountId, tmdbId, mediaType, source, now } = input;
    this.db.transaction(() => {
      const progress = this.db.prepare(input.played ? `
        INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number,
          position_ticks, duration_ticks, played, play_count, last_played_at)
        VALUES (@accountId, @tmdbId, @mediaType, @seasonNumber, @episodeNumber, 0, 0, 1, 1, @now)
        ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET
          position_ticks = 0, played = 1, last_played_at = excluded.last_played_at,
          play_count = playback_progress.play_count + CASE WHEN playback_progress.played THEN 0 ELSE 1 END` : `
        UPDATE playback_progress SET position_ticks = 0, played = 0, last_played_at = @now
        WHERE account_id = @accountId AND tmdb_id = @tmdbId AND media_type = @mediaType
          AND season_number = @seasonNumber AND episode_number = @episodeNumber
          AND (played OR position_ticks <> 0 OR last_played_at <> '')`);
      const retire = this.db.prepare(`
        UPDATE playback_writer_sessions SET retired = 1, updated_at = ?
        WHERE account_id = ? AND media_namespace = 'tv' AND tmdb_id = ?
          AND season_number = ? AND episode_number = ? AND retired = 0
          AND (session_id <> '' OR generation = 0)`);
      const writer = this.db.prepare(`
        INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number,
          source, session_id, generation, terminal, resumed, updated_at)
        VALUES (?, 'tv', ?, ?, ?, ?, '', 1, 1, 0, ?)
        ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET
          source = excluded.source, session_id = '', generation = playback_writers.generation + 1, last_order = NULL,
          terminal = 1, resumed = 0, last_receipt_json = NULL, updated_at = excluded.updated_at`);
      for (const { seasonNumber, episodeNumber } of targets) {
        progress.run({ accountId, tmdbId, mediaType, seasonNumber, episodeNumber, now });
        retire.run(now, accountId, tmdbId, seasonNumber, episodeNumber);
        writer.run(accountId, tmdbId, seasonNumber, episodeNumber, source, now);
      }
    }).immediate();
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
    const ns = isMovie ? "movie" : "tv";
    let changed = false;
    this.db.transaction(() => {
      const existingRows = (this.db.prepare(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          `FROM playback_progress WHERE account_id = ? AND tmdb_id = ? AND ${isMovie ? "media_type = 'movie'" : "media_type != 'movie'"}`,
      ).all(input.accountId, tmdbId) as SqlitePlaybackProgressRow[]).map(mapSqlitePlaybackProgressRow);

      if (!input.played) {
        for (const row of existingRows) {
          if (!row.played && row.positionTicks === 0 && !row.lastPlayedAt) continue;
          changed = true;
          this.db.prepare(
            "UPDATE playback_progress SET position_ticks = 0, played = 0, last_played_at = ? " +
              "WHERE account_id = ? AND tmdb_id = ? AND media_type = ? AND season_number = ? AND episode_number = ?",
          ).run(input.now, input.accountId, tmdbId, row.mediaType, row.seasonNumber, row.episodeNumber);
        }
        this.db.prepare(
          "UPDATE playback_writer_sessions SET retired = 1, updated_at = ? " +
            "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND retired = 0",
        ).run(input.now, input.accountId, ns, tmdbId);
        this.db.prepare(
          "UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = ? " +
            "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ?",
        ).run(input.now, input.accountId, ns, tmdbId);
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
        this.db.prepare(
          "INSERT INTO playback_progress (account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at) " +
            "VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, NULL) " +
            "ON CONFLICT (account_id, tmdb_id, media_type, season_number, episode_number) DO UPDATE SET " +
            "position_ticks = 0, duration_ticks = excluded.duration_ticks, played = 1, play_count = excluded.play_count, last_played_at = excluded.last_played_at",
        ).run(input.accountId, tmdbId, input.mediaType, sNum, eNum, prev?.durationTicks ?? 0, prev?.played ? prev.playCount : (prev?.playCount ?? 0) + 1, input.now);
        this.db.prepare(
          "INSERT INTO playback_writers (account_id, media_namespace, tmdb_id, season_number, episode_number, source, session_id, generation, last_order, terminal, resumed, last_receipt_json, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'web', '', 1, NULL, 1, 0, NULL, ?) " +
            "ON CONFLICT (account_id, media_namespace, tmdb_id, season_number, episode_number) DO UPDATE SET " +
            "session_id = '', generation = playback_writers.generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = excluded.updated_at",
        ).run(input.accountId, ns, tmdbId, sNum, eNum, input.now);
        touched.add(`${sNum}:${eNum}`);
      }
      this.db.prepare(
        "UPDATE playback_writer_sessions SET retired = 1, updated_at = ? " +
          "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND retired = 0",
      ).run(input.now, input.accountId, ns, tmdbId);
      const otherWriters = this.db.prepare(
        "SELECT season_number, episode_number FROM playback_writers WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ?",
      ).all(input.accountId, ns, tmdbId) as Array<{ season_number: number; episode_number: number }>;
      for (const w of otherWriters) {
        if (touched.has(`${w.season_number}:${w.episode_number}`)) continue;
        this.db.prepare(
          "UPDATE playback_writers SET session_id = '', generation = generation + 1, last_order = NULL, terminal = 1, resumed = 0, updated_at = ? " +
            "WHERE account_id = ? AND media_namespace = ? AND tmdb_id = ? AND season_number = ? AND episode_number = ?",
        ).run(input.now, input.accountId, ns, tmdbId, w.season_number, w.episode_number);
      }
    }).immediate();
    return { changed };
  }

  async getPlaybackProgress(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber: number;
    episodeNumber: number;
  }): Promise<PlaybackProgress | null> {
    const row = this.db
      .prepare(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          "FROM playback_progress WHERE account_id = ? AND tmdb_id = ? AND media_type = ? AND season_number = ? AND episode_number = ?",
      )
      .get(
        input.accountId,
        Math.trunc(input.tmdbId),
        input.mediaType,
        Math.trunc(input.seasonNumber),
        Math.trunc(input.episodeNumber),
      ) as SqlitePlaybackProgressRow | undefined;
    return row ? mapSqlitePlaybackProgressRow(row) : null;
  }

  async listPlaybackProgress(
    accountId: string,
    filter?: { tmdbId?: number; mediaType?: MediaType },
  ): Promise<PlaybackProgress[]> {
    const clauses = ["account_id = ?"];
    const params: Array<string | number> = [accountId];
    if (filter?.mediaType !== undefined) {
      clauses.push("media_type = ?");
      params.push(filter.mediaType);
    }
    if (filter?.tmdbId !== undefined) {
      clauses.push("tmdb_id = ?");
      params.push(Math.trunc(filter.tmdbId));
    }
    const rows = this.db
      .prepare(
        "SELECT account_id, tmdb_id, media_type, season_number, episode_number, position_ticks, duration_ticks, played, play_count, last_played_at, reset_at " +
          `FROM playback_progress WHERE ${clauses.join(" AND ")} ORDER BY last_played_at DESC`,
      )
      .all(...params) as SqlitePlaybackProgressRow[];
    return rows.map((row) => mapSqlitePlaybackProgressRow(row));
  }

  async upsertLocalSubtitle(
    entry: LocalSubtitle,
    options?: { maxPerEpisode?: number },
  ): Promise<{ subtitle: LocalSubtitle; deduplicated: boolean }> {
    const tmdbId = Math.trunc(entry.tmdbId);
    const seasonNumber = Math.trunc(entry.seasonNumber);
    const sizeBytes = Math.max(0, Math.trunc(entry.sizeBytes));
    const cols =
      "id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at";
    const tx = this.db.transaction((): { subtitle: LocalSubtitle; deduplicated: boolean } => {
      const existing = this.db
        .prepare(
          `SELECT ${cols} FROM local_subtitles ` +
            "WHERE account_id = ? AND tmdb_id = ? AND media_type = ? AND season_number = ? AND episode_code = ? AND sha256 = ?",
        )
        .get(entry.accountId, tmdbId, entry.mediaType, seasonNumber, entry.episodeCode, entry.sha256) as
        | SqliteLocalSubtitleRow
        | undefined;
      if (existing) {
        return { subtitle: mapSqliteLocalSubtitleRow(existing), deduplicated: true };
      }
      if (options?.maxPerEpisode !== undefined) {
        const countRow = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM local_subtitles " +
              "WHERE account_id = ? AND tmdb_id = ? AND media_type = ? AND season_number = ? AND episode_code = ?",
          )
          .get(entry.accountId, tmdbId, entry.mediaType, seasonNumber, entry.episodeCode) as { cnt: number };
        if (Number(countRow.cnt) >= options.maxPerEpisode) {
          throw new Error(
            `LOCAL_SUBTITLE_LIMIT_REACHED: ${entry.episodeCode} already has ${options.maxPerEpisode} local subtitles`,
          );
        }
      }
      this.db
        .prepare(
          `INSERT INTO local_subtitles (${cols}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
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
          entry.isForced ? 1 : 0,
          entry.isHearingImpaired ? 1 : 0,
          sizeBytes,
          entry.sha256,
          entry.source,
          entry.sourceRef ?? null,
          entry.createdAt,
        );
      return {
        subtitle: { ...entry, tmdbId, seasonNumber, sizeBytes },
        deduplicated: false,
      };
    });
    return tx();
  }

  async listLocalSubtitles(input: {
    accountId: string;
    tmdbId: number;
    mediaType: MediaType;
    seasonNumber?: number;
    episodeCode?: string;
  }): Promise<LocalSubtitle[]> {
    const clauses = ["account_id = ?", "media_type = ?", "tmdb_id = ?"];
    const params: Array<string | number> = [input.accountId, input.mediaType, Math.trunc(input.tmdbId)];
    if (input.seasonNumber !== undefined) {
      clauses.push("season_number = ?");
      params.push(Math.trunc(input.seasonNumber));
    }
    if (input.episodeCode !== undefined) {
      clauses.push("episode_code = ?");
      params.push(input.episodeCode);
    }
    const rows = this.db
      .prepare(
        "SELECT id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at " +
          `FROM local_subtitles WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as SqliteLocalSubtitleRow[];
    return rows
      .map((row) => mapSqliteLocalSubtitleRow(row))
      .sort(
        (a, b) =>
          a.seasonNumber - b.seasonNumber ||
          compareEpisodeCodes(a.episodeCode, b.episodeCode) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
  }

  async listAllLocalSubtitles(accountId: string): Promise<LocalSubtitle[]> {
    return (this.db.prepare("SELECT * FROM local_subtitles WHERE account_id = ? ORDER BY created_at ASC, id ASC")
      .all(accountId) as SqliteLocalSubtitleRow[]).map(mapSqliteLocalSubtitleRow);
  }

  async getLocalSubtitleById(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    const row = this.db
      .prepare(
        "SELECT id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at " +
          "FROM local_subtitles WHERE account_id = ? AND id = ?",
      )
      .get(input.accountId, input.id) as SqliteLocalSubtitleRow | undefined;
    return row ? mapSqliteLocalSubtitleRow(row) : null;
  }

  async deleteLocalSubtitle(input: { accountId: string; id: string }): Promise<LocalSubtitle | null> {
    const row = this.db
      .prepare(
        "SELECT id, account_id, tmdb_id, media_type, season_number, episode_code, file_name, storage_key, ext, codec, language, title, is_forced, is_hearing_impaired, size_bytes, sha256, source, source_ref, created_at " +
          "FROM local_subtitles WHERE account_id = ? AND id = ?",
      )
      .get(input.accountId, input.id) as SqliteLocalSubtitleRow | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM local_subtitles WHERE account_id = ? AND id = ?").run(input.accountId, input.id);
    return mapSqliteLocalSubtitleRow(row);
  }

  async listTitlesMissingGenreIndex(accountId: string): Promise<GenreIndexTarget[]> {
    return this.db.prepare(`
      SELECT t.id, json_extract(t.payload, '$.type') AS type, json_extract(t.payload, '$.tmdbId') AS tmdbId
      FROM media_titles t WHERE json_type(t.payload, '$.genres') IS NULL AND t.id IN (
        SELECT media_title_id FROM tracked_seasons WHERE account_id = ? AND id NOT LIKE 'staging-janitor%'
      ) ORDER BY t.id`).all(accountId) as GenreIndexTarget[];
  }

  async compareAndSetTitleGenres(input: GenreIndexFill): Promise<boolean> {
    const genres = normalizeGenreIds(input.genres);
    if (!genres) return false;
    return this.db.prepare(`
      UPDATE media_titles SET payload = json_set(payload, '$.genres', json(?)) WHERE id = ?
        AND json_extract(payload, '$.type') = ? AND json_extract(payload, '$.tmdbId') = ?
        AND json_type(payload, '$.genres') IS NULL AND EXISTS (
          SELECT 1 FROM tracked_seasons s WHERE s.media_title_id = media_titles.id AND s.account_id = ?
            AND s.id NOT LIKE 'staging-janitor%'
        )`).run(JSON.stringify(genres), input.id, input.type, input.tmdbId, input.accountId).changes === 1;
  }

  async getTmdbEnrichment(input: {
    tmdbKind: TmdbEnrichmentKind;
    tmdbId: number;
    seasonNumber: number;
  }): Promise<TmdbEnrichmentRecord | null> {
    const row = this.db
      .prepare(
        "SELECT tmdb_kind, tmdb_id, season_number, payload, fetched_at " +
          "FROM tmdb_enrichment_cache WHERE tmdb_kind = ? AND tmdb_id = ? AND season_number = ?",
      )
      .get(input.tmdbKind, Math.trunc(input.tmdbId), Math.trunc(input.seasonNumber)) as
      | SqliteTmdbEnrichmentRow
      | undefined;
    return row ? mapSqliteTmdbEnrichmentRow(row) : null;
  }

  async listTmdbEnrichments(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentRecord[]> {
    if (keys.length === 0) return [];
    const byKind: Array<{ kind: TmdbEnrichmentKind; ids: number[] }> = [
      { kind: "movie", ids: [...new Set(keys.filter((k) => k.tmdbKind === "movie").map((k) => Math.trunc(k.tmdbId)))] },
      { kind: "tv", ids: [...new Set(keys.filter((k) => k.tmdbKind === "tv").map((k) => Math.trunc(k.tmdbId)))] },
    ];
    const out: TmdbEnrichmentRecord[] = [];
    const CHUNK = 400;
    for (const group of byKind) {
      for (let i = 0; i < group.ids.length; i += CHUNK) {
        const slice = group.ids.slice(i, i + CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        const rows = this.db
          .prepare(
            `SELECT tmdb_kind, tmdb_id, season_number, payload, fetched_at FROM tmdb_enrichment_cache WHERE tmdb_kind = ? AND tmdb_id IN (${placeholders})`,
          )
          .all(group.kind, ...slice) as SqliteTmdbEnrichmentRow[];
        for (const row of rows) {
          const mapped = mapSqliteTmdbEnrichmentRow(row);
          if (mapped) out.push(mapped);
        }
      }
    }
    return out;
  }

  async listTmdbEnrichmentMeta(
    keys: ReadonlyArray<{ tmdbKind: TmdbEnrichmentKind; tmdbId: number }>,
  ): Promise<TmdbEnrichmentMeta[]> {
    if (keys.length === 0) return [];
    const byKind: Array<{ kind: TmdbEnrichmentKind; ids: number[] }> = [
      { kind: "movie", ids: [...new Set(keys.filter((k) => k.tmdbKind === "movie").map((k) => Math.trunc(k.tmdbId)))] },
      { kind: "tv", ids: [...new Set(keys.filter((k) => k.tmdbKind === "tv").map((k) => Math.trunc(k.tmdbId)))] },
    ];
    const out: TmdbEnrichmentMeta[] = [];
    const CHUNK = 400;
    for (const group of byKind) {
      for (let i = 0; i < group.ids.length; i += CHUNK) {
        const slice = group.ids.slice(i, i + CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        const rows = this.db
          .prepare(
            `SELECT tmdb_kind, tmdb_id, season_number, ` +
              `CASE WHEN json_valid(payload) AND json_type(payload, '$.genreIds') = 'array' THEN json_extract(payload, '$.genreIds') END AS genre_ids, ` +
              `CASE WHEN json_valid(payload) = 1 AND json_type(payload, '$.status') = 'text' THEN json_extract(payload, '$.status') ELSE NULL END AS status, CASE WHEN json_valid(payload) THEN json_type(payload, '$.lastEpisodeToAir') IS NOT NULL ELSE 0 END AS broadcast_checked, fetched_at ` +
              `FROM tmdb_enrichment_cache WHERE tmdb_kind = ? AND tmdb_id IN (${placeholders}) AND ` +
              `CASE WHEN json_valid(payload) = 1 THEN (` +
              `(season_number = 0 AND json_type(payload, '$.genres') = 'array' AND json_type(payload, '$.studios') = 'array' AND json_type(payload, '$.people') = 'array' AND (json_type(payload, '$.status') IS NULL OR json_type(payload, '$.status') = 'text')) ` +
              `OR (season_number > 0 AND tmdb_kind = 'tv' AND json_type(payload, '$.episodes') = 'array' AND json_type(payload, '$.seasonNumber') IN ('integer', 'real') AND json_extract(payload, '$.seasonNumber') = season_number)` +
              `) ELSE 0 END = 1`,
          )
          .all(group.kind, ...slice) as Array<{
          tmdb_kind: string;
          tmdb_id: number;
          season_number: number;
          status: string | null;
          broadcast_checked: number;
          genre_ids: string | null;
          fetched_at: string;
        }>;
        for (const row of rows) {
          if (row.tmdb_kind !== "movie" && row.tmdb_kind !== "tv") continue;
          const tmdbId = Number(row.tmdb_id);
          const seasonNumber = Number(row.season_number);
          if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !Number.isInteger(seasonNumber) || seasonNumber < 0) continue;
          const genreIds = seasonNumber === 0 && row.genre_ids && normalizeGenreIds(JSON.parse(row.genre_ids));
          out.push({
            ...(genreIds ? { genreIds } : {}),
            tmdbKind: row.tmdb_kind,
            tmdbId,
            seasonNumber,
            ...(typeof row.status === "string" && row.status ? { status: row.status } : {}),
            ...(row.broadcast_checked ? { broadcastChecked: true } : {}),
            fetchedAt: String(row.fetched_at),
          });
        }
      }
    }
    return out;
  }

  async upsertTmdbEnrichment(record: TmdbEnrichmentRecord): Promise<void> {
    assertValidTmdbEnrichmentRecord(record);
    const seasonNumber = Math.trunc(record.seasonNumber);
    const payload = seasonNumber === 0 ? record.titleData : record.seasonData;
    this.db
      .prepare(
        "INSERT INTO tmdb_enrichment_cache (tmdb_kind, tmdb_id, season_number, payload, fetched_at) " +
          "VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (tmdb_kind, tmdb_id, season_number) DO UPDATE SET " +
          "payload = excluded.payload, fetched_at = excluded.fetched_at",
      )
      .run(record.tmdbKind, Math.trunc(record.tmdbId), seasonNumber, JSON.stringify(payload), record.fetchedAt);
  }

  async appendMuseMessage(entry: MuseMessageRecord): Promise<void> {
    if (entry.role !== "user" && entry.role !== "assistant") {
      throw new Error(`Invalid Muse message role: ${String(entry.role)}`);
    }
    if (entry.channel !== "web" && entry.channel !== "telegram" && entry.channel !== "wechat") {
      throw new Error(`Invalid Muse message channel: ${String(entry.channel)}`);
    }
    this.db
      .prepare(
        "INSERT INTO muse_messages (id, account_id, role, parts_json, channel, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET parts_json = excluded.parts_json, channel = excluded.channel " +
          "WHERE muse_messages.account_id = excluded.account_id AND muse_messages.role = excluded.role",
      )
      .run(entry.id, entry.accountId, entry.role, entry.partsJson, entry.channel, entry.createdAt);
  }

  async getMuseMessageById(accountId: string, messageId: string): Promise<MuseMessageRecord | null> {
    type Row = {
      id: string;
      account_id: string;
      role: string;
      parts_json: string;
      channel: string;
      created_at: string;
    };
    const row = this.db
      .prepare(
        `SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages ` +
          `WHERE id = ? AND account_id = ? AND ${MUSE_VALID_SQL_PREDICATE}`,
      )
      .get(messageId, accountId) as Row | undefined;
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
    type Row = {
      id: string;
      account_id: string;
      role: string;
      parts_json: string;
      channel: string;
      created_at: string;
    };
    const rows = this.db
      .prepare(
        `SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages ` +
          `WHERE account_id = ? AND role = 'assistant' AND ${MUSE_VALID_SQL_PREDICATE} AND instr(parts_json, ?) > 0 ` +
          `ORDER BY created_at DESC, id DESC`,
      )
      .all(accountId, toolCallId) as Row[];
    for (const row of rows) {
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
    const info = this.db
      .prepare(
        "UPDATE muse_messages SET parts_json = ? WHERE id = ? AND account_id = ? AND parts_json = ?",
      )
      .run(nextPartsJson, messageId, accountId, expectedPartsJson);
    return info.changes > 0;
  }

  async listMuseMessages(
    accountId: string,
    options?: {
      limit?: number;
      after?: { createdAt: string; id: string };
      before?: { createdAt: string; id: string };
    },
  ): Promise<MuseMessageRecord[]> {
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
    let rows: Row[];
    if (options?.after) {
      rows = this.db
        .prepare(
          "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
            `WHERE account_id = ? AND ${validPredicate} AND (created_at > ? OR (created_at = ? AND id > ?)) ` +
            "ORDER BY created_at ASC, id ASC LIMIT ?",
        )
        .all(accountId, options.after.createdAt, options.after.createdAt, options.after.id, limit) as Row[];
    } else if (options?.before) {
      rows = this.db
        .prepare(
          "SELECT id, account_id, role, parts_json, channel, created_at FROM (" +
            "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
            `WHERE account_id = ? AND ${validPredicate} AND (created_at < ? OR (created_at = ? AND id < ?)) ` +
            "ORDER BY created_at DESC, id DESC LIMIT ?" +
            ") ORDER BY created_at ASC, id ASC",
        )
        .all(accountId, options.before.createdAt, options.before.createdAt, options.before.id, limit) as Row[];
    } else {
      rows = this.db
        .prepare(
          "SELECT id, account_id, role, parts_json, channel, created_at FROM (" +
            "SELECT id, account_id, role, parts_json, channel, created_at FROM muse_messages " +
            `WHERE account_id = ? AND ${validPredicate} ORDER BY created_at DESC, id DESC LIMIT ?` +
            ") ORDER BY created_at ASC, id ASC",
        )
        .all(accountId, limit) as Row[];
    }
    const out: MuseMessageRecord[] = [];
    for (const row of rows) {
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

    const limit = Math.min(20, Math.max(1, Math.floor(options?.limit ?? 8)));
    const excludeIds = (options?.excludeMessageIds ?? []).filter(Boolean).slice(0, 200);
    const excludeSet = new Set(excludeIds);
    const params: unknown[] = [accountId];
    const whereClauses = [`account_id = ?`, MUSE_VALID_SQL_PREDICATE];

    if (excludeIds.length > 0) {
      whereClauses.push(`id NOT IN (${excludeIds.map(() => "?").join(", ")})`);
      params.push(...excludeIds);
    }
    for (const tok of tokens) {
      const lower = tok.toLowerCase();
      const upper = tok.toUpperCase();
      if (lower !== upper && !/^[\x00-\x7f]*$/.test(tok)) {
        whereClauses.push(`(parts_json LIKE ? ESCAPE '\\' OR parts_json LIKE ? ESCAPE '\\')`);
        params.push(`%${escapeSqlLike(lower)}%`, `%${escapeSqlLike(upper)}%`);
      } else {
        whereClauses.push(`parts_json LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeSqlLike(tok)}%`);
      }
    }
    const scanCap = Math.min(200, Math.max(48, limit * 8));
    params.push(scanCap);

    const rows = this.db
      .prepare(
        `SELECT id, role, parts_json, created_at FROM muse_messages ` +
          `WHERE ${whereClauses.join(" AND ")} ` +
          `ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      role: string;
      parts_json: string;
      created_at: string;
    }>;

    const hits: MuseMessageSearchHit[] = [];
    for (const row of rows) {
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
    this.db
      .prepare("DELETE FROM muse_messages WHERE account_id = ? AND id = ?")
      .run(accountId, messageId);
  }

  async clearMuseMessages(accountId: string): Promise<void> {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM muse_messages WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM muse_threads WHERE account_id = ?").run(accountId);
      const row = this.db
        .prepare("SELECT value FROM account_settings WHERE account_id = ? AND key = ?")
        .get(accountId, MUSE_THREAD_EPOCH_SETTING_KEY) as { value: string } | undefined;
      const nextEpoch = String((Number(row?.value) || 0) + 1);
      this.db
        .prepare(
          "INSERT INTO account_settings (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
        )
        .run(accountId, MUSE_THREAD_EPOCH_SETTING_KEY, nextEpoch);
    });
    tx.immediate();
  }

  async getMuseThread(accountId: string): Promise<MuseThreadRecord | null> {
    const row = this.db
      .prepare(
        "SELECT account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at FROM muse_threads WHERE account_id = ?",
      )
      .get(accountId) as
      | {
          account_id: string;
          summary: string;
          compacted_through_id: string;
          compacted_through_created_at: string;
          last_prompt_tokens: number;
          compacted_count: number;
          updated_at: string;
        }
      | undefined;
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
    this.db
      .prepare(
        "INSERT INTO muse_threads (account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id) DO UPDATE SET summary = excluded.summary, compacted_through_id = excluded.compacted_through_id, compacted_through_created_at = excluded.compacted_through_created_at, last_prompt_tokens = excluded.last_prompt_tokens, compacted_count = excluded.compacted_count, updated_at = excluded.updated_at",
      )
      .run(
        entry.accountId,
        entry.summary,
        entry.compactedThroughId,
        entry.compactedThroughCreatedAt ?? "",
        entry.lastPromptTokens ?? 0,
        entry.compactedCount,
        entry.updatedAt,
      );
  }

  async compareAndUpsertMuseThread(
    entry: MuseThreadRecord,
    expectedCompactedThroughId: string | null,
    expectedEpoch?: string | null,
  ): Promise<boolean> {
    const tx = this.db.transaction(() => {
      if (expectedEpoch !== undefined) {
        const epochRow = this.db
          .prepare("SELECT value FROM account_settings WHERE account_id = ? AND key = ?")
          .get(entry.accountId, MUSE_THREAD_EPOCH_SETTING_KEY) as { value: string } | undefined;
        const currentRaw = epochRow?.value ?? null;
        const normCurrent = currentRaw && currentRaw !== "0" ? currentRaw : "0";
        const normExpected = expectedEpoch && expectedEpoch !== "0" ? expectedEpoch : "0";
        if (normCurrent !== normExpected) return false;
      }
      if (expectedCompactedThroughId === null) {
        const res = this.db
          .prepare(
            "INSERT INTO muse_threads (account_id, summary, compacted_through_id, compacted_through_created_at, last_prompt_tokens, compacted_count, updated_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id) DO NOTHING",
          )
          .run(
            entry.accountId,
            entry.summary,
            entry.compactedThroughId,
            entry.compactedThroughCreatedAt ?? "",
            entry.lastPromptTokens ?? 0,
            entry.compactedCount,
            entry.updatedAt,
          );
        return Number(res.changes ?? 0) === 1;
      }
      const res = this.db
        .prepare(
          "UPDATE muse_threads SET summary = ?, compacted_through_id = ?, compacted_through_created_at = ?, last_prompt_tokens = ?, compacted_count = ?, updated_at = ? " +
            "WHERE account_id = ? AND compacted_through_id = ?",
        )
        .run(
          entry.summary,
          entry.compactedThroughId,
          entry.compactedThroughCreatedAt ?? "",
          entry.lastPromptTokens ?? 0,
          entry.compactedCount,
          entry.updatedAt,
          entry.accountId,
          expectedCompactedThroughId,
        );
      return Number(res.changes ?? 0) === 1;
    });
    return tx.immediate();
  }

  async upsertMuseSpace(entry: MuseSpaceRecord): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO muse_spaces (id, account_id, slug, title, kind, spec_json, pinned, status, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id, slug) DO UPDATE SET " +
          "title = excluded.title, kind = excluded.kind, spec_json = excluded.spec_json, " +
          "pinned = excluded.pinned, status = excluded.status, updated_at = excluded.updated_at",
      )
      .run(
        entry.id,
        entry.accountId,
        entry.slug,
        entry.title,
        entry.kind,
        entry.specJson,
        entry.pinned ? 1 : 0,
        entry.status,
        entry.updatedAt,
      );
  }

  async listMuseSpaces(accountId: string): Promise<MuseSpaceRecord[]> {
    const rows = this.db
      .prepare(
        "SELECT id, account_id, slug, title, kind, spec_json, pinned, status, updated_at " +
          "FROM muse_spaces WHERE account_id = ? ORDER BY pinned DESC, updated_at DESC",
      )
      .all(accountId) as Array<{
      id: string;
      account_id: string;
      slug: string;
      title: string;
      kind: string;
      spec_json: string;
      pinned: number;
      status: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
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
    this.db.prepare("DELETE FROM muse_spaces WHERE account_id = ? AND slug = ?").run(accountId, slug);
  }

  async upsertUserMemory(entry: UserMemoryRecord): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO user_memories (id, account_id, key, content, updated_at) " +
          "VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id, key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
      )
      .run(entry.id, entry.accountId, entry.key, entry.content, entry.updatedAt);
  }

  async listUserMemories(accountId: string): Promise<UserMemoryRecord[]> {
    const rows = this.db
      .prepare("SELECT id, account_id, key, content, updated_at FROM user_memories WHERE account_id = ? ORDER BY updated_at DESC")
      .all(accountId) as Array<{
      id: string;
      account_id: string;
      key: string;
      content: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      id: String(row.id),
      accountId: String(row.account_id),
      key: String(row.key),
      content: String(row.content),
      updatedAt: String(row.updated_at),
    }));
  }

  async deleteUserMemory(accountId: string, key: string): Promise<void> {
    this.db.prepare("DELETE FROM user_memories WHERE account_id = ? AND key = ?").run(accountId, key);
  }

  async obtainedEpisodesForSeason(
    trackedSeasonId: string,
    accountId: string = DEFAULT_ACCOUNT_ID,
  ): Promise<CrossDriveEpisodeOwnership[]> {
    const copies = await this.listEpisodeCopies(trackedSeasonId);
    const rows = this.db
      .prepare(
        "SELECT e.connected_storage_id AS connected_storage_id, e.payload AS payload " +
          "FROM episode_states e " +
          "JOIN tracked_seasons ts ON e.tracked_season_id = ts.id AND e.connected_storage_id = ts.connected_storage_id " +
          "WHERE e.tracked_season_id = ? AND ts.account_id = ? " +
          "ORDER BY CAST(json_extract(ts.payload, '$.latestAiredEpisode') AS INTEGER) DESC, e.connected_storage_id",
      )
      .all(trackedSeasonId, accountId) as Array<{
      connected_storage_id: string;
      payload: string;
    }>;

    const byDrive = new Map<string, EpisodeState[]>();
    for (const row of rows) {
      const ep = JSON.parse(row.payload) as EpisodeState;
      const list = byDrive.get(row.connected_storage_id) ?? [];
      list.push(ep);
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
    const recordedAt = input.now ?? new Date().toISOString();
    const expiresAt = input.permanent
      ? null
      : new Date(new Date(recordedAt).getTime() + (input.ttlMs ?? MAGNET_DEAD_LINK_TTL_MS)).toISOString();
    // Idempotent: keep the first record (when it was first proven dead).
    this.db
      .prepare(
        "INSERT INTO dead_links (key, kind, reason, permanent, expires_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
      )
      .run(input.key, input.kind, input.reason, input.permanent ? 1 : 0, expiresAt, recordedAt);
  }

  async listAgentMemories(input: Parameters<AgentMemoryStore["listAgentMemories"]>[0]): Promise<AgentMemory[]> {
    const rows = this.db
      .prepare(
        "SELECT * FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? ORDER BY updated_at DESC, name ASC",
      )
      .all(input.accountId, input.scope, agentMemoryTitleKeyColumn(input.scope, input.titleKey)) as AgentMemoryRow[];
    return rows.map(agentMemoryFromRow);
  }

  async upsertAgentMemory(input: Parameters<AgentMemoryStore["upsertAgentMemory"]>[0]): Promise<AgentMemory> {
    const titleKey = agentMemoryTitleKeyColumn(input.entry.scope, input.titleKey);
    return this.db.transaction((): AgentMemory => {
    if (input.onlyDrive) {
      const current = this.db
        .prepare("SELECT provider FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? AND name = ?")
        .get(input.accountId, input.entry.scope, titleKey, input.entry.name) as { provider: string | null } | undefined;
      if (current && !memoryDriveAllows(current.provider, input.onlyDrive, input.legacyDrive)) {
        throw memoryOtherDriveError(input.entry.scope, input.entry.name, current.provider!, input.onlyDrive);
      }
    }
    if (input.maxEntries !== undefined) {
      const exists = this.db
        .prepare("SELECT 1 FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? AND name = ?")
        .get(input.accountId, input.entry.scope, titleKey, input.entry.name);
      if (!exists) {
        const { n } = this.db
          .prepare("SELECT count(*) AS n FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ?")
          .get(input.accountId, input.entry.scope, titleKey) as { n: number };
        if (n >= input.maxEntries) throw memoryFullError(input.entry.scope, n, input.maxEntries);
      }
    }
    this.db
      .prepare(
        "INSERT INTO agent_memories (id, account_id, scope, title_key, name, description, kind, body, provider, created_at, updated_at, last_used_at, source_run_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) " +
          "ON CONFLICT (account_id, scope, title_key, name) DO UPDATE SET description = excluded.description, kind = excluded.kind, " +
          "body = excluded.body, provider = excluded.provider, updated_at = excluded.updated_at, " +
          "source_run_id = COALESCE(excluded.source_run_id, agent_memories.source_run_id)",
      )
      .run(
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
        input.now,
        input.sourceRunId ?? null,
      );
    const row = this.db
      .prepare("SELECT * FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? AND name = ?")
      .get(input.accountId, input.entry.scope, titleKey, input.entry.name) as AgentMemoryRow;
    return agentMemoryFromRow(row);
    })();
  }

  async deleteAgentMemory(input: Parameters<AgentMemoryStore["deleteAgentMemory"]>[0]): Promise<boolean> {
    const titleKey = agentMemoryTitleKeyColumn(input.scope, input.titleKey);
    return this.db.transaction((): boolean => {
      if (input.onlyDrive) {
        const current = this.db
          .prepare("SELECT provider FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? AND name = ?")
          .get(input.accountId, input.scope, titleKey, input.name) as { provider: string | null } | undefined;
        if (current && !memoryDriveAllows(current.provider, input.onlyDrive, input.legacyDrive)) {
          throw memoryOtherDriveError(input.scope, input.name, current.provider!, input.onlyDrive);
        }
      }
      const result = this.db
        .prepare("DELETE FROM agent_memories WHERE account_id = ? AND scope = ? AND title_key = ? AND name = ?")
        .run(input.accountId, input.scope, titleKey, input.name);
      return result.changes > 0;
    })();
  }

  async listCuePosterPaths(accountId: string) {
    const rows = this.db.prepare(`
      SELECT DISTINCT json_extract(t.payload, '$.posterPath') AS path FROM media_titles t
      JOIN tracked_seasons s ON s.media_title_id = t.id
      WHERE s.account_id = ? AND s.id NOT LIKE 'staging-janitor%' AND json_extract(t.payload, '$.posterPath') <> ''
      ORDER BY path LIMIT ?`).all(accountId, CUE_POSTER_PREVIEW_LIMIT) as { path: string }[];
    return rows.map(row => row.path);
  }

  async listAgentMemoryWorks(accountId: string) {
    return this.db.prepare(`
      SELECT m.title_key AS key, json_extract(t.payload, '$.title') AS title, count(*) AS count
      FROM agent_memories m LEFT JOIN media_titles t ON t.id = m.title_key
      WHERE m.account_id = ? AND m.scope = 'title'
      GROUP BY m.title_key ORDER BY max(m.updated_at) DESC, m.title_key`).all(accountId) as
      { key: string; title: string | null; count: number }[];
  }

  async getMediaTitleName(titleKey: string): Promise<string | null> {
    const row = this.db.prepare("SELECT payload FROM media_titles WHERE id = ?").get(titleKey) as { payload: string } | undefined;
    if (!row) return null;
    const title = (JSON.parse(row.payload) as { title?: unknown }).title;
    return typeof title === "string" ? title : null;
  }

  async summarizeAgentMemories(input: { accountId: string; since: string }): Promise<AgentMemorySummary> {
    const counts = this.db
      .prepare(
        "SELECT " +
          "COALESCE(SUM(CASE WHEN scope = 'title' THEN 1 ELSE 0 END), 0) AS title_entries, " +
          "COUNT(DISTINCT CASE WHEN scope = 'title' THEN title_key END) AS title_works, " +
          "COALESCE(SUM(CASE WHEN scope = 'global' THEN 1 ELSE 0 END), 0) AS global_entries, " +
          "COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS created_since " +
          "FROM agent_memories WHERE account_id = ?",
      )
      .get(input.since, input.accountId) as { title_entries: number; title_works: number; global_entries: number; created_since: number };
    const latest = this.db
      .prepare("SELECT scope, title_key, updated_at FROM agent_memories WHERE account_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(input.accountId) as { scope: AgentMemoryScope; title_key: string; updated_at: string } | undefined;
    return {
      titleEntries: Number(counts.title_entries),
      titleWorks: Number(counts.title_works),
      globalEntries: Number(counts.global_entries),
      createdSince: Number(counts.created_since),
      latest: latest ? { scope: latest.scope, titleKey: latest.title_key || null, updatedAt: latest.updated_at } : null,
    };
  }

  async touchAgentMemories(input: Parameters<AgentMemoryStore["touchAgentMemories"]>[0]): Promise<void> {
    const stmt = this.db.prepare("UPDATE agent_memories SET last_used_at = ? WHERE account_id = ? AND id = ?");
    for (const id of input.ids) stmt.run(input.now, input.accountId, id);
  }

  // ---- user requests (see user-requests.ts)
  async createUserMessage(input: Parameters<UserRequestStore["createUserMessage"]>[0]): Promise<UserMessage> {
    const id = input.id?.trim() || `msg_${globalThis.crypto.randomUUID()}`;
    // INSERT … VALUES (…, EXISTS (…), …): the "is another message of this work
    // processing?" read happens inside the INSERT; SQLite has a single writer, so no
    // claim can land between that read and the write.
    this.db
      .prepare(
        "INSERT INTO user_messages (id, account_id, drive, title_key, body, episode_tags, status, urgent, run_id, reply, created_at, updated_at, processed_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'pending', EXISTS (SELECT 1 FROM user_messages WHERE account_id = ? AND drive = ? AND title_key = ? AND status = 'processing'), NULL, NULL, ?, ?, NULL) " +
          "ON CONFLICT (id) DO NOTHING",
      )
      .run(
        id, input.accountId, input.drive, input.titleKey, input.body, JSON.stringify(input.episodeTags),
        input.accountId, input.drive, input.titleKey, input.now, input.now,
      );
    const message = await this.getUserMessage({ accountId: input.accountId, id });
    if (!message || message.drive !== input.drive || message.titleKey !== input.titleKey) {
      throw new Error("User message ID is unavailable");
    }
    return message;
  }

  async getUserMessage(input: Parameters<UserRequestStore["getUserMessage"]>[0]): Promise<UserMessage | null> {
    const row = this.db.prepare("SELECT * FROM user_messages WHERE id = ? AND account_id = ?")
      .get(input.id, input.accountId) as UserMessageRow | undefined;
    return row ? userMessageFromRow(row) : null;
  }

  async listUserMessages(scope: UserMessageScope): Promise<UserMessage[]> {
    const rows = this.db
      .prepare(
        "SELECT * FROM user_messages WHERE account_id = ? AND drive = ? AND title_key = ? AND status <> 'withdrawn' ORDER BY created_at DESC, id DESC",
      )
      .all(scope.accountId, scope.drive, scope.titleKey) as UserMessageRow[];
    return rows.map(userMessageFromRow);
  }

  async editUserMessage(input: Parameters<UserRequestStore["editUserMessage"]>[0]): Promise<UserMessage | null> {
    const row = this.db
      .prepare(
        "UPDATE user_messages SET body = ?, episode_tags = ?, updated_at = ? WHERE id = ? AND account_id = ? AND status = 'pending' RETURNING *",
      )
      .get(input.body, JSON.stringify(input.episodeTags), input.now, input.id, input.accountId) as UserMessageRow | undefined;
    return row ? userMessageFromRow(row) : null;
  }

  async withdrawUserMessage(input: Parameters<UserRequestStore["withdrawUserMessage"]>[0]): Promise<boolean> {
    const result = this.db
      .prepare("UPDATE user_messages SET status = 'withdrawn', updated_at = ? WHERE id = ? AND account_id = ? AND status = 'pending'")
      .run(input.now, input.id, input.accountId);
    return result.changes > 0;
  }

  async markUserMessagesUrgent(input: Parameters<UserRequestStore["markUserMessagesUrgent"]>[0]): Promise<number> {
    return this.db
      .prepare("UPDATE user_messages SET urgent = 1, updated_at = ? WHERE account_id = ? AND drive = ? AND title_key = ? AND status = 'pending'")
      .run(input.now, input.accountId, input.drive, input.titleKey).changes;
  }

  async clearUserMessagesUrgent(input: Parameters<UserRequestStore["clearUserMessagesUrgent"]>[0]): Promise<number> {
    return this.clearUserMessagesUrgentSync(input, input.now);
  }

  /** Sync form, for use inside a db.transaction (cancel, crash recovery). */
  private clearUserMessagesUrgentSync(work: UserMessageScope, now: string): number {
    return this.db
      .prepare(
        "UPDATE user_messages SET urgent = 0, updated_at = ? WHERE account_id = ? AND drive = ? AND title_key = ? AND status = 'pending' AND urgent = 1",
      )
      .run(now, work.accountId, work.drive, work.titleKey).changes;
  }

  /** The work (account, drive, title) of a stored run: its own row plus its season's. */
  private workOfRunSync(runId: string): UserMessageScope | null {
    const row = this.db
      .prepare(
        "SELECT r.account_id AS account_id, r.connected_storage_id AS connected_storage_id, s.media_title_id AS media_title_id " +
          "FROM workflow_runs r JOIN tracked_seasons s ON s.id = r.tracked_season_id AND s.connected_storage_id = r.connected_storage_id " +
          "WHERE r.id = ?",
      )
      .get(runId) as { account_id: string | null; connected_storage_id: string | null; media_title_id: string } | undefined;
    if (!row) return null;
    const storage = row.connected_storage_id === UNSCOPED_STORAGE ? null : row.connected_storage_id;
    return { accountId: row.account_id ?? DEFAULT_ACCOUNT_ID, drive: userMessageDrive(storage), titleKey: row.media_title_id };
  }

  async claimUserMessages(input: Parameters<UserRequestStore["claimUserMessages"]>[0]): Promise<UserMessage[]> {
    // One UPDATE … RETURNING. Idempotent per run: the rows this run already holds
    // come back too, so a run requeued after a crash re-claims its own messages.
    const rows = this.db
      .prepare(
        "UPDATE user_messages SET status = 'processing', run_id = ?, updated_at = ? WHERE account_id = ? AND drive = ? AND title_key = ? AND (status = 'pending' OR (status = 'processing' AND run_id = ?)) RETURNING *",
      )
      .all(input.runId, input.now, input.accountId, input.drive, input.titleKey, input.runId) as UserMessageRow[];
    return rows.map(userMessageFromRow).sort(compareUserMessagesCreated);
  }

  async finishUserMessages(input: Parameters<UserRequestStore["finishUserMessages"]>[0]): Promise<void> {
    this.db
      .prepare("UPDATE user_messages SET status = 'done', reply = ?, processed_at = ?, updated_at = ? WHERE run_id = ? AND status = 'processing'")
      .run(JSON.stringify(input.reply), input.now, input.now, input.runId);
  }

  async releaseUserMessages(input: Parameters<UserRequestStore["releaseUserMessages"]>[0]): Promise<void> {
    this.releaseUserMessagesSync(input.runId, input.now, input.urgent ?? true);
  }

  /** Sync form, for use inside a db.transaction. */
  private releaseUserMessagesSync(runId: string, now: string, urgent: boolean): void {
    this.db
      .prepare("UPDATE user_messages SET status = 'pending', urgent = ?, run_id = NULL, updated_at = ? WHERE run_id = ? AND status = 'processing'")
      .run(urgent ? 1 : 0, now, runId);
  }

  async releaseOrphanedUserMessages(input: { now: string; finishedBefore: string }): Promise<number> {
    // A processing message whose run is gone, or finished before the cutoff: back to
    // pending for the patrol (not urgent), like every other way a run ends unfinished.
    return this.db
      .prepare(
        "UPDATE user_messages SET status = 'pending', urgent = 0, run_id = NULL, updated_at = ? WHERE status = 'processing' AND NOT EXISTS (" +
          "SELECT 1 FROM workflow_runs r WHERE r.id = user_messages.run_id AND (json_extract(r.payload, '$.status') IN ('queued', 'running') " +
          "OR json_extract(r.payload, '$.finishedAt') >= ?))",
      )
      .run(input.now, input.finishedBefore).changes;
  }

  async listWorksWithProcessingMessages(): Promise<UserMessageScope[]> {
    const rows = this.db
      .prepare("SELECT DISTINCT account_id, drive, title_key FROM user_messages WHERE status = 'processing' ORDER BY account_id, drive, title_key")
      .all() as Array<{ account_id: string; drive: string; title_key: string }>;
    return rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async listWorksWithPendingMessages(input: { urgentOnly: boolean }): Promise<UserMessageScope[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT account_id, drive, title_key FROM user_messages WHERE status = 'pending'${input.urgentOnly ? " AND urgent = 1" : ""} ORDER BY account_id, drive, title_key`,
      )
      .all() as Array<{ account_id: string; drive: string; title_key: string }>;
    return rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async listPendingReplacements(scope: UserMessageScope): Promise<PendingReplacement[]> {
    const rows = this.db
      .prepare("SELECT * FROM pending_replacements WHERE account_id = ? AND drive = ? AND title_key = ? ORDER BY episode")
      .all(scope.accountId, scope.drive, scope.titleKey) as PendingReplacementRow[];
    return rows.map(pendingReplacementFromRow);
  }

  async listWorksWithPendingReplacements(): Promise<UserMessageScope[]> {
    const rows = this.db
      .prepare("SELECT DISTINCT account_id, drive, title_key FROM pending_replacements ORDER BY account_id, drive, title_key")
      .all() as Array<{ account_id: string; drive: string; title_key: string }>;
    return rows.map((r) => ({ accountId: r.account_id, drive: r.drive, titleKey: r.title_key }));
  }

  async addPendingReplacements(input: Parameters<UserRequestStore["addPendingReplacements"]>[0]): Promise<void> {
    const insert = this.db.prepare(
      "INSERT INTO pending_replacements (account_id, drive, title_key, episode, message_id, requested_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    );
    this.db.transaction(() => {
      for (const episode of input.episodes) insert.run(input.accountId, input.drive, input.titleKey, episode, input.messageId, input.now);
    })();
  }

  async removePendingReplacements(input: Parameters<UserRequestStore["removePendingReplacements"]>[0]): Promise<number> {
    const del = this.db.prepare("DELETE FROM pending_replacements WHERE account_id = ? AND drive = ? AND title_key = ? AND episode = ?");
    return this.db.transaction(() => input.episodes.reduce((n, e) => n + del.run(input.accountId, input.drive, input.titleKey, e).changes, 0))();
  }

  async addRejectedResources(input: Parameters<UserRequestStore["addRejectedResources"]>[0]): Promise<void> {
    const insert = this.db.prepare(
      "INSERT INTO rejected_resources (id, account_id, title_key, episode, link_key, label, size_bytes, reason, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const i of input.items) {
        insert.run(`rej_${globalThis.crypto.randomUUID()}`, input.accountId, input.titleKey, i.episode, i.linkKey, i.label, i.sizeBytes, i.reason, i.messageId, input.now);
      }
    })();
  }

  async listRejectedResources(input: { accountId: string; titleKey: string }): Promise<RejectedResource[]> {
    const rows = this.db
      .prepare("SELECT * FROM rejected_resources WHERE account_id = ? AND title_key = ? ORDER BY created_at, id")
      .all(input.accountId, input.titleKey) as RejectedResourceRow[];
    return rows.map(rejectedResourceFromRow);
  }

  async upsertEpisodeSource(input: EpisodeSource): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO episode_sources (account_id, drive, title_key, episode, link_key, label, size_bytes, run_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id, drive, title_key, episode) DO UPDATE SET link_key = excluded.link_key, label = excluded.label, size_bytes = excluded.size_bytes, run_id = excluded.run_id, recorded_at = excluded.recorded_at",
      )
      .run(input.accountId, input.drive, input.titleKey, input.episode, input.linkKey, input.label, input.sizeBytes, input.runId, input.recordedAt);
  }

  async listEpisodeSources(scope: UserMessageScope): Promise<EpisodeSource[]> {
    const rows = this.db
      .prepare("SELECT * FROM episode_sources WHERE account_id = ? AND drive = ? AND title_key = ? ORDER BY episode")
      .all(scope.accountId, scope.drive, scope.titleKey) as EpisodeSourceRow[];
    return rows.map(episodeSourceFromRow);
  }

  async listLandingSources(input: Parameters<UserRequestStore["listLandingSources"]>[0]): Promise<LandingSource[]> {
    if (input.fileIds.length === 0) return [];
    // An unbound work ("") is stored under the sentinel.
    const storage = input.drive === "" ? UNSCOPED_STORAGE : input.drive;
    // The json_type guards matter: json_each over a scalar yields it as one element.
    const rows = this.db
      .prepare(
        "SELECT f.value AS file_id, " +
          "CASE WHEN json_type(c.value, '$.providerPayload.url') = 'text' AND json_extract(c.value, '$.providerPayload.url') <> '' " +
          "THEN json_extract(c.value, '$.providerPayload.url') END AS url, " +
          "json_extract(c.value, '$.title') AS title " +
          "FROM transfer_attempts t " +
          "JOIN workflow_runs r ON r.id = t.workflow_run_id " +
          "JOIN json_each(t.payload, '$.materializedFileIds') f " +
          "JOIN resource_snapshots s ON s.workflow_run_id = t.workflow_run_id " +
          "JOIN json_each(s.payload, '$.candidates') c " +
          "WHERE r.account_id = ? AND r.connected_storage_id = ? " +
          "AND json_type(t.payload, '$.materializedFileIds') = 'array' AND json_type(s.payload, '$.candidates') = 'array' " +
          "AND f.value IN (SELECT value FROM json_each(?)) " +
          "AND json_extract(c.value, '$.id') = t.candidate_id " +
          "ORDER BY json_extract(r.payload, '$.startedAt'), r.id, t.ordinal, f.key, s.ordinal",
      )
      .all(input.accountId, storage, JSON.stringify(input.fileIds)) as Array<{ file_id: string; url: string | null; title: string | null }>;
    return rows.map((r) => ({ fileId: String(r.file_id), url: r.url === null ? null : String(r.url), title: String(r.title ?? "") }));
  }

  async listLinkHistory(input: Parameters<UserRequestStore["listLinkHistory"]>[0]): Promise<LinkHistoryRow[]> {
    // An unbound work ("") is stored under the sentinel.
    const storage = input.drive === "" ? UNSCOPED_STORAGE : input.drive;
    // One row per attempt. The url is the candidate's in the earliest snapshot of
    // that run (json_each over a non-array is replaced with [] so a bad payload
    // reads as no url, not an error). fate is parsed in JS, same as the other engines.
    const exclude = input.excludeRunId !== undefined;
    const rows = this.db
      .prepare(
        "SELECT (" +
          "SELECT CASE WHEN json_type(c.value, '$.providerPayload.url') = 'text' AND json_extract(c.value, '$.providerPayload.url') <> '' " +
          "THEN json_extract(c.value, '$.providerPayload.url') END " +
          "FROM resource_snapshots s " +
          "JOIN json_each(CASE WHEN json_type(s.payload, '$.candidates') = 'array' THEN json_extract(s.payload, '$.candidates') ELSE '[]' END) c " +
          "WHERE s.workflow_run_id = t.workflow_run_id AND json_extract(c.value, '$.id') = t.candidate_id " +
          "ORDER BY s.ordinal, CAST(c.key AS INTEGER) LIMIT 1" +
          ") AS url, " +
          "json_extract(r.payload, '$.startedAt') AS started_at, " +
          "CASE WHEN json_type(t.payload, '$.materializedFileIds') = 'array' THEN json_array_length(t.payload, '$.materializedFileIds') ELSE 0 END AS materialized_count, " +
          "json_extract(t.payload, '$.fate') AS fate " +
          "FROM transfer_attempts t " +
          "JOIN workflow_runs r ON r.id = t.workflow_run_id " +
          "JOIN tracked_seasons ts ON ts.id = r.tracked_season_id AND ts.connected_storage_id = r.connected_storage_id " +
          "WHERE r.account_id = ? AND r.connected_storage_id = ? AND ts.media_title_id = ? " +
          "AND json_extract(r.payload, '$.startedAt') >= ?" +
          (exclude ? " AND r.id <> ?" : "") +
          " ORDER BY json_extract(r.payload, '$.startedAt'), r.id, t.ordinal",
      )
      .all(
        ...(exclude
          ? [input.accountId, storage, input.titleKey, input.since, input.excludeRunId]
          : [input.accountId, storage, input.titleKey, input.since]),
      ) as Array<{ url: string | null; started_at: string | null; materialized_count: number | null; fate: unknown }>;
    const out: LinkHistoryRow[] = [];
    for (const row of rows) {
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

  async listDeadLinkKeys(options?: { now?: string; permanentOnly?: boolean }): Promise<string[]> {
    // Permanent deaths (expires_at NULL) always filter; soft ones only until their
    // own expiry (so an unresolvable magnet's longer TTL is honored per-record).
    const now = options?.now ?? new Date().toISOString();
    const rows = this.db
      .prepare("SELECT key FROM dead_links WHERE expires_at IS NULL OR expires_at > ?")
      .all(options?.permanentOnly ? null : now) as { key: string }[];
    return rows.map((row) => String(row.key));
  }
}

interface SqliteEpisodeCopyRow {
  tracked_season_id: string;
  episode_code: string;
  storage_id: string;
  file_ids: string;
  size_bytes: number | null;
  quality: string | null;
  run_id: string;
  recorded_at: string;
  file_status: string | null;
  verified_at: string | null;
  subtitle_files?: string | null;
  binding_source?: string | null;
}

function mapSqliteEpisodeCopyRow(row: SqliteEpisodeCopyRow): EpisodeCopy {
  let fileIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.file_ids);
    if (Array.isArray(parsed)) fileIds = parsed.map(String);
  } catch {
    fileIds = [];
  }
  const out: EpisodeCopy = {
    trackedSeasonId: String(row.tracked_season_id),
    episodeCode: String(row.episode_code),
    storageId: String(row.storage_id),
    fileIds,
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
  try {
    const parsed: unknown = JSON.parse(row.subtitle_files ?? "[]");
    const subtitleFiles = Array.isArray(parsed)
      ? parsed.filter(
          (f): f is { fileId: string; name: string; sizeBytes: number } =>
            Boolean(f) && typeof f.fileId === "string" && typeof f.name === "string" && typeof f.sizeBytes === "number",
        )
      : [];
    if (subtitleFiles.length > 0) {
      out.subtitleFiles = subtitleFiles;
    }
  } catch {
    // ignore malformed json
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

interface SqlitePlaybackProgressRow {
  account_id: string;
  tmdb_id: number;
  media_type: string;
  season_number: number;
  episode_number: number;
  position_ticks: number;
  duration_ticks: number;
  played: number;
  play_count: number;
  last_played_at: string;
  reset_at: string | null;
}

function mapSqlitePlaybackProgressRow(row: SqlitePlaybackProgressRow): PlaybackProgress {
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

interface SqliteLocalSubtitleRow {
  id: string;
  account_id: string;
  tmdb_id: number;
  media_type: string;
  season_number: number;
  episode_code: string;
  file_name: string;
  storage_key: string;
  ext: string;
  codec: string;
  language: string;
  title: string;
  is_forced: number;
  is_hearing_impaired: number;
  size_bytes: number;
  sha256: string;
  source: string;
  source_ref: string | null;
  created_at: string;
}

function mapSqliteLocalSubtitleRow(row: SqliteLocalSubtitleRow): LocalSubtitle {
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

interface SqliteTmdbEnrichmentRow {
  tmdb_kind: string;
  tmdb_id: number;
  season_number: number;
  payload: string;
  fetched_at: string;
}

function mapSqliteTmdbEnrichmentRow(row: SqliteTmdbEnrichmentRow): TmdbEnrichmentRecord | null {
  return decodeTmdbEnrichmentRow({
    tmdbKind: row.tmdb_kind,
    tmdbId: row.tmdb_id,
    seasonNumber: row.season_number,
    payload: row.payload,
    fetchedAt: row.fetched_at,
  });
}
