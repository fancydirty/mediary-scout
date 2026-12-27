import { workerCinema } from "./fixtures/v2-wire.js";
import Database from "better-sqlite3";
import fc from "fast-check";
import { expect, it } from "vitest";
import { Projection } from "../../../apps/web/lib/sync/projection.js";
import { RepositorySyncAdapter } from "../../../apps/web/lib/sync/repository-adapter.js";
import { createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import { DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository } from "../src/index.js";
import {
  advanceHlcLocal, authorPlaybackProgress, authorReplicaRecord, EnvelopeReplicaAdapter,
  mergeSyncEnvelope, planProgress, PLAYBACK_TICKS_PER_SECOND, runSyncCycle,
  type PlaybackProgressInput, type ProgressIntent, type ProgressPayload, type ReplicaStore, type SyncEnvelope, type SyncMediaType,
} from "../src/sync/index.js";

const accountId = DEFAULT_ACCOUNT_ID;
const nowMs = 1_800_000_000_000;
const maxInt64 = 9_223_372_036_854_775_807n;
const ticks = (seconds: number) => Math.round(seconds * PLAYBACK_TICKS_PER_SECOND);
const identity = fc.record({
  mediaType: fc.constantFrom<SyncMediaType>("movie", "tv", "anime"),
  tmdbId: fc.integer({ min: 1, max: 2_000_000 }),
  seasonNumber: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 16 })),
  episodeNumber: fc.integer({ min: 1, max: 100 }),
});
function normalizeIdentity<T extends { mediaType: SyncMediaType; seasonNumber: number; episodeNumber: number }>(item: T): T {
  return item.mediaType === "movie" ? { ...item, seasonNumber: 1, episodeNumber: 1 } : item;
}
function keyFor({ mediaType, tmdbId, seasonNumber, episodeNumber }: Pick<PlaybackProgressInput, "mediaType" | "tmdbId" | "seasonNumber" | "episodeNumber">) {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}:s${seasonNumber}:e${episodeNumber}`;
}

it.each(["web", "phone"] as const)("%s rewatch and interleaved reset intents survive stale high-water witnesses", async rewatcher => {
  const peer = rewatcher === "web" ? "phone" : "web";
  await fc.assert(fc.asyncProperty(identity, fc.integer({ min: 600, max: 5000 }),
    fc.integer({ min: 120, max: 240 }), fc.integer({ min: 30, max: 119 }),
    async (item, durationSeconds, rewatch, rewind) => {
      const db = new Database(":memory:");
      const worker = await workerCinema();
      try {
        const repo = new SqliteWorkflowRepository(db);
        const store = createMemoryReplicaStore();
        const phone = new EnvelopeReplicaAdapter({ store, deviceId: "phone" });
        const { keys, client } = worker;
        const sync = (deviceId: "web" | "phone") => runSyncCycle({ client, keys, deviceId: client.managedDevice,
          adapter: deviceId === "phone" ? phone : new RepositorySyncAdapter(repo, accountId, deviceId) });
        const normalized = normalizeIdentity(item);
        const logicalKey = keyFor(normalized);
        const history: SyncEnvelope<ProgressPayload>[] = [];
        const steps: { device: "web" | "phone"; intent: ProgressIntent; seconds: number; played: boolean; count: number; resets: boolean }[] = [
          { device: peer, intent: "checkpoint", seconds: 360, played: false, count: 0, resets: false },
          { device: peer, intent: "ended", seconds: durationSeconds, played: true, count: 1, resets: true },
          { device: rewatcher, intent: "checkpoint", seconds: rewatch, played: false, count: 1, resets: true },
          { device: peer, intent: "rewind", seconds: rewind, played: false, count: 1, resets: true },
          { device: rewatcher, intent: "restart", seconds: 0, played: false, count: 1, resets: true },
          { device: "web", intent: "checkpoint", seconds: 70, played: false, count: 1, resets: false },
        ];
        for (const [i, step] of steps.entries()) {
          const sampleTime = nowMs + i * 1000;
          const lastPlayedAt = new Date(sampleTime).toISOString();
          const positionTicks = step.played ? 0 : ticks(step.seconds);
          if (step.device === "phone") {
            expect(await authorPlaybackProgress({ ...item, store, deviceId: "phone", nowMs: sampleTime, intent: step.intent,
              positionSeconds: step.seconds, durationSeconds })).not.toBeNull();
          } else {
            // The Web route writes the player's sample to the application table. A
            // null reset in a legacy/plain application row must inherit the epoch.
            await repo.upsertPlaybackProgress({ accountId, ...normalized, positionTicks, durationTicks: ticks(durationSeconds),
              played: step.played, playCount: step.count, lastPlayedAt, ...(i === steps.length - 1 ? { resetAt: null } : {}) });
          }
          expect((await sync(step.device)).pushed).toBe(1);
          expect((await sync(step.device === "phone" ? "web" : "phone")).pushed).toBe(0);
          const row = (await phone.getLocalRecord("progress", logicalKey))!;
          const { envelope } = row;
          const resetAt = step.resets ? envelope.hlc : history.at(-1)?.payload?.resetAt ?? null;
          expect(envelope.payload).toEqual({ ...normalized, positionTicks: String(positionTicks), durationTicks: String(ticks(durationSeconds)),
            played: step.played, playCount: step.count, lastPlayedAt, resetAt });
          expect(envelope.deviceId).toBe(step.device);
          expect(envelope.mergeState).toBeUndefined();
          // Simulate stale copies arriving in reverse order from disconnected peers.
          expect(history.reduceRight((head, stale) => mergeSyncEnvelope("progress", stale, head), envelope)).toEqual(envelope);
          expect((await repo.readSyncProjection(accountId)).playback_progress).toMatchObject([{
            media_type: normalized.mediaType, tmdb_id: normalized.tmdbId, season_number: normalized.seasonNumber,
            episode_number: normalized.episodeNumber, position_ticks: String(positionTicks), duration_ticks: String(ticks(durationSeconds)), reset_at: resetAt,
          }]);
          history.push(envelope);
        }
        expect((await sync("web")).pushed).toBe(0);
        expect((await sync("phone")).pushed).toBe(0);
      } finally { await worker.close(); db.close(); }
    }), { seed: 52021, numRuns: 24, examples: [
      [{ mediaType: "movie", tmdbId: 21, seasonNumber: 0, episodeNumber: 9 }, 2000, 120, 45],
      [{ mediaType: "tv", tmdbId: 21, seasonNumber: 0, episodeNumber: 2 }, 2000, 120, 45],
      [{ mediaType: "anime", tmdbId: 21, seasonNumber: 0, episodeNumber: 3 }, 2000, 120, 45],
    ] });
}, 30_000);

it("projects exactly up to signed int64 max, preserving a duration that seconds cannot express exactly", async () => {
  const db = new Database(":memory:");
  try {
    const projectionBefore = await new SqliteWorkflowRepository(db).readSyncProjection(accountId);
    await fc.assert(fc.asyncProperty(identity, fc.bigInt({ min: maxInt64 - 8192n, max: maxInt64 }), async (item, exactTicks) => {
      const store = createMemoryReplicaStore();
      const normalized = normalizeIdentity(item);
      const logicalKey = keyFor(normalized);
      await authorReplicaRecord({ store, deviceId: "web", nowMs, coll: "progress", logicalKey, payload: {
        ...normalized, positionTicks: "0", durationTicks: String(exactTicks), played: false, playCount: 0,
        lastPlayedAt: new Date(nowMs).toISOString(), resetAt: null,
      } });
      const result = await authorPlaybackProgress({ store, deviceId: "phone", nowMs, ...item, intent: "checkpoint",
        positionSeconds: 400_000_000_000, durationSeconds: 0 });
      const projection = new Projection(accountId, projectionBefore);
      projection.apply("progress", result!.envelope, undefined);
      expect([...projection.tables.playback_progress.values()]).toMatchObject([{
        media_type: normalized.mediaType, tmdb_id: normalized.tmdbId, season_number: normalized.seasonNumber,
        episode_number: normalized.episodeNumber, position_ticks: "4000000000000000000", duration_ticks: String(exactTicks),
      }]);
    }), { seed: 52021, examples: [[{ mediaType: "anime", tmdbId: 42, seasonNumber: 0, episodeNumber: 1 }, maxInt64]] });
  } finally { db.close(); }
});

function measuredStore() {
  const memory = createMemoryReplicaStore();
  const writes = { rows: 0, checkpoints: 0 };
  const store: ReplicaStore = {
    read: memory.read,
    write: fn => memory.write(tx => fn({ ...tx,
      putRecord: row => { writes.rows++; return tx.putRecord(row); },
      setCheckpoint: checkpoint => { writes.checkpoints++; return tx.setCheckpoint(checkpoint); },
    })),
  };
  return { store, writes };
}

it("keeps 600 one-Hz samples within 16 revisions at a 40s caller cadence and writes nothing on duplicate idle samples", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 39 }), fc.integer({ min: 35, max: 800 }), async (phase, startAt) => {
    const { store, writes } = measuredStore();
    const phone = new EnvelopeReplicaAdapter({ store, deviceId: "phone" });
    const sample = (t: number, positionSeconds: number) => authorPlaybackProgress({ store, deviceId: "phone", nowMs: nowMs + 1000 * t,
      mediaType: "movie", tmdbId: 9, seasonNumber: 0, episodeNumber: 1, intent: "checkpoint", positionSeconds, durationSeconds: 1800 });
    for (let t = 0; t < 600; t++) {
      if (t % 40 === phase) await sample(t, startAt + t);
    }
    const final = (await sample(599, startAt + 599))!; // immediate close checkpoint
    expect(writes.rows).toBe(phase === 39 ? 15 : 16);
    expect(writes.checkpoints).toBe(writes.rows);
    expect(final.envelope.payload?.positionTicks).toBe(String(ticks(startAt + 599)));
    await phone.markPushed({ coll: "progress", logicalKey: final.envelope.logicalKey, pushedHash: final.localHash, remoteRev: writes.rows });
    const before = { ...writes };
    const checkpoint = await phone.loadCheckpoint();
    for (let t = 600; t < 640; t++) {
      expect(await sample(t, startAt + 599)).toBeNull();
    }
    expect(await phone.listDirtyRecords()).toEqual([]);
    expect(await phone.loadCheckpoint()).toEqual(checkpoint);
    expect(writes).toEqual(before);
  }), { seed: 52021, numRuns: 25 });
});

const sample = { mediaType: "tv", tmdbId: 10, seasonNumber: 0, episodeNumber: 2, positionSeconds: 200,
  durationSeconds: 1200, intent: "checkpoint", nowMs } as const;

it("distinguishes restart, startup noise, explicit rewind and forward checkpoints", async () => {
  const { store, writes } = measuredStore();
  const author = (changes: Partial<PlaybackProgressInput>) => authorPlaybackProgress({ ...sample, store, deviceId: "phone", ...changes });
  expect(await author({ positionSeconds: 2 })).toBeNull();
  expect(writes).toEqual({ rows: 0, checkpoints: 0 });
  const initialRestart = (await author({ intent: "restart", positionSeconds: 0 }))!;
  expect(initialRestart.envelope.payload).toMatchObject({ played: false, positionTicks: "0", resetAt: initialRestart.envelope.hlc });
  expect(await author({ intent: "restart", positionSeconds: 0 })).toBeNull();
  expect(await author({})).not.toBeNull();
  expect(await author({ positionSeconds: 29 })).toBeNull();
  // New duration metadata does not turn a checkpoint into an implicit backward seek.
  const durationOnly = (await author({ positionSeconds: 35, durationSeconds: 1300 }))!;
  expect(durationOnly.envelope.payload).toMatchObject({ positionTicks: String(ticks(200)), durationTicks: String(ticks(1300)), resetAt: initialRestart.envelope.hlc });
  const rewind = (await author({ intent: "rewind", positionSeconds: 29 }))!;
  expect(rewind.envelope.payload).toMatchObject({ positionTicks: "0", resetAt: rewind.envelope.hlc });
  const ended = (await author({ positionSeconds: 1170, durationSeconds: 1300 }))!; // exact 90%
  expect(ended.envelope.payload).toMatchObject({ played: true, positionTicks: "0", playCount: 1, resetAt: ended.envelope.hlc });
  expect(await author({ intent: "ended" })).toBeNull();
  expect(await author({ intent: "restart", positionSeconds: 0 })).toBeNull();
  expect(await author({ positionSeconds: 29.999_999_99 })).toBeNull();
  expect(writes).toEqual({ rows: 5, checkpoints: 5 });
  const rewatch = (await author({ positionSeconds: 30 }))!;
  expect(rewatch.envelope.payload).toMatchObject({ played: false, positionTicks: String(ticks(30)), playCount: 1, resetAt: rewatch.envelope.hlc });
});

it("never auto-completes explicit restart or rewind intents in the watched tail", () => {
  const resetAt = advanceHlcLocal(null, nowMs, "phone");
  fc.assert(fc.property(fc.integer({ min: 90, max: 99 }), n => {
    const durationSeconds = 2000, positionSeconds = durationSeconds * n / 100;
    const previous = { positionTicks: String(ticks(2000)), durationTicks: String(ticks(durationSeconds)), played: false, playCount: 2 };
    const input = { ...sample, positionSeconds, durationSeconds };
    expect(planProgress({ ...input, intent: "rewind" }, resetAt, previous)).toMatchObject({
      positionTicks: String(ticks(positionSeconds)), played: false, playCount: 2, resetAt,
    });
    expect(planProgress({ ...input, intent: "restart" }, resetAt, previous)).toMatchObject({ positionTicks: "0", played: false, playCount: 2, resetAt });
    expect(planProgress({ ...input, intent: "checkpoint" }, resetAt, previous)).toMatchObject({ positionTicks: "0", played: true, playCount: 3, resetAt });
  }), { seed: 52021, examples: [[91]] });
});

it("rounds fractional seconds, clamps known-duration offsets, rejects invalid identities and refuses overflow", () => {
  const hlc = advanceHlcLocal(null, nowMs, "phone");
  const plan = (changes: Partial<PlaybackProgressInput> & { nowMs?: number }) => planProgress({ ...sample, ...changes }, hlc, null);
  expect(plan({ positionSeconds: 35.123456789, lastPlayedAt: "2026-12-09T00:00:00.000Z" })).toMatchObject({
    positionTicks: "351234568", lastPlayedAt: "2026-12-09T00:00:00.000Z",
  });
  // Clips <= 60s never create a resume checkpoint; known durations > 60s still clamp position to duration.
  expect(plan({ positionSeconds: 600, durationSeconds: 60 })).toBeNull();
  expect(plan({ intent: "rewind", positionSeconds: 600, durationSeconds: 120 })).toMatchObject({
    durationTicks: "1200000000",
    positionTicks: "1200000000",
  });
  const unknownDuration = plan({ positionSeconds: 800, durationSeconds: 0 });
  expect(unknownDuration?.positionTicks).toBe("8000000000");
  expect(planProgress({ ...sample, durationSeconds: 600 }, hlc, unknownDuration)).toBeNull();
  expect(plan({ mediaType: "movie", tmdbId: Number.MAX_SAFE_INTEGER, seasonNumber: 0, episodeNumber: 17 })).toMatchObject({ seasonNumber: 1, episodeNumber: 1 });
  for (const bad of [NaN, Infinity, -1, -0.00000001, Number.MAX_VALUE, Number(maxInt64) / PLAYBACK_TICKS_PER_SECOND]) {
    expect(() => plan({ durationSeconds: bad })).toThrow(RangeError);
    expect(() => plan({ positionSeconds: bad })).toThrow(RangeError);
  }
  for (const invalid of [{ tmdbId: 0 }, { tmdbId: Number.MAX_SAFE_INTEGER + 1 }, { seasonNumber: -1 }, { seasonNumber: 0.5 }, { episodeNumber: 0 }]) {
    expect(() => plan(invalid)).toThrow(/Invalid playback identity/);
  }
});
