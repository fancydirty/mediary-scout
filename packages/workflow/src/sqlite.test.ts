import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "./domain.js";
import type { SyncProjectionCommit } from "./repository.js";
import { SqliteWorkflowRepository } from "./sqlite.js";

it("reuses an immutable SQLite snapshot only while both WAL and local generations match", async () => {
  const dir = mkdtempSync(join(tmpdir(), "projection-cas-"));
  const file = join(dir, "library.sqlite");
  const statements: string[] = [];
  const db = new Database(file, { verbose: sql => statements.push(String(sql)) });
  const repo = new SqliteWorkflowRepository(db);
  const other = new Database(file);
  try {
    const read = () => repo.readSyncProjection(accountId);
    let expected = await read();
    async function commit(changes: SyncProjectionCommit["changes"]) {
      statements.length = 0;
      const next = await repo.commitSyncProjection({ expected, accountId, changes, states: [] });
      expect(next).not.toBeNull();
      expect(statements.some(sql => sql.includes("FROM agent_memories t"))).toBe(false);
      expect(JSON.stringify(next)).toEqual(JSON.stringify(await read()));
      expected = next!;
    }
    const copies = ["😀", "\uE000", "E03", "E01"].map(episode_code => ({ table: "episode_copies" as const,
      after: { tracked_season_id: "season", storage_id: "drive", episode_code, file_ids: "[]", size_bytes: "9007199254740993",
        recorded_at: "now", run_id: "run", file_status: "present", subtitle_files: "[]" } }));
    await commit([
      { table: "media_titles", after: { id: "title", payload: "{}" } },
      { table: "tracked_seasons", after: { account_id: accountId, id: "season", connected_storage_id: "drive", media_title_id: "title", payload: "{}" } },
      ...copies,
      ...[12, 2, 1].map(tmdb_id => ({ table: "playback_progress" as const, after: {
        account_id: accountId, tmdb_id, media_type: "tv", season_number: 1, episode_number: 1, position_ticks: "01",
        duration_ticks: "9007199254740993", played: false, play_count: 0, last_played_at: "now" } })),
      { table: "account_settings", after: { account_id: accountId, key: "private", value: "hidden" } },
    ]);
    const first = expected.episode_copies[0]!;
    await commit([{ table: "account_settings", after: { account_id: accountId, key: "drive_order", value: "[]" } }]);
    expect(expected.episode_copies[0]).toBe(first);
    await commit([{ table: "episode_copies", before: first, after: { ...first, quality: "HD" } }]);
    await commit([{ table: "episode_copies", before: expected.episode_copies[1]! }]);
    for (const connection of [other, db]) {
      const before = await read();
      connection.prepare("UPDATE account_settings SET value = value || ' ' WHERE key = 'drive_order'").run();
      expect(await repo.commitSyncProjection({ accountId, expected: before, changes: [], states: [] })).toBeNull();
    }
    const cloned = structuredClone(await read());
    cloned.account_settings.length = 0;
    expect(await repo.commitSyncProjection({ accountId, expected: cloned, changes: [], states: [] })).toBeNull();
    const snapshot = await read();
    await repo.setSetting("unrelated", "ok");
    expect(await repo.commitSyncProjection({ accountId, expected: snapshot, changes: [], states: [] })).toEqual(snapshot);
  } finally {
    other.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
