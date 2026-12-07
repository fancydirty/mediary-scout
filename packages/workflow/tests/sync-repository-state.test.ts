import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DEFAULT_ACCOUNT_ID, type PlaybackProgress } from "../src/domain.js";
import { InMemoryWorkflowRepository, type SyncStateRow } from "../src/repository.js";
import { SqliteWorkflowRepository } from "../src/sqlite.js";
import { advanceHlcLocal, type SyncEnvelope } from "../src/sync/index.js";

const accountId = DEFAULT_ACCOUNT_ID;
const updatedAt = "2026-03-11T12:00:00.000Z";

describe("database sync metadata", () => {
  it.each(["memory", "sqlite"])("%s compare-and-swap preserves merge evidence and concurrent local writes", async backend => {
    const db = backend === "sqlite" ? new Database(":memory:") : undefined;
    const repo = db ? new SqliteWorkflowRepository(db) : new InMemoryWorkflowRepository();
    try {
      await fc.assert(fc.asyncProperty(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), async (left, right) => {
        await repo.clearSyncState(accountId);
        const hlc = advanceHlcLocal(null, 100, "one");
        const later = advanceHlcLocal(hlc, 101, "two");
        const envelope: SyncEnvelope = { logicalKey: "tv:701", hlc: later, deviceId: "two", deleted: false, payload: { title: right },
          mergeState: [{ hlc, deviceId: "one", deleted: false, payload: { title: left } }, { hlc: later, deviceId: "two", deleted: false, payload: { title: right } }] };
        const row: SyncStateRow = { accountId, coll: "title", logicalKey: envelope.logicalKey, localHash: "original", pushedHash: null,
          remoteRev: 0, envelopeJson: JSON.stringify(envelope), updatedAt };
        const key = { accountId, coll: row.coll, logicalKey: row.logicalKey };
        const insert = await Promise.all([repo.upsertSyncStateRecord({ ...row, expectedLocalHash: null }), repo.upsertSyncStateRecord({ ...row, expectedLocalHash: null })]);
        expect(insert.filter(Boolean)).toHaveLength(1);
        expect(await repo.upsertSyncStateRecord({ ...row, localHash: "never", expectedLocalHash: "stale" })).toBe(false);
        expect(await repo.upsertSyncStateRecord({ ...row, localHash: "edited", expectedLocalHash: "original" })).toBe(true);
        await repo.markSyncStatePushed({ ...key, pushedHash: "original", remoteRev: 8 });
        expect(await repo.getSyncStateRecord(key)).toMatchObject({ localHash: "edited", pushedHash: "original", remoteRev: 8 });
        expect(JSON.parse((await repo.listSyncStateRecords(accountId))[0]!.envelopeJson)).toEqual(envelope);
      }), { numRuns: 25 });
    } finally { db?.close(); }
  });

  it("migrates reset_at for existing SQLite and preserves the clock on ordinary playback writes", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE playback_progress (
        account_id text, tmdb_id integer, media_type text, season_number integer, episode_number integer,
        position_ticks integer, duration_ticks integer, played integer, play_count integer, last_played_at text,
        PRIMARY KEY (account_id, tmdb_id, media_type, season_number, episode_number))`);
      const repo = new SqliteWorkflowRepository(db);
      const resetAt = advanceHlcLocal(null, 500, "one");
      const watch: PlaybackProgress = { accountId, tmdbId: 701, mediaType: "anime", seasonNumber: 1, episodeNumber: 1,
        positionTicks: 15_000_000, durationTicks: 20_000_000, played: true, playCount: 1, lastPlayedAt: updatedAt };
      await repo.upsertPlaybackProgress({ ...watch, resetAt });
      await repo.upsertPlaybackProgress({ ...watch, positionTicks: 1 });
      expect(await repo.getPlaybackProgress(watch)).toMatchObject({ positionTicks: 1, resetAt });
      expect(await repo.listPlaybackProgress(accountId)).toEqual([expect.objectContaining({ resetAt })]);
    } finally { db.close(); }
  });
});
