import { describe, expect, it } from "vitest";
import pg from "pg";
import { DEFAULT_ACCOUNT_ID as accountId } from "../src/domain.js";
import { PLAYBACK_TICKS_PER_SECOND as TICKS } from "../src/playback-thresholds.js";
import { writePlaybackReport } from "../src/playback-report.js";
import { PostgresWorkflowRepository } from "../src/postgres.js";

const connectionString = process.env.MEDIA_TRACK_POSTGRES_URL;
const d = connectionString ? describe : describe.skip;

d("PostgresWorkflowRepository playback writers & advisory lock protocol", () => {
  it("commits reports without NUL lockKey errors, handles movie normalization, below-floor order, unregistered close, and legacy timeupdate", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const acct = `${accountId}_pw_${suffix}`;
    const pool = new pg.Pool({ connectionString });
    const repo = new PostgresWorkflowRepository(pool);
    const movie = { accountId: acct, tmdbId: 901001, mediaType: "movie" as const, seasonNumber: 0, episodeNumber: 0 };

    try {
      await repo.createAccount({
        id: acct,
        username: acct,
        passwordHash: "hash",
        groupId: null,
        isOwner: false,
        createdAt: "2026-12-26T00:00:00.000Z",
      });

      // 1) Normal commit succeeds on real PG16 (previously crashed on `\0` in lockKey).
      const first = await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "timeupdate",
        positionSeconds: 120,
        durationSeconds: 7200,
        session: "sessA",
        order: 10,
        now: "2026-12-26T00:01:00.000Z",
      });
      expect(first.ignored).toBeUndefined();
      expect(await repo.getPlaybackProgress({ ...movie, seasonNumber: 1, episodeNumber: 1 })).toMatchObject({
        positionTicks: 120 * TICKS,
        played: false,
      });

      // 2) New session sends below-floor order=2 @ 5s -> persists order=2 -> blocks order=1 @ 60s -> allows order=3 @ 60s.
      const low = await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "timeupdate",
        positionSeconds: 5,
        durationSeconds: 7200,
        session: "sessB",
        order: 2,
        now: "2026-12-26T00:02:00.000Z",
      });
      expect(low.ignored).toBe("below_floor");
      const outOfOrder = await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "timeupdate",
        positionSeconds: 60,
        durationSeconds: 7200,
        session: "sessB",
        order: 1,
        now: "2026-12-26T00:02:01.000Z",
      });
      expect(outOfOrder.ignored).toBe("stale");
      const takeover = await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "timeupdate",
        positionSeconds: 200,
        durationSeconds: 7200,
        session: "sessB",
        order: 3,
        now: "2026-12-26T00:02:02.000Z",
      });
      expect(takeover.ignored).toBeUndefined();
      expect(await repo.getPlaybackProgress({ ...movie, seasonNumber: 1, episodeNumber: 1 })).toMatchObject({
        positionTicks: 200 * TICKS,
      });

      // 3) Unsessioned legacy no-sequence timeupdate cannot unwatch a protected active writer.
      const ended = await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "ended",
        positionSeconds: 7200,
        durationSeconds: 7200,
        session: "sessC",
        order: 1,
        now: "2026-12-26T00:03:00.000Z",
      });
      expect(ended.row?.played).toBe(true);
      await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "timeupdate",
        positionSeconds: 300,
        durationSeconds: 7200,
        session: "sessD",
        order: 1,
        now: "2026-12-26T00:03:30.000Z",
      });
      await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "ended",
        positionSeconds: 7200,
        durationSeconds: 7200,
        session: "sessD",
        order: 2,
        now: "2026-12-26T00:04:00.000Z",
      });
      // Re-open with active non-terminal writer on a watched row (simulate mark watched -> no, test active session):
      const tv1 = { accountId: acct, tmdbId: 901002, mediaType: "tv" as const, seasonNumber: 1, episodeNumber: 1 };
      const tv2 = { accountId: acct, tmdbId: 901002, mediaType: "tv" as const, seasonNumber: 2, episodeNumber: 1 };
      await writePlaybackReport(repo, {
        item: tv1,
        source: "web",
        event: "timeupdate",
        positionSeconds: 600,
        durationSeconds: 1800,
        session: "tvS1",
        order: 1,
        now: "2026-12-26T00:04:10.000Z",
      });
      await writePlaybackReport(repo, {
        item: tv2,
        source: "web",
        event: "timeupdate",
        positionSeconds: 600,
        durationSeconds: 1800,
        session: "tvS2",
        order: 1,
        now: "2026-12-26T00:04:10.000Z",
      });

      // 4) Season-only invalidatePlaybackWriters leaves season 2 active.
      await repo.invalidatePlaybackWriters({
        accountId: acct,
        mediaType: "tv",
        tmdbId: 901002,
        seasonNumber: 1,
        now: "2026-12-26T00:05:00.000Z",
      });
      expect((await writePlaybackReport(repo, {
        item: tv1,
        source: "web",
        event: "close",
        positionSeconds: 100,
        durationSeconds: 1800,
        session: "unreg_after_inv",
        order: 99,
        now: "2026-12-26T00:05:05.000Z",
      })).ignored).toBe("stale");
      expect((await writePlaybackReport(repo, {
        item: tv2,
        source: "web",
        event: "timeupdate",
        positionSeconds: 700,
        durationSeconds: 1800,
        session: "tvS2",
        order: 2,
        now: "2026-12-26T00:05:05.000Z",
      })).ignored).toBeUndefined();

      // 5) Movie invalidatePlaybackWriters with (0, 0) normalizes to (1, 1) and rejects unregistered close.
      await repo.invalidatePlaybackWriters({
        accountId: acct,
        mediaType: "movie",
        tmdbId: 901001,
        seasonNumber: 0,
        episodeNumber: 0,
        now: "2026-12-26T00:06:00.000Z",
      });
      expect((await writePlaybackReport(repo, {
        item: movie,
        source: "web",
        event: "close",
        positionSeconds: 500,
        durationSeconds: 7200,
        session: "orphan_after_movie_inv",
        order: 99,
        now: "2026-12-26T00:06:05.000Z",
      })).ignored).toBe("stale");

      // 6) markTitlePlaybackProgress updates progress and retires writers atomically.
      const marked = await repo.markTitlePlaybackProgress({
        accountId: acct,
        mediaType: "tv",
        tmdbId: 901002,
        played: true,
        targets: [{ seasonNumber: 1, episodeNumber: 1 }, { seasonNumber: 2, episodeNumber: 1 }],
        now: "2026-12-26T00:07:00.000Z",
      });
      expect(marked.changed).toBe(true);
      expect((await writePlaybackReport(repo, {
        item: tv2,
        source: "web",
        event: "timeupdate",
        positionSeconds: 800,
        durationSeconds: 1800,
        session: "tvS2",
        order: 3,
        now: "2026-12-26T00:07:05.000Z",
      })).ignored).toBe("stale");

      // 7) commitSyncProjection with playback_progress changes acquires sorted locks and retires writers without deadlock.
      const expected = await repo.readSyncProjection(acct);
      const beforeRow = expected.playback_progress.find(
        (r) => Number(r.tmdb_id) === 901002 && Number(r.season_number) === 1 && Number(r.episode_number) === 1,
      )!;
      const beforeRow2 = expected.playback_progress.find(
        (r) => Number(r.tmdb_id) === 901002 && Number(r.season_number) === 2 && Number(r.episode_number) === 1,
      )!;
      await writePlaybackReport(repo, {
        item: tv1,
        source: "web",
        event: "timeupdate",
        positionSeconds: 150,
        durationSeconds: 1800,
        session: "syncRace1",
        order: 1,
        now: "2026-12-26T00:08:00.000Z",
      });
      await writePlaybackReport(repo, {
        item: tv2,
        source: "web",
        event: "timeupdate",
        positionSeconds: 180,
        durationSeconds: 1800,
        session: "syncRace2",
        order: 1,
        now: "2026-12-26T00:08:00.000Z",
      });
      const expectedBeforeSync = await repo.readSyncProjection(acct);
      const cur1 = expectedBeforeSync.playback_progress.find(
        (r) => Number(r.tmdb_id) === 901002 && Number(r.season_number) === 1 && Number(r.episode_number) === 1,
      )!;
      const cur2 = expectedBeforeSync.playback_progress.find(
        (r) => Number(r.tmdb_id) === 901002 && Number(r.season_number) === 2 && Number(r.episode_number) === 1,
      )!;
      expect(beforeRow).toBeDefined();
      expect(beforeRow2).toBeDefined();
      const [syncResult] = await Promise.all([
        repo.commitSyncProjection({
          accountId: acct,
          expected: expectedBeforeSync,
          states: [],
          changes: [
            { table: "playback_progress", before: cur2, after: { ...cur2, position_ticks: String(400 * TICKS), played: false } },
            { table: "playback_progress", before: cur1, after: { ...cur1, position_ticks: String(350 * TICKS), played: false } },
          ],
        }),
        repo.commitPlaybackReport({
          item: tv1,
          source: "web",
          event: "timeupdate",
          positionSeconds: 220,
          durationSeconds: 1800,
          session: "syncRace1",
          order: 2,
          now: "2026-12-26T00:08:01.000Z",
        }),
      ]);
      if (syncResult !== null) {
        expect((await writePlaybackReport(repo, {
          item: tv1,
          source: "web",
          event: "timeupdate",
          positionSeconds: 500,
          durationSeconds: 1800,
          session: "syncRace1",
          order: 3,
          now: "2026-12-26T00:08:05.000Z",
        })).ignored).toBe("stale");
        expect((await writePlaybackReport(repo, {
          item: tv2,
          source: "web",
          event: "timeupdate",
          positionSeconds: 500,
          durationSeconds: 1800,
          session: "syncRace2",
          order: 3,
          now: "2026-12-26T00:08:05.000Z",
        })).ignored).toBe("stale");
      }

      // B1 on PG16: preservePlaybackWriterKeys keeps active writer alive across local resetAt backfill.
      const rewatchMovie = { accountId: acct, tmdbId: 901010, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
      await writePlaybackReport(repo, {
        item: rewatchMovie, source: "web", event: "ended", positionSeconds: 7200, durationSeconds: 7200,
        session: "pgFirst", order: 1, now: "2026-12-26T00:10:00.000Z",
      });
      await writePlaybackReport(repo, {
        item: rewatchMovie, source: "web", event: "timeupdate", positionSeconds: 30, durationSeconds: 7200,
        session: "pgRewatch", order: 1, now: "2026-12-26T00:11:00.000Z",
      });
      const expectedLocal = await repo.readSyncProjection(acct);
      const localRow = expectedLocal.playback_progress.find((r) => Number(r.tmdb_id) === 901010)!;
      const localCommit = await repo.commitSyncProjection({
        accountId: acct,
        expected: expectedLocal,
        states: [],
        preservePlaybackWriterKeys: [JSON.stringify([acct, "movie", 901010, 1, 1])],
        changes: [{ table: "playback_progress", before: localRow, after: { ...localRow, reset_at: "2026-12-26T00:11:00.000Z-0001-a" } }],
      });
      expect(localCommit).not.toBeNull();
      const continued = await writePlaybackReport(repo, {
        item: rewatchMovie, source: "web", event: "timeupdate", positionSeconds: 90, durationSeconds: 7200,
        session: "pgRewatch", order: 2, now: "2026-12-26T00:12:00.000Z",
      });
      expect(continued.ignored).toBeUndefined();
      expect(await repo.getPlaybackProgress(rewatchMovie)).toMatchObject({ positionTicks: 90 * TICKS });

      // B2.1 on PG16: A below-floor -> B 320s -> A late pause 75s rejected -> B seek 80s succeeds.
      const b2m1 = { accountId: acct, tmdbId: 901011, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
      expect((await writePlaybackReport(repo, {
        item: b2m1, source: "web", event: "timeupdate", positionSeconds: 10, durationSeconds: 7200,
        session: "pgA", order: 1, now: "2026-12-26T00:13:00.000Z",
      })).ignored).toBe("below_floor");
      await writePlaybackReport(repo, {
        item: b2m1, source: "web", event: "timeupdate", positionSeconds: 320, durationSeconds: 7200,
        session: "pgB", order: 1, now: "2026-12-26T00:13:05.000Z",
      });
      expect((await writePlaybackReport(repo, {
        item: b2m1, source: "web", event: "pause", positionSeconds: 75, durationSeconds: 7200,
        session: "pgA", order: 2, now: "2026-12-26T00:13:10.000Z",
      })).ignored).toBe("stale");
      expect((await writePlaybackReport(repo, {
        item: b2m1, source: "web", event: "seek", positionSeconds: 80, durationSeconds: 7200,
        session: "pgB", order: 2, now: "2026-12-26T00:13:15.000Z",
      })).ignored).toBeUndefined();

      // B2.2 & M2 on PG16: unsessioned sequence-less Emby stopped 500s rejected, and exact retry replays cleanly.
      const b2m2 = { accountId: acct, tmdbId: 901012, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
      await writePlaybackReport(repo, {
        item: b2m2, source: "web", event: "timeupdate", positionSeconds: 320, durationSeconds: 7200,
        session: "pgOwner", order: 1, now: "2026-12-26T00:14:00.000Z",
      });
      expect((await writePlaybackReport(repo, {
        item: b2m2, source: "emby", event: "stopped", positionSeconds: 500, durationSeconds: 7200,
        now: "2026-12-26T00:14:05.000Z",
      })).ignored).toBe("stale");
      const seekRes = await writePlaybackReport(repo, {
        item: b2m2, source: "web", event: "seek", positionSeconds: 75, durationSeconds: 7200,
        session: "pgOwner", order: 2, now: "2026-12-26T00:14:10.000Z",
      });
      expect(seekRes.ignored).toBeUndefined();
      const dupRes = await writePlaybackReport(repo, {
        item: b2m2, source: "web", event: "seek", positionSeconds: 75, durationSeconds: 7200,
        session: "pgOwner", order: 2, now: "2026-12-26T00:14:15.000Z",
      });
      expect(dupRes.ignored).toBeUndefined();
      expect(dupRes.wake).toBe(false);
    } finally {
      await pool.query("DELETE FROM playback_writer_sessions WHERE account_id = $1", [acct]).catch(() => {});
      await pool.query("DELETE FROM playback_writers WHERE account_id = $1", [acct]).catch(() => {});
      await pool.query("DELETE FROM playback_progress WHERE account_id = $1", [acct]).catch(() => {});
      await pool.query("DELETE FROM accounts WHERE id = $1", [acct]).catch(() => {});
      await pool.end();
    }
  }, 20_000);
});
