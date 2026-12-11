import Database from "better-sqlite3";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { SqliteWorkflowRepository } from "@media-track/workflow";
import { advanceHlcLocal } from "@media-track/workflow/sync";
import { CUE_FEED_EDITION_SETTING_KEY as key, parseStoredCueEdition } from "../feed/edition";
import { entity, Projection } from "./projection";

vi.mock("server-only", () => ({}));

it("round-trips a daily Cue edition through the scoped setting projection without exposing local-only settings", async () => {
  const sql = new Database(":memory:");
  const repo = new SqliteWorkflowRepository(sql);
  const from = "curator", to = "follower";
  const now = "2026-12-10T08:00:00.000Z";
  const unit = fc.record({ tmdbId: fc.integer({ min: 1, max: 1_000_000 }), mediaType: fc.constantFrom("movie", "tv", "anime"),
    title: fc.constant("看电影 🎬"), year: fc.option(fc.integer({ min: 1930, max: 2026 })), posterPath: fc.constant(null),
    backdropPath: fc.option(fc.constantFrom("/wide-movie.jpg", "/wide-tv.png")),
    anchorLabel: fc.constant("本期精选"), reason: fc.array(fc.constantFrom("科幻", "夜晚", "🛋️", '"原声"', "\n"), { maxLength: 30 }).map(p => `片单：${p.join("")}。`),
  });
  try {
    await repo.setAccountSettingsBatch(from, [{ key: "cue:feed:dismissed", value: '["tv:758"]' }, { key: "llm_api_key", value: "fixture-only" }]);
    await repo.setAccountSetting(to, "cue:feed:dismissed", '["movie:42"]');
    await fc.assert(fc.asyncProperty(fc.array(unit, { minLength: 1, maxLength: 8 }), fc.boolean(), async (units, hadEdition) => {
      const edition = { generatedAt: now, issueDate: "2026-12-10", source: "llm", stateFingerprint: "fingerprint", units };
      sql.prepare("DELETE FROM account_settings WHERE account_id = ? AND key = ?").run(to, key);
      if (hadEdition) await repo.setAccountSetting(to, key, JSON.stringify({ ...edition, issueDate: "2026-12-09" }));
      // The edition is a single JSON *string* stored in a setting, not a nested projection.
      const value = JSON.stringify(edition, null, 1);
      await repo.setAccountSetting(from, key, value);
      const source = new Projection(from, await repo.readSyncProjection(from));
      const projected = source.collect();
      expect([...projected.keys()]).toEqual([entity("setting", key)]);
      const setting = projected.get(entity("setting", key));
      expect(setting?.payload).toEqual({ value });
      const expected = await repo.readSyncProjection(to);
      const target = new Projection(to, expected);
      target.apply("setting", { logicalKey: key, deleted: false, payload: setting?.payload,
        deviceId: from, hlc: advanceHlcLocal(null, Date.parse(now), from) }, target.collect().get(entity("setting", key)));
      const committed = await repo.commitSyncProjection({ accountId: to, expected, changes: target.changes(), states: [] });
      expect(committed?.account_settings).toEqual([{ account_id: to, key, value }]);
      expect(await repo.getAccountSetting(to, key)).toBe(value);
      expect(parseStoredCueEdition(await repo.getAccountSetting(to, key))).toEqual(edition);
      expect(await repo.getAccountSetting(to, "cue:feed:dismissed")).toBe('["movie:42"]');
    }), { numRuns: 50 });
  } finally { sql.close(); }
});
