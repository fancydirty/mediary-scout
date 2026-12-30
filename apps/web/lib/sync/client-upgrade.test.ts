import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId,
  readLocalSubtitleFile,
  resolveLocalSubtitleFilePath,
  resolveLocalSubtitlesRootDir,
  SYNC_LOCAL_CONFIG_KEY,
} from "@media-track/workflow";
import { mapSyncHttpError, MEDIARY_CLIENT_PROTOCOL, sha256Hex, SyncHttpError } from "@media-track/workflow/sync";
import { DesktopUpdater } from "../../../desktop/src/silent-update";
import { RELEASES_LATEST_URL } from "../../../desktop/src/update-check";
import { buildUpdateView } from "../update-state";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { deviceSummary } from "./device-summary";
import { SubtitleHostBroker } from "./subtitle-delegation";
import { MOUNT_KEY } from "./v2";

vi.mock("server-only", () => ({}));
let test: ManagedFixture;
afterEach(async () => { await test?.close(); });
const progress = { accountId, mediaType: "movie" as const, tmdbId: 765, seasonNumber: 0, episodeNumber: 0,
  positionTicks: 4_200_000_000, durationTicks: 56_000_000_000, played: false, playCount: 0,
  lastPlayedAt: "2026-11-28T10:10:00.000Z" };
const code = "client_upgrade_required";
const blocked = () => Response.json({ error: code }, { status: 426, headers: { "X-Mediary-Sync-Error": code } });

it("keeps the upgrade signal ahead of conflicting status codes in custom transports", () => {
  for (const err of [new SyncHttpError(426, null, "vault_reset"), new SyncHttpError(402, null, code)]) {
    expect(mapSyncHttpError(err)).toBe(err);
  }
});

it.each(["host", "viewer"] as const)("keeps the %s library, seat, cursor and offline checkpoint through a 426 and resumes", async role => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  const viewer = test.device();
  await viewer.s.action({ op: "redeem", ticket: (await host.s.action({ op: "quick" })).quick!.ticket });
  const target = role === "host" ? host : viewer;
  const peer = role === "host" ? viewer : host;
  const { repo, s, local } = target;
  const before = await s.summary();
  const mount = await local.getAccountSetting(accountId, MOUNT_KEY);
  const config = await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY);
  const priorSlots = [...test.f.devices.keys()];
  await repo.upsertPlaybackProgress!(progress);
  const seq = test.f.box.nextSeq;
  test.transport.mockImplementation(async () => blocked());
  const paused = await s.action({ op: "sync" });
  expect(paused).toMatchObject({ enabled: true, role, phase: "mounted", online: false, upgradeRequired: true,
    mayDispatch: false, mayRunCinemaJobs: false, scope: before.scope, lastSuccessAt: before.lastSuccessAt });
  expect(deviceSummary(paused)).toMatchObject({ upgradeRequired: true, active: false, fresh: false, expired: false });
  expect(await s.playbackPermit(true)).toMatchObject({ decision: { access: { view: role === "host" ? "solo" : "cinema" } } });
  expect(await repo.getPlaybackProgress!(progress)).toMatchObject(progress);
  expect(await local.getAccountSetting(accountId, MOUNT_KEY)).toEqual(mount);
  expect(await repo.getAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY)).toEqual(config);
  expect([...test.f.devices.keys()]).toEqual(priorSlots);
  expect(test.f.box.nextSeq).toBe(seq);
  expect(MEDIARY_CLIENT_PROTOCOL).toBe(1);
  for (const [, init] of test.transport.mock.calls) expect(new Headers(init?.headers).get("X-Mediary-Client-Protocol")).toBe("1");
  await s.close();
  const reopened = target.open();
  expect((await reopened.action({ op: "check" })).upgradeRequired).toBe(true);
  expect(await reopened.repository.getPlaybackProgress!(progress)).toMatchObject(progress);
  test.transport.mockImplementation(test.f.transport);
  test.f.advance(20_000);
  const resumed = await reopened.action({ op: "sync" });
  expect(resumed.upgradeRequired).toBeFalsy();
  expect(resumed).toMatchObject({ enabled: true, online: true, scope: before.scope });
  await peer.s.action({ op: "sync" });
  expect(await peer.repo.getPlaybackProgress!(progress)).toMatchObject(progress);
  expect([...test.f.devices.keys()]).toEqual(priorSlots);
}, 15_000);

it("pauses on a status-only 426 or an upgrade code during the data phase without accepting a destructive interpretation", async () => {
  test = await managedFixture();
  const home = test.device();
  await home.start();
  const partition = home.s.partitionId;
  await home.repo.upsertPlaybackProgress!(progress);
  for (const [status, error] of [[426, "vault_reset"], [401, code]] as const) {
    test.transport.mockImplementation(async (url, init) => String(url).includes("/v2/changes?")
      ? Response.json({ error }, { status }) : test.f.transport(url, init));
    expect(await home.s.action({ op: "check" })).toMatchObject({ enabled: true, upgradeRequired: true });
    expect(home.s.partitionId).toBe(partition);
    expect(await home.repo.getPlaybackProgress!(progress)).toMatchObject(progress);
  }
  test.transport.mockImplementation(test.f.transport);
  expect((await home.s.action({ op: "sync" })).upgradeRequired).toBeFalsy();
});

it("does not erase an independent receipt or purge the partition on an upgrade response to delete or receipt lookup", async () => {
  test = await managedFixture();
  const home = test.device();
  await home.start();
  const partition = home.s.partitionId;
  const proof = await home.proof("delete_account");
  test.transport.mockImplementation(async (url, init) =>
    String(url).endsWith("/v2/account") || String(url).endsWith("/v2/account/deletion")
      ? blocked() : test.f.transport(url, init));
  await expect(home.s.action({ op: "delete-account", proof, confirm: true })).rejects.toMatchObject({ status: 426, code });
  const receipt = await home.local.getAccountSetting(accountId, "sync:v2:deletion");
  expect(receipt).toBeTruthy();
  await expect(home.s.action({ op: "deletion-status" })).rejects.toMatchObject({ status: 426, code });
  expect(await home.local.getAccountSetting(accountId, "sync:v2:deletion")).toBe(receipt);
  expect(await home.s.summary()).toMatchObject({ deletionPending: true, enabled: true, upgradeRequired: true });
  expect(home.s.partitionId).toBe(partition);
  expect(test.f.devices.size).toBe(1);
  expect(test.f.accounts.size).toBe(1);
});

it("recovers an unchanged subtitle from legacy root storage in ensureLocalSubtitleFile without network", async () => {
  test = await managedFixture();
  const home = test.device();
  await home.start();
  const cinemaDir = (home.s as unknown as { directory: string }).directory;
  const dataDir = dirname(dirname(cinemaDir));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dataDir);
  try {
    const legacyRoot = resolveLocalSubtitlesRootDir();
    const storageKey = "movie/42/legacy-only.srt";
    const bytes = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nOffline legacy subtitle\n");
    const sha256 = await sha256Hex(bytes);
    const legacyPath = resolveLocalSubtitleFilePath(legacyRoot, storageKey);
    await mkdir(dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, bytes);
    const partitionRoot = resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: cinemaDir });
    expect(await readLocalSubtitleFile({ rootDir: partitionRoot, storageKey })).toBeNull();

    // Simulate HTTP 426 / offline — ensureLocalSubtitleFile must recover locally without hitting transport.
    test.transport.mockImplementation(async () => blocked());
    expect((await home.s.action({ op: "sync" })).upgradeRequired).toBe(true);
    test.transport.mockClear();
    const recovered = await home.s.ensureLocalSubtitleFile({ storageKey, sha256, sizeBytes: bytes.byteLength });
    expect(recovered).toEqual(bytes);
    expect(await readFile(resolveLocalSubtitleFilePath(partitionRoot, storageKey))).toEqual(bytes);
    expect(test.transport).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("pauses viewer route() on 426, keeps pending_request requestId, and re-sends once after upgrade", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  const viewer = test.device();
  await viewer.s.action({ op: "redeem", ticket: (await host.s.action({ op: "quick" })).quick!.ticket });
  const driveKey = "115:100001";
  const order = {
    op: "track_movie" as const,
    target: {
      candidateId: "tmdb_movie_603",
      mediaType: "movie" as const,
      title: "Matrix",
      year: 1999,
      tmdbId: 603,
    },
  };
  const seqBefore = test.f.box.nextSeq;
  test.transport.mockImplementation(async (url, init) =>
    String(url).endsWith("/v2/requests") ? blocked() : test.f.transport(url, init));
  await expect(viewer.s.route(driveKey, order, async () => ({ status: "queued" as const, workflowRunId: null }))).rejects.toMatchObject({
    status: 426,
    code,
  });
  const paused = await viewer.s.summary();
  expect(paused).toMatchObject({ enabled: true, role: "viewer", online: false, upgradeRequired: true, mayDispatch: false });
  expect(test.f.box.nextSeq).toBe(seqBefore);
  const pendingRows = (await viewer.repo.listSyncStateRecords!(accountId)).filter(r => r.coll === "pending_request");
  expect(pendingRows).toHaveLength(1);
  const firstIntent = JSON.parse(pendingRows[0]!.envelopeJson) as { requestId: string; accepted: boolean };
  expect(firstIntent.accepted).toBe(false);
  expect(firstIntent.requestId).toMatch(/^[\w-]{43}$/);

  // Upgrade completes: restore transport, re-verify lease, retry route() with same order.
  let submittedRequestBodies = 0;
  test.transport.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/v2/requests")) submittedRequestBodies++;
    return test.f.transport(url, init);
  });
  test.f.advance(20_000);
  const resumed = await viewer.s.action({ op: "sync" });
  expect(resumed.upgradeRequired).toBeFalsy();
  expect(resumed).toMatchObject({ enabled: true, online: true, mayDispatch: true });

  const receipt = await viewer.s.route(driveKey, order, async () => ({ status: "queued" as const, workflowRunId: null }));
  expect(receipt.status).toBe("dispatched_to_peer");
  expect(submittedRequestBodies).toBe(1);
  const afterIntent = JSON.parse((await viewer.repo.getSyncStateRecord!({
    accountId, coll: "pending_request", logicalKey: pendingRows[0]!.logicalKey,
  }))!.envelopeJson) as { requestId: string; accepted: boolean };
  expect(afterIntent).toEqual({ requestId: firstIntent.requestId, accepted: true });

  // Host pulls once and sees the exact original requestId.
  await host.s.action({ op: "sync" });
  const hostRequests = (await host.repo.listSyncStateRecords!(accountId)).filter(r =>
    r.coll === "lease" && r.logicalKey.startsWith("request:"));
  expect(hostRequests).toHaveLength(1);
  const envelope = JSON.parse(hostRequests[0]!.envelopeJson) as { payload: { requestId: string } };
  expect(envelope.payload.requestId).toBe(firstIntent.requestId);
}, 15_000);

it("treats an unreachable release manifest as offline/error, never as expired, upgradeRequired, wipe, or lease extension", async () => {
  test = await managedFixture();
  const home = test.device();
  await home.start();
  await home.repo.upsertPlaybackProgress!(progress);
  const before = await home.s.summary();
  const updater = new DesktopUpdater({
    platform: "darwin",
    isPackaged: true,
    execPath: "/Applications/Mediary Scout.app/Contents/MacOS/Mediary Scout",
    userData: "/tmp/unused-manifest-unreachable",
    currentVersion: "2026.1201.0",
    fetch: async url => {
      expect([RELEASES_LATEST_URL, "https://updates.mediaryscout.app/desktop/latest.json"]).toContain(url);
      throw new TypeError("fetch failed");
    },
  }, () => {}, () => {});
  expect(await updater.check()).toMatchObject({ status: "error", canRestartToUpdate: false });
  expect(buildUpdateView({ currentCommit: "a".repeat(40), feed: [], updater: null, relation: null })).toMatchObject({
    status: "offline",
    available: null,
  });
  const after = await home.s.summary();
  expect(after.upgradeRequired).toBeFalsy();
  expect(after.passEnd).toBe(before.passEnd);
  expect(after.scope).toBe(before.scope);
  expect(after.access).toEqual(before.access);
  expect(await home.repo.getPlaybackProgress!(progress)).toMatchObject(progress);
});

it("pauses for upgrade when drainHostSubtitles hits HTTP 426 after perform succeeds", async () => {
  test = await managedFixture();
  const home = test.device();
  await home.start();
  const realServe = SubtitleHostBroker.prototype.serve;
  const serveSpy = vi.spyOn(SubtitleHostBroker.prototype, "serve").mockImplementation(async function (this: SubtitleHostBroker, ctx, announceOnly) {
    if (announceOnly) return realServe.call(this, ctx, true);
    throw new SyncHttpError(426, null, code);
  });
  try {
    (home.s as unknown as { supportsSubtitleDelegation: boolean; pendingSubtitleServe: boolean }).supportsSubtitleDelegation = true;
    (home.s as unknown as { pendingSubtitleServe: boolean }).pendingSubtitleServe = true;
    const paused = await home.s.action({ op: "sync" });
    expect(serveSpy).toHaveBeenCalled();
    expect(paused).toMatchObject({ enabled: true, online: false, upgradeRequired: true, mayDispatch: false });
  } finally {
    serveSpy.mockRestore();
  }
});
