import { afterAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createPostgresWorkflowRepositorySync } from "../src/postgres.js";
import { checkSeasonQueries, runRepositoryContract } from "./repository-contract.js";
import type { WorkflowRepository } from "../src/repository.js";

/**
 * The anti-divergence ARBITER: run the SAME shared contract against a REAL
 * Postgres, proving SQLite ≡ Postgres for every behavior the contract asserts
 * (Postgres is production truth). Skips cleanly when no Postgres is reachable so
 * DB-less CI stays green; run locally against the dev Postgres to verify parity.
 */
// This test CREATE/DROPs a throwaway database, so it deliberately does NOT fall back to
// MEDIA_TRACK_POSTGRES_URL (the runtime/prod connection) — pointing that at a shared or
// production DB and running the suite must never let it create/drop databases there. Use
// an explicit test-only admin URL, else the local dev default (which requires CREATEDB).
const ADMIN_URL =
  process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL ??
  "postgresql://mediatrack:mediatrack@localhost:5432/postgres";

// The reachability probe's budget. 1500ms is plenty for a local socket but not for
// a tunnelled DB: measured 1687-2240ms over an SSH-through-Cloudflare hop, so every
// probe timed out and the suite reported "no DB reachable" for a perfectly healthy
// Postgres — which under MEDIA_TRACK_CI_REQUIRE_POSTGRES=1 turns into a red build
// that looks like a logic failure. Overridable so a remote/tunnelled run can raise
// it without touching the file.
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const PROBE_TIMEOUT_MS = (() => {
  const raw = process.env.MEDIA_TRACK_TEST_POSTGRES_PROBE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PROBE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    // Fall back loudly rather than silently: a bare Number("2000ms") is NaN and
    // Number("") is 0, either of which makes the probe fail instantly — which,
    // under MEDIA_TRACK_CI_REQUIRE_POSTGRES=1, surfaces as a red build that looks
    // like a logic failure. That misdiagnosis is the exact thing this knob exists
    // to prevent, so a typo must not be able to recreate it.
    console.warn(
      `[repository-contract-postgres] ignoring invalid ` +
        `MEDIA_TRACK_TEST_POSTGRES_PROBE_TIMEOUT_MS=${JSON.stringify(raw)} ` +
        `(need a positive finite number of ms); using ${DEFAULT_PROBE_TIMEOUT_MS}`,
    );
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
  return parsed;
})();

// Every table the workflow schema owns — TRUNCATE between make()s for a fresh repo.
const TABLES = [
  "media_titles",
  "tracked_seasons",
  "workflow_runs",
  "episode_states",
  "episode_copies",
  "playback_progress",
  "resource_snapshots",
  "agent_decisions",
  "agent_steps",
  "transfer_attempts",
  "notifications",
  "app_settings",
  "dead_links",
  "accounts",
  "sessions",
  "connected_storages",
  "account_settings",
  "agent_memories",
  "user_messages",
  "pending_replacements",
  "rejected_resources",
  "episode_sources",
];

async function postgresReachable(): Promise<boolean> {
  const client = new pg.Client({
    connectionString: ADMIN_URL,
    connectionTimeoutMillis: PROBE_TIMEOUT_MS,
  });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    // Always release the socket (best-effort) so a partial connect can't leak a
    // handle and make Vitest hang on open sockets.
    await client.end().catch(() => {});
  }
}

const reachable = await postgresReachable();

// Provision a dedicated throwaway database. If PG is reachable but the user lacks
// CREATEDB (common on managed/shared instances), CREATE DATABASE throws — capture it
// and skip cleanly instead of hard-failing the whole test file at import time.
interface PgHarness {
  dbName: string;
  repository: ReturnType<typeof createPostgresWorkflowRepositorySync>;
  resetPool: pg.Pool;
}
let harness: PgHarness | null = null;
let setupError: string | null = null;

if (reachable) {
  const dbName = `wf_contract_${Date.now()}`.toLowerCase();
  try {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      // Close the admin socket even if CREATE DATABASE throws (e.g. no CREATEDB),
      // so a skipped suite can't leak a connection and keep the process alive.
      await admin.end().catch(() => {});
    }
    const dbUrl = (() => {
      const u = new URL(ADMIN_URL);
      u.pathname = `/${dbName}`;
      return u.toString();
    })();
    harness = {
      dbName,
      repository: createPostgresWorkflowRepositorySync({ connectionString: dbUrl }),
      resetPool: new pg.Pool({ connectionString: dbUrl }),
    };
  } catch (error) {
    setupError = error instanceof Error ? error.message : String(error);
  }
}

if (!harness) {
  const reason = !reachable
    ? "no DB reachable — set MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL (or run a local dev Postgres)"
    : `could not provision a test database (the admin user needs CREATEDB): ${setupError}`;
  // CI sets MEDIA_TRACK_CI_REQUIRE_POSTGRES=1 so a silent describe.skip cannot
  // greenwash a missing/broken admin URL (vitest exits 0 on pure skips).
  if (process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES === "1") {
    describe("WorkflowRepository contract: Postgres (required)", () => {
      it(`fails closed when Postgres is unavailable: ${reason}`, () => {
        throw new Error(`Postgres contract required in CI but skipped: ${reason}`);
      });
    });
  } else {
    describe.skip(`WorkflowRepository contract: Postgres (${reason})`, () => {
      it("skipped", () => {});
    });
  }
} else {
  const { dbName, repository, resetPool } = harness;

  async function truncateAll(): Promise<void> {
    await resetPool.query(`TRUNCATE TABLE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    // Re-seed acct_default exactly like the schema DDL does (mirrors SQLite, which
    // also seeds it), so all engines start each test from identical state.
    await resetPool.query(
      "INSERT INTO accounts (id, username, password_hash, is_owner, created_at) " +
        "VALUES ('acct_default', 'default', '', true, '1970-01-01T00:00:00.000Z') ON CONFLICT (id) DO NOTHING",
    );
  }

  afterAll(async () => {
    await resetPool.end();
    // The repository pool must close before the DB can be dropped.
    await (repository as unknown as { pool: pg.Pool }).pool.end();
    const dropAdmin = new pg.Client({ connectionString: ADMIN_URL });
    await dropAdmin.connect();
    await dropAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await dropAdmin.end();
  });

  runRepositoryContract("Postgres", {
    make: async (): Promise<WorkflowRepository> => {
      // First call also lazily creates the schema (repository.ensureSchema on first query).
      // A no-op query forces schema init before the truncate.
      await repository.getSetting("__schema_init__");
      await truncateAll();
      return repository;
    },
  });

  it("reads seasons in one statement and reports missing titles", async () => {
    await repository.getSetting("__schema_init__");
    await truncateAll();
    const query = vi.spyOn((repository as unknown as { pool: pg.Pool }).pool, "query");
    try {
      await checkSeasonQueries(repository, () => query.mock.calls.length);
      await resetPool.query("DELETE FROM media_titles");
      await expect(repository.listTrackedSeasonStates()).rejects.toThrow("Missing media title title_1 for tracked season season_1");
      await expect(repository.listAllTrackedSeasonStates()).rejects.toThrow("Missing media title title_1 for tracked season season_1");
    } finally {
      query.mockRestore();
    }
  });

  it("图片查询区分同编号电影和剧集，排除未追踪和仅有清理任务的作品", async () => {
    await repository.getSetting("__schema_init__");
    await truncateAll();
    await resetPool.query(`INSERT INTO media_titles (id, payload) VALUES
      ('movie', '{"tmdbId":42,"type":"movie","posterPath":"/movie.jpg","backdropPath":"/bg.jpg"}'),
      ('series', '{"tmdbId":42,"type":"tv","posterPath":"/series.jpg"}'),
      ('orphan', '{"tmdbId":43,"type":"movie","posterPath":"/orphan.jpg"}'),
      ('hidden', '{"tmdbId":44,"type":"movie","posterPath":"/hidden.jpg"}')`);
    await resetPool.query(`INSERT INTO tracked_seasons (id, media_title_id, connected_storage_id, payload) VALUES
      ('m', 'movie', 'a', '{"id":"m"}'),
      ('m', 'movie', 'b', '{"id":"m"}'),
      ('s', 'series', 'a', '{"id":"s"}'),
      ('staging-janitor:a', 'hidden', 'a', '{"id":"staging-janitor:a"}')`);
    expect(await repository.getTrackedArtwork("movie", 42)).toEqual({ posterPath: "/movie.jpg", backdropPath: "/bg.jpg" });
    expect(await repository.getTrackedArtwork("tv", 42)).toEqual({ posterPath: "/series.jpg", backdropPath: null });
    expect(await repository.getTrackedArtwork("anime", 42)).toBeNull();
    expect(await repository.getTrackedArtwork("movie", 43)).toBeNull();
    expect(await repository.getTrackedArtwork("movie", 44)).toBeNull();
  });

  it("holds the exclusive title lock across a batch mark so a concurrent heartbeat becomes stale", async () => {
    const title = { accountId: "acct_default", tmdbId: 13992, mediaType: "tv" as const };
    const first = { seasonNumber: 1, episodeNumber: 1 };
    const second = { seasonNumber: 1, episodeNumber: 2 };
    const now = "2026-11-22T00:00:00.000Z";
    const heartbeat = { item: { ...title, ...second }, source: "emby", event: "timeupdate",
      session: "live", order: 1, positionSeconds: 120, durationSeconds: 1800, now } as const;
    await repository.commitPlaybackReport({ ...heartbeat, item: { ...title, ...first } });
    await repository.commitPlaybackReport(heartbeat);

    const blocker = await resetPool.connect();
    const waitForBlockedPid = (lockType: string, blockingPid?: number) => vi.waitFor(async () => {
      const { rows } = await blocker.query<{ pid: number }>(`
        SELECT pid FROM pg_locks WHERE NOT granted AND locktype = $1 AND mode = 'ShareLock'
          AND COALESCE($2::int, pg_backend_pid()) = ANY(pg_blocking_pids(pid))`, [lockType, blockingPid]);
      expect(rows, `expected a waiter on ${lockType}`).toHaveLength(1);
      return rows[0]!.pid;
    }, { timeout: 2000, interval: 20 });
    let mark: Promise<void> | undefined;
    let late: ReturnType<typeof repository.commitPlaybackReport> | undefined;
    try {
      // Stop the mark at episode 1. Episode 2 has no row lock to serialize its heartbeat.
      await blocker.query("BEGIN");
      const locked = await blocker.query(`SELECT 1 FROM playback_progress WHERE account_id = $1 AND tmdb_id = $2
        AND media_type = 'tv' AND season_number = 1 AND episode_number = 1 FOR UPDATE`, [title.accountId, title.tmdbId]);
      expect(locked.rowCount).toBe(1);
      mark = repository.markPlaybackEpisodes({ ...title, targets: [first, second], played: true, now, source: "emby" });
      const markPid = await waitForBlockedPid("transactionid");
      late = repository.commitPlaybackReport({ ...heartbeat, order: 2, positionSeconds: 240 });
      await waitForBlockedPid("advisory", markPid);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await Promise.all([mark, late]);
    }
    expect(await late).toMatchObject({ ignored: "stale", row: { played: true, positionTicks: 0 } });
    expect(await repository.getPlaybackProgress(heartbeat.item)).toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
  });

  it("rolls back the whole episode mark if the writer upsert fails after retiring sessions", async () => {
    const title = { accountId: "acct_default", tmdbId: 13991, mediaType: "anime" as const };
    const first = { seasonNumber: 1, episodeNumber: 1 };
    const now = "2026-11-22T00:00:00.000Z";
    const heartbeat = { item: { ...title, ...first }, source: "emby", event: "timeupdate",
      session: "live", order: 1, positionSeconds: 120, durationSeconds: 1800, now } as const;
    await repository.commitPlaybackReport(heartbeat);
    const before = await repository.listPlaybackProgress(title.accountId);
    await resetPool.query(`ALTER TABLE playback_writers ADD CONSTRAINT fail_second
      CHECK (tmdb_id <> 13991 OR episode_number <> 2) NOT VALID`);
    try {
      await expect(repository.markPlaybackEpisodes({
        ...title, targets: [first, { seasonNumber: 1, episodeNumber: 2 }], played: true, now, source: "emby",
      })).rejects.toMatchObject({ constraint: "fail_second" });
      expect(await repository.listPlaybackProgress(title.accountId)).toEqual(before);
      expect(await repository.commitPlaybackReport({ ...heartbeat, order: 2, positionSeconds: 240 }))
        .toMatchObject({ row: { positionTicks: 2_400_000_000 } });
    } finally {
      await resetPool.query("ALTER TABLE playback_writers DROP CONSTRAINT fail_second");
    }
  });
}
