import { afterEach, beforeEach, expect, it } from "vitest";
import { cinemaFixture, type CinemaFixture } from "./fixtures/cinema.js";
import {
  advanceHlcLocal,
  cinemaRecord,
  deriveEntityKey,
  frameSubtitleUpload,
  installationNonce,
  MAX_SINGLE_SUBTITLE_BYTES,
  MAX_SUBTITLE_ARCHIVE_BYTES,
  readSubtitleUploadFrame,
  sealSubtitleUpload,
  sha256Hex,
  SUBTITLE_INBOX_MAX,
  subtitleQueryKey,
  SYNC_ENVELOPE_OVERHEAD,
  type DeviceGrant,
} from "../src/sync/index.js";

let f: CinemaFixture;
beforeEach(async () => { f = await cinemaFixture(); });
afterEach(() => f.close());

async function setupViewer() {
  const host = await f.cinema();
  const viewerApp = await f.app();
  const viewer = await viewerApp.client.redeem((await host.client.quickLogin(host.session)).ticket);
  const hostKeys = host.session.keys;
  const viewerKeys = viewer.keys;
  const binding = { v: 1 as const, incarnation: host.session.incarnation, hostId: host.session.slot, hostEpoch: host.session.hostEpoch };
  const target = { mediaType: "movie" as const, tmdbId: 42, seasonNumber: 0, episodeCode: "MOVIE" };
  const makeRecord = (g: DeviceGrant, keys: typeof hostKeys, coll: "setting" | "progress", logicalKey: string, data: unknown, rev = 0) =>
    cinemaRecord(keys, coll, {
      logicalKey,
      deviceId: g.slot,
      hlc: advanceHlcLocal(null, f.clock.now, g.slot),
      payload: data === null ? null : { value: JSON.stringify(data) },
      deleted: data === null,
    }, rev);
  const hostClient = host.client.data(host.session);
  const viewerClient = viewerApp.client.data(viewer);
  return { host, viewer, hostKeys, viewerKeys, binding, target, makeRecord, hostClient, viewerClient };
}

it("checks ciphertext length independently and rejects incomplete setting headers in readSubtitleUploadFrame", () => {
  const shortHeader = new TextEncoder().encode(JSON.stringify({
    coll: "setting",
    ek: "a".repeat(43),
    expectedRev: 0,
    deleted: false,
    device: "b".repeat(43),
    hlc: "1000-0-bbbb",
    ct: "YWJj",
  }));
  // Oversized ciphertext (SUBTITLE_INBOX_MAX + 1) must be rejected even with a short header.
  const tooBig = new Uint8Array(4 + shortHeader.length + SUBTITLE_INBOX_MAX + 1);
  new DataView(tooBig.buffer).setUint32(0, shortHeader.length);
  tooBig.set(shortHeader, 4);
  expect(readSubtitleUploadFrame(tooBig)).toBeNull();

  // Empty object header must be rejected.
  const emptyHeader = new TextEncoder().encode("{}");
  const emptyFrame = new Uint8Array(4 + emptyHeader.length + SYNC_ENVELOPE_OVERHEAD + 4);
  new DataView(emptyFrame.buffer).setUint32(0, emptyHeader.length);
  emptyFrame.set(emptyHeader, 4);
  expect(readSubtitleUploadFrame(emptyFrame)).toBeNull();

  // Deleted or non-setting headers must be rejected.
  const wrongColl = new TextEncoder().encode(JSON.stringify({
    coll: "progress",
    ek: "a".repeat(43),
    expectedRev: 0,
    deleted: false,
    device: "b".repeat(43),
    hlc: "1000-0-bbbb",
    ct: "YWJj",
  }));
  const wrongFrame = new Uint8Array(4 + wrongColl.length + SYNC_ENVELOPE_OVERHEAD + 4);
  new DataView(wrongFrame.buffer).setUint32(0, wrongColl.length);
  wrongFrame.set(wrongColl, 4);
  expect(readSubtitleUploadFrame(wrongFrame)).toBeNull();

  // Shared constants stay aligned.
  expect(SUBTITLE_INBOX_MAX).toBe(MAX_SUBTITLE_ARCHIVE_BYTES + SYNC_ENVELOPE_OVERHEAD);
  expect(MAX_SINGLE_SUBTITLE_BYTES).toBe(20 * 1024 * 1024);

  // Valid frame passes.
  const framed = frameSubtitleUpload({
    coll: "setting",
    ek: "a".repeat(43),
    expectedRev: 0,
    deleted: false,
    device: "b".repeat(43),
    hlc: "1000-0-bbbb",
    ct: "YWJj",
  }, new Uint8Array(SYNC_ENVELOPE_OVERHEAD + 4));
  expect(readSubtitleUploadFrame(framed)).not.toBeNull();
});

it("returns structured 409 conflict on CAS mismatch, prunes expired/superseded uploads, and rejects progress coll", async () => {
  const { viewer, viewerKeys, binding, target, makeRecord, hostClient, viewerClient } = await setupViewer();
  const ask = subtitleQueryKey(viewer.slot);
  const bytes = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nhello\n");
  const sha256 = await sha256Hex(bytes);

  // 1. Batch write with coll="progress" impersonating subtitle query is rejected.
  const fakeProgressQuery = await makeRecord(viewer, viewerKeys, "progress", ask, {
    ...binding, ...target, slot: viewer.slot, requestId: installationNonce(),
    deadline: f.clock.now + 30_000, op: "search", query: "test",
  });
  await expect(viewerClient.pushBatch([fakeProgressQuery])).rejects.toMatchObject({ status: 403 });

  // 2. Upload #1 succeeds, then stale CAS upload #2 returns structured { ok: false, conflict }.
  const q1 = {
    ...binding, ...target, slot: viewer.slot, requestId: installationNonce(),
    deadline: f.clock.now + 45_000, op: "upload" as const, fileName: "one.srt", sizeBytes: bytes.length, sha256,
  };
  const r1 = await makeRecord(viewer, viewerKeys, "setting", ask, q1, 0);
  const c1 = await sealSubtitleUpload(viewerKeys, q1, bytes);
  expect(await viewerClient.putSubtitleUpload(q1.requestId, r1, c1)).toMatchObject({ ok: true, rev: 1 });

  const q2 = { ...q1, requestId: installationNonce() };
  const r2Stale = await makeRecord(viewer, viewerKeys, "setting", ask, q2, 0);
  const c2 = await sealSubtitleUpload(viewerKeys, q2, bytes);
  const conflict = await viewerClient.putSubtitleUpload(q2.requestId, r2Stale, c2);
  expect(conflict).toMatchObject({ ok: false, conflict: { rev: 1 } });

  // 3. Replacing upload #1 with rev=1 drops upload #1 from the inbox immediately.
  const r2 = await makeRecord(viewer, viewerKeys, "setting", ask, q2, 1);
  expect(await viewerClient.putSubtitleUpload(q2.requestId, r2, c2)).toMatchObject({ ok: true, rev: 2 });
  await expect(hostClient.takeSubtitleUpload(q1.requestId)).rejects.toMatchObject({ status: 404 });

  // 4. Advance clock past deadline -> expired entry is pruned and returns 404.
  f.clock.now = q2.deadline;
  await expect(hostClient.takeSubtitleUpload(q2.requestId)).rejects.toMatchObject({ status: 404 });

  // Sanity: entity key helper imported cleanly.
  expect(await deriveEntityKey(viewerKeys.kId, "setting", ask)).toHaveLength(43);
});
