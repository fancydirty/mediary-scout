import Database from "better-sqlite3";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository } from "@media-track/workflow";
import { advanceHlcLocal, hashSyncEnvelope, type SyncCollection } from "@media-track/workflow/sync";
import { RepositorySyncAdapter } from "./repository-adapter";
import { Projection } from "./projection";

vi.mock("server-only", () => ({}));

const driveKey = "115:user";
const season = "tv:1:s1:" + driveKey;
const records = [
  ["drive", driveKey, { provider: "115", providerUid: "user", label: "test", rootCid: "1", createdAt: "now", credentialEpoch: 0 }],
  ["title", "tv:1", { type: "tv", tmdbId: 1 }],
  ["season", season, { titleKey: "tv:1", driveKey, seasonNumber: 1 }],
  ["episode", season, { episodes: { S01E01: { status: "obtained" } } }],
  ["copy", season + ":S01E01", { fileIds: ["123456789012345678"], recordedAt: "now", runId: "run", fileStatus: "present" }],
  ["setting", "drive_order", { value: JSON.stringify([driveKey]) }],
] as const;

it("projects an orphan chain on the exact page that supplies its last dependency, including after reopening", async () => {
  const permutation = fc.shuffledSubarray([...records], { minLength: records.length });
  const accountId = DEFAULT_ACCOUNT_ID;
  await fc.assert(fc.asyncProperty(permutation, fc.boolean(), async (order, restart) => {
    const repo = new SqliteWorkflowRepository(new Database(":memory:"));
    const open = async () => {
      const adapter = new RepositorySyncAdapter(repo, accountId, "viewer", { managed: { role: "viewer", now: Date.now, pullOnly: true } });
      await adapter.loadCheckpoint();
      return adapter;
    };
    const applied = vi.spyOn(Projection.prototype, "apply");
    try {
      let adapter = await open();
      const seen = new Set<SyncCollection>();
      for (const [coll, logicalKey, payload] of order) {
        const hlc = advanceHlcLocal(null, 100 + seen.size, "host");
        const envelope = { deviceId: "host", hlc, deleted: false, logicalKey, payload };
        const hash = await hashSyncEnvelope(envelope);
        const checkpoint = { cursor: seen.size + 1, hlc };
        await adapter.applyRemoteBatch({ records: [{ coll, envelope, expectedLocalHash: null, localHash: hash, pushedHash: hash, remoteRev: 1 }],
          checkpoint, blobs: [], workspaceConflicts: [] });
        seen.add(coll);
        const rows = await repo.readSyncProjection(accountId);
        const ready = seen.has("drive") && seen.has("title") && seen.has("season");
        expect(rows.tracked_seasons.length).toBe(Number(ready));
        expect(rows.episode_copies.length).toBe(Number(ready && seen.has("copy")));
        expect(rows.episode_states.length).toBe(Number(ready && seen.has("episode")));
        expect(rows.account_settings.some(r => r.key === "drive_order")).toBe(seen.has("drive") && seen.has("setting"));
        if (restart) adapter = await open();
        applied.mockClear();
        await adapter.applyRemoteBatch({ records: [], checkpoint, blobs: [], workspaceConflicts: [] });
        expect(applied).not.toHaveBeenCalled();
      }
    } finally { applied.mockRestore(); repo.close(); }
  }), { numRuns: 30, examples: [[[records[4], records[3], records[2], records[0], records[5], records[1]], false]] });
});

it("defers files only on managed viewers", async () => {
  const repo = new SqliteWorkflowRepository(new Database(":memory:"));
  try {
    for (const role of ["host", "standby", "viewer", undefined] as const) {
      const adapter = new RepositorySyncAdapter(repo, DEFAULT_ACCOUNT_ID, "local", role ? { managed: { role, now: Date.now } } : {});
      expect(await adapter.deferBlob("0".repeat(64))).toBe(role === "viewer");
    }
  } finally { repo.close(); }
});
