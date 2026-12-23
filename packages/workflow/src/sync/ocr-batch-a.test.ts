import { expect, it } from "vitest";
import { hashSyncEnvelope, type LocalSyncRecord, type SyncApplyBatch, type SyncStorageAdapter } from "./adapter.js";
import { SYNC_ERROR_CODES } from "./client.js";
import { cinemaProgressKey } from "./cinema-records.js";
import { parseCueQuery } from "./cue.js";
import { runSyncCycle } from "./engine.js";
import { advanceHlcLocal, deriveCinemaKeys, deriveEntityKey, deviceShortId } from "./index.js";
import { buildMobileAcquireOrder } from "./mobile-helpers.js";
import { planProgress } from "./progress.js";
import { resolveSyncOrigin } from "./v2-client.js";

it("compacts single-device mergeState on dirty managed personal progress before initial push (empty changes page)", async () => {
  const keys = await deriveCinemaKeys(new Uint8Array(32).fill(7));
  const slot = "a".repeat(43);
  const logicalKey = cinemaProgressKey(slot, { mediaType: "movie", tmdbId: 42, seasonNumber: 1, episodeNumber: 1 });
  const h1 = advanceHlcLocal(null, 1000, slot);
  const h2 = advanceHlcLocal(h1, 2000, slot);
  const dirtyEnvelope = {
    logicalKey,
    hlc: h1,
    deviceId: slot,
    deleted: false,
    payload: {
      mediaType: "movie", tmdbId: 42, seasonNumber: 1, episodeNumber: 1,
      positionTicks: "100", durationTicks: "1000", played: false, playCount: 0,
      lastPlayedAt: "2026-01-01T00:00:00.000Z", resetAt: null,
    },
    mergeState: [{ hlc: h2, deviceId: slot, deleted: false, payload: {
      mediaType: "movie", tmdbId: 42, seasonNumber: 1, episodeNumber: 1,
      positionTicks: "200", durationTicks: "1000", played: false, playCount: 0,
      lastPlayedAt: "2026-01-01T00:00:01.000Z", resetAt: null,
    } }],
  };
  let stored: LocalSyncRecord = {
    coll: "progress", envelope: dirtyEnvelope, remoteRev: 0,
    localHash: await hashSyncEnvelope(dirtyEnvelope), pushedHash: null,
  };
  let pushedPayload: unknown = null;
  let pushedHashSeen: string | null = null;
  const adapter: SyncStorageAdapter = {
    loadCheckpoint: async () => ({ cursor: 0, hlc: h2, incarnation: "inc-1" }),
    getLocalRecord: async () => stored,
    applyRemoteBatch: async (batch: SyncApplyBatch) => {
      for (const r of batch.records) {
        if (r.expectedLocalHash !== stored.localHash) throw new Error("hash mismatch");
        stored = { coll: r.coll, envelope: r.envelope, remoteRev: r.remoteRev, localHash: r.localHash, pushedHash: r.pushedHash };
      }
    },
    listDirtyRecords: async () => [stored],
    markPushed: async receipt => {
      pushedHashSeen = receipt.pushedHash;
      stored = { ...stored, remoteRev: receipt.remoteRev, pushedHash: receipt.pushedHash };
    },
  };
  const ek = await deriveEntityKey(keys.kId, "progress", logicalKey);
  const client = {
    vaultId: keys.vaultId,
    managedDevice: slot,
    status: async () => ({ exists: true, incarnation: "inc-1", serverTime: 3000, nextSeq: 0, recordCount: 0, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 1000 } }),
    changes: async () => ({ exists: true, incarnation: "inc-1", changes: [], nextSeq: 0, hasMore: false, serverTime: 3000, device: "live" as const, devices: [] }),
    pushBatch: async (items: readonly { ct: string; ek: string; coll: string; hlc: string }[]) => {
      const { openSyncRecord } = await import("./codec.js");
      const opened = await openSyncRecord(keys, {
        coll: "progress", ek: items[0]!.ek, rev: 1, deleted: false, hlc: items[0]!.hlc, device: slot, ct: items[0]!.ct,
      });
      pushedPayload = opened;
      expect(opened.mergeState).toBeUndefined();
      expect(opened.hlc).toBe(h2);
      expect(opened.hlc.endsWith(`-${deviceShortId(slot)}`)).toBe(true);
      expect(items[0]!.ek).toBe(ek);
      return { serverTime: 3000, incarnation: "inc-1", results: [{ ok: true as const, rev: 1, seq: 1 }] };
    },
    putRecord: async () => { throw new Error("unexpected"); },
    deleteRecord: async () => { throw new Error("unexpected"); },
    request: async () => { throw new Error("unexpected"); },
    headBlob: async () => false,
    getBlob: async () => new Uint8Array(),
    putBlob: async () => ({ ok: true as const, sizeBytes: 0, serverTime: 3000 }),
    deleteBlob: async () => ({ ok: true as const, deleted: false, serverTime: 3000 }),
  };

  const result = await runSyncCycle({ client, keys, adapter, deviceId: slot });
  expect(result.pushed).toBe(1);
  expect(pushedPayload).not.toBeNull();
  expect(stored.envelope.mergeState).toBeUndefined();
  expect(stored.localHash).toBe(pushedHashSeen);
  expect(stored.pushedHash).toBe(stored.localHash);
});

it("enforces error codes, origin resolver, strict Cue query keys, order wire caps and ISO progress timestamps", () => {
  expect(SYNC_ERROR_CODES).toContain("invalid_signature");
  expect(SYNC_ERROR_CODES).toContain("method_not_allowed");
  expect(resolveSyncOrigin("sync-test")).toBe("https://sync-test.mediaryscout.app");
  expect(resolveSyncOrigin("sync")).toBe("https://sync.mediaryscout.app");
  expect(() => buildMobileAcquireOrder({
    op: "track_movie", driveKey: "115:u", mediaType: "movie", tmdbId: 1, title: "a".repeat(513),
  })).toThrow(TypeError);
  expect(() => buildMobileAcquireOrder({
    op: "track_remaining", driveKey: "115:u", mediaType: "tv", tmdbId: 1, title: "Show",
    seasonNumbers: Array.from({ length: 201 }, (_, i) => i),
  })).toThrow(TypeError);

  const rawQuery = JSON.stringify({
    hostId: "host-1", sentAt: 1000, requestId: "req_123456", mediaType: "tv", tmdbId: 10, seasonNumber: 1, extra: true,
  });
  expect(parseCueQuery(rawQuery, "host-1", 1000)).not.toBeNull();
  expect(parseCueQuery(rawQuery, "host-1", 1000, { strictKeys: true })).toBeNull();

  const planned = planProgress({
    mediaType: "movie", tmdbId: 9, seasonNumber: 1, episodeNumber: 1,
    positionSeconds: 120, durationSeconds: 600, intent: "checkpoint",
    lastPlayedAt: "not-a-timestamp", nowMs: 1_800_000_000_000,
  }, advanceHlcLocal(null, 1_800_000_000_000, "d1"), null);
  expect(planned?.lastPlayedAt).toBe(new Date(1_800_000_000_000).toISOString());
});
