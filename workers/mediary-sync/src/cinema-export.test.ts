import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DeviceGrant, ReplicaBlobs, ReplicaStore } from "../../../packages/workflow/src/sync/index.js";
import { device } from "./billing-fixture.js";
import { cinemaFixture, fixtureCode, grant, joinConsent, startConsent, type CinemaFixture, type Portable } from "./cinema-fixture.js";
import { reviewFixture } from "./review-fixture.js";
import { DAY } from "./store.js";

const exec = promisify(execFile);
type Testing = { createMemoryReplicaStore(): ReplicaStore; createMemoryReplicaBlobs(): ReplicaBlobs };
let out: string;
let sync: Portable;
let testing: Testing;
let f: CinemaFixture;

beforeAll(async () => {
  const dir = resolve("node_modules/.cache");
  await mkdir(dir, { recursive: true });
  out = await mkdtemp(join(dir, "phase5-v2-contract-"));
  await writeFile(join(out, ".mediary-core-target"), "isolated v2 contract export\n");
  for (const flags of [[], ["--check"]]) {
    const result = await exec(process.execPath, [resolve("scripts/export-mobile-core.mjs"), "--out", out, ...flags]);
    expect(result.stdout).toContain("AST gate passed");
  }
  const manifest = JSON.parse(await readFile(join(out, "BUILD_INFO.json"), "utf8"));
  expect(manifest.portableBytes).toBeGreaterThan(0);
  expect(manifest.portableBytes).toBeLessThan(600 * 1024);
  for (const name of (await readdir(out)).filter(name => name.endsWith(".js") && name !== "testing.js")) {
    const bytes = await readFile(join(out, name), "utf8");
    expect(/WAFFO_PRIVATE_KEY|LEASE_ED25519_PRIVATE_KEY|OTP_HMAC_KEY|SYNC_KEK|@waffo|deliverOtp|leasePublicKey/.test(bytes)).toBe(false);
  }
  sync = await import(/* @vite-ignore */ pathToFileURL(join(out, "sync.js")).href) as Portable;
  testing = await import(/* @vite-ignore */ pathToFileURL(join(out, "testing.js")).href) as Testing;
  expect(typeof sync.MediarySyncV2Client).toBe("function");
}, 60_000);
afterAll(async () => { if (out) await rm(out, { recursive: true, force: true }); });
beforeEach(async () => { f = await cinemaFixture(sync); });
afterEach(() => f.close());

function replica(session: DeviceGrant, client: InstanceType<Portable["MediarySyncV2Client"]>) {
  const store = testing.createMemoryReplicaStore(), blobs = testing.createMemoryReplicaBlobs();
  const deviceId = session.deviceId;
  const adapter = new sync.EnvelopeReplicaAdapter({ store, blobs, deviceId });
  const wire = client.data(session);
  const cycle = () => sync.runSyncCycle({ client: wire, keys: session.keys, deviceId, adapter, pageSize: 1 });
  return { store, blobs, adapter, wire, cycle, deviceId };
}

describe("emitted sync.js against Worker /v2", () => {
  it.each(["desktop", "nas"] as const)("%s host → email desktop standby, email phone and QR phone → handoff, renewal, deletion", async kind => {
    const h = await f.cinema(kind, false);
    const parent = replica(h.session, h.client);
    expect(h.installation.privateKey.extractable).toBe(false);
    expect(h.session.keys).not.toHaveProperty("authToken");
    expect(sync.checkDeviceLease(h.session.verifiedLease, h.session.anchor,
      { boot: "test", clock: "including-sleep", elapsed: f.clock.now, includesSleep: true }).status).toBe("allow");
    const author = { store: parent.store, nowMs: f.clock.now, deviceId: parent.deviceId };
    const subtitle = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n巡影\n");
    const sha256 = await sync.sha256Hex(subtitle);
    await parent.blobs.put(sha256, subtitle);
    await sync.authorReplicaRecord({ ...author, coll: "title", logicalKey: "movie:42",
      payload: { title: "Fixture", fileId: "987654321234567891" } });
    await sync.authorReplicaRecord({ ...author, coll: "subtitle", logicalKey: "subtitle", payload: { sha256 } });
    expect((await parent.cycle()).pushed).toBe(2);
    const d = await f.app(), owner = await d.login();
    await expect(d.client.join(owner, joinConsent)).rejects.toMatchObject({ status: 409 });
    await h.client.ready(h.session);
    const desktop = await d.client.join(owner, joinConsent);
    expect(desktop.role).toBe("viewer");
    f.sql.prepare("UPDATE device_slots SET standby=1,session_hash=NULL,session_until=NULL,session_role=NULL WHERE slot=?").run(desktop.slot);
    const standby = grant(await d.client.refresh(desktop));
    expect(standby.role).toBe("standby");
    const p = await f.app("mobile"), user = await p.login();
    const phone = await p.client.join(user, joinConsent);
    const scan = await f.app("mobile");
    const viewer = await scan.client.redeem((await h.client.quickLogin(h.session)).ticket);
    expect((await scan.client.devices(viewer)).devices).toHaveLength(4);
    const mobile = replica(phone, p.client);
    expect((await mobile.cycle()).pulled).toBe(2);
    expect((await mobile.adapter.getLocalRecord("title", "movie:42"))?.envelope.payload?.fileId).toBe("987654321234567891");
    expect(await mobile.blobs.read(sha256)).toEqual(subtitle);
    const progress = await sync.authorPlaybackProgress({ store: mobile.store, personal: true, deviceId: phone.deviceId,
      nowMs: f.clock.now, mediaType: "movie", seasonNumber: 1, episodeNumber: 1, tmdbId: 42, intent: "checkpoint",
      positionSeconds: 420, durationSeconds: 9000 });
    expect((await mobile.cycle()).pushed).toBe(1);
    await parent.cycle();
    expect((await parent.adapter.getLocalRecord("progress", progress!.envelope.logicalKey))?.envelope.payload?.positionTicks)
      .toBe("4200000000");
    const task = await sync.cinemaRequest(viewer, {
      driveKey: "115:owner", op: "track_movie", mediaType: "movie", title: "Fixture", tmdbId: 42,
    }, f.clock.now);
    expect((await scan.client.data(viewer).request(task)).ok).toBe(true);
    await expect(scan.client.data(viewer).pushBatch([task])).rejects.toMatchObject({ status: 403 });
    const lease = (g: DeviceGrant, client: typeof h.client) => sync.tryAcquireOrRenewLease({
      keys: g.keys, client: client.data(g), deviceId: g.deviceId, purpose: "patrol", ttlMs: 60_000 });
    expect((await lease(h.session, h.client))?.payload.holderDeviceId).toBe(h.session.deviceId);
    for (const [g, client] of [[phone, p.client], [standby, d.client], [viewer, scan.client]] as const) {
      await expect(lease(g, client)).rejects.toMatchObject({ status: 403 });
      // Owner-verified desktop standby may upload a new blob (§2.3) but never overwrite or delete.
      if (g === standby) {
        const existingBlobId = await sync.deriveBlobId(g.keys.kId, sha256);
        await expect(client.data(g).putBlob(existingBlobId, subtitle)).rejects.toMatchObject({ status: 403 });
        await expect(client.data(g).deleteBlob(existingBlobId)).rejects.toMatchObject({ status: 403 });
      } else {
        await expect(client.data(g).putBlob(sync.installationNonce(), subtitle)).rejects.toMatchObject({ status: 403 });
      }
    }
    const intent = await d.intent("switch_host", owner);
    const next = await d.client.switchHost(owner, intent, standby, { prepared: true });
    expect(next.role).toBe("host");
    await expect(parent.wire.changes()).rejects.toMatchObject({ status: kind === "nas" ? 403 : 409 });
    if (kind === "nas") await expect(h.client.refresh(h.session)).rejects.toMatchObject({ status: 403 });
    else expect(grant(await h.client.refresh(h.session)).role).toBe("viewer");
    const continued = grant(await p.client.refresh(phone));
    expect(continued.hostEpoch).toBe(next.hostEpoch);
    f.refund();
    await expect(p.client.data(continued).changes()).rejects.toMatchObject({ status: 402 });
    expect(await p.client.refresh(continued)).toMatchObject({ accountState: "expired" });
    f.pay("renew");
    const resumed = grant(await p.client.refresh(continued));
    expect(resumed.slot).toBe(phone.slot);
    expect(resumed.role).toBe("viewer");
    expect((await p.client.data(resumed).changes()).changes.length).toBeGreaterThanOrEqual(4);
    f.advance();
    const confirm = await p.client.sendOtp("delete_account", user);
    const deletion = await p.client.verifyOtp("delete_account", confirm, fixtureCode(f), user);
    const accepted = await p.client.deleteAccount(user, deletion);
    await f.flush();
    expect((await p.client.deletionStatus(accepted.receipt)).state).toBe("done");
    expect(f.bucket.objects.size).toBe(0);
    expect(f.count("v2_members")).toBe(0);
    await expect(d.client.data(next).changes()).rejects.toMatchObject({ status: 401 });
    expect(f.routes.every(route => route.includes(" /v2/"))).toBe(true);
  });

  it("desktop QR viewer can exit at expiry, portal remains control-only, wipe leaves time for a fresh start", async () => {
    const h = await f.cinema();
    const d = await f.app();
    const viewer = await d.client.redeem((await h.client.quickLogin(h.session)).ticket);
    expect(viewer.role).toBe("viewer");
    f.advance();
    const web = await device(f, "portal");
    const s = await web.login();
    expect((await f.callV2("POST", "cinema/start", startConsent, web.headers(s))).status).toBe(403);
    expect((await f.callV2("GET", "devices", undefined, web.headers(s))).status).toBe(403);
    expect(await (await web.me(s)).json()).not.toHaveProperty("masterKey");
    f.refund();
    await d.client.remove(viewer, viewer.slot);
    const proof = await h.intent("wipe_cinema", h.account);
    await h.client.wipe(h.account, proof, h.session.incarnation, true);
    await f.flush();
    expect(f.count("sync_accounts")).toBe(1);
    expect(f.count("vaults")).toBe(0);
    f.pay("fresh");
    const fresh = grant(await h.client.start(await h.login(), startConsent));
    expect(fresh.vaultId !== h.session.vaultId && fresh.incarnation !== h.session.incarnation).toBe(true);
  });

  it("iOS and Android review viewers have separate scopes and never share authorization with an ordinary installation", async () => {
    const r = await reviewFixture(f);
    try {
      const normal = await f.cinema();
      const install = await sync.createInstallationProof();
      const app = await f.app("mobile", { installation: install });
      const account = await app.login();
      const m = { ...app, account, grant: await app.client.join(account, joinConsent) };
      const apple = await r.apple.login(install), play = await r.play.login(install);
      const parties = [m, apple, play];
      let denied = 0;
      for (const source of parties) {
        expect((await source.client.data(source.grant).changes()).device).toBe("live");
        for (const target of parties) if (target !== source) {
          await expect(source.client.data(target.grant).changes()).rejects.toMatchObject({ status: 401 });
          await expect(source.client.me(target.account)).rejects.toMatchObject({ status: 401 });
          await expect(source.client.refresh(target.grant)).rejects.toMatchObject({ status: 401 });
          denied += 3;
        }
      }
      expect(denied).toBe(18);
      f.clock.now = r.until;
      await expect(apple.client.refresh(apple.grant)).rejects.toMatchObject({ status: 403 });
      f.advance(2 * DAY);
      expect(grant(await play.client.refresh(play.grant)).role).toBe("viewer");
      expect(grant(await normal.client.refresh(normal.session)).role).toBe("host");
    } finally { r.close(); }
  });
});
