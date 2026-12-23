import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMemoryReplicaBlobs, createMemoryReplicaStore } from "../../../packages/workflow/src/mobile-testing/index.js";
import type { DeviceGrant, SyncCollection } from "../../../packages/workflow/src/sync/index.js";
import { cinemaFixture, grant, joinConsent, type CinemaFixture } from "./cinema-fixture.js";
import { DAY, MINUTE, WRITE_LIMIT } from "./store.js";
import worker from "./index.js";
import { origin } from "./billing-fixture.js";

let f: CinemaFixture;
beforeEach(async () => { f = await cinemaFixture(); });
afterEach(() => f.close());

const movie = { mediaType: "movie", tmdbId: 54, seasonNumber: 1, episodeNumber: 1 } as const;
const order = { mediaType: "movie", tmdbId: 54, title: "Fixture", op: "track_movie", driveKey: "115:one" } as const;
const progress = () => f.sync.planProgress({ ...movie, positionSeconds: 61, durationSeconds: 1000,
  intent: "checkpoint", nowMs: f.clock.now }, "unused", null)!;

function record(g: DeviceGrant, coll: SyncCollection, logicalKey: string, payload: unknown, rev = 0, author = g.slot) {
  return f.sync.cinemaRecord(g.keys, coll, { logicalKey, deviceId: author, hlc: f.sync.advanceHlcLocal(null, f.clock.now, author),
    payload, deleted: payload === null }, rev);
}

async function movieBlob(g: DeviceGrant) {
  const bytes = new TextEncoder().encode("fixture subtitle");
  const id = await f.sync.deriveBlobId(g.keys.kId, await f.sync.sha256Hex(bytes));
  return { id, bytes, wire: await f.sync.sealSyncBlob(g.keys, id, bytes) };
}

async function twoDevices() {
  const h = await f.cinema(), viewer = await f.app("mobile");
  const guest = await viewer.client.redeem((await h.client.quickLogin(h.session)).ticket);
  return { h, viewer, guest, host: h.client.data(h.session), phone: viewer.client.data(guest) };
}

it("runs host initialization, encrypted CAS, conflicts, tombstones, paging, status, and zero-sequence presence", async () => {
  const h = await f.cinema("nas", false), g = h.session, data = h.client.data(g);
  const first = await record(g, "title", "movie:54", { title: "Never plaintext in storage" });
  expect(await data.pushBatch([first])).toMatchObject({ results: [{ ok: true, seq: 1, rev: 1 }] });
  const conflict = await data.putRecord(first.coll, first.ek, first);
  expect(conflict).toMatchObject({ ok: false, conflict: { rev: 1, ct: first.ct } });
  expect((await data.status()).nextSeq).toBe(1);
  const second = await record(g, "drive", "115:one", { provider: "115", providerUid: "one", label: "vault" });
  expect(await data.putRecord(second.coll, second.ek, second)).toMatchObject({ ok: true, seq: 2, rev: 1 });
  const page = await data.changes(0, 1);
  expect(page).toMatchObject({ hasMore: true, nextSeq: 1, device: "live", changes: [{ ct: first.ct }] });
  expect(await data.changes(page.nextSeq, 1)).toMatchObject({ hasMore: false, nextSeq: 2, changes: [{ ct: second.ct }] });
  const tombstone = await record(g, "title", "movie:54", null, 1);
  expect(await data.deleteRecord("title", first.ek, tombstone)).toMatchObject({ ok: true, seq: 3, rev: 2 });
  const tail = await data.changes(2);
  expect(await f.sync.openSyncRecord(g.keys, tail.changes[0]!)).toMatchObject({ logicalKey: "movie:54", deleted: true });
  expect(JSON.stringify(f.snapshot())).not.toContain("Never plaintext in storage");
  f.advance(MINUTE - 1);
  expect((await data.changes(3)).devices![0]!.lastSeenAt).toBe(f.clock.now - MINUTE + 1);
  f.advance(1);
  expect((await data.changes(3)).devices![0]!.lastSeenAt).toBe(f.clock.now);
  expect((await data.status()).nextSeq).toBe(3);
});

it("allows authenticated personal progress and preferences, and an immutable separate acquisition request", async () => {
  const { guest, phone, h, host } = await twoDevices();
  const key = f.sync.cinemaProgressKey(guest.slot, movie);
  const edit = await record(guest, "progress", key, progress());
  const pref = await record(guest, "setting", f.sync.cinemaPreferenceKey(guest.slot, "preferred_language"), { value: "日本語" });
  expect(await phone.pushBatch([edit, pref])).toMatchObject({ results: [{ ok: true }, { ok: true }] });
  const intent = await f.sync.cinemaRequest(guest, order, f.clock.now);
  expect(await phone.request(intent)).toMatchObject({ ok: true, rev: 1 });
  expect(await phone.request(intent)).toMatchObject({ ok: false, conflict: { rev: 1 } });
  const items = (await host.changes()).changes;
  expect(items).toHaveLength(3);
  expect((await f.sync.openSyncRecord(h.session.keys, items[0]!)).payload).toEqual(progress());
  expect((await f.sync.openSyncRecord(h.session.keys, items[2]!)).payload).toMatchObject({
    kind: "request", order, requestedBy: guest.slot, hostEpoch: 1 });
  const remove = await record(guest, "progress", key, null, 1);
  expect(await phone.deleteRecord(edit.coll, edit.ek, remove)).toMatchObject({ ok: true, rev: 2 });
  expect(JSON.stringify(f.snapshot())).not.toContain("日本語");
});

it.each(["viewer", "standby"] as const)("checks the decrypted %s batch before CAS, including foreign identities and hidden fields", async role => {
  const h = await f.cinema();
  const d = await f.app();
  let guest = await d.client.join(await d.login(), joinConsent);
  if (role === "standby") {
    f.sql.prepare("UPDATE device_slots SET standby=1,session_hash=NULL,session_role=NULL,session_until=NULL WHERE slot=?").run(guest.slot);
    guest = grant(await d.client.refresh(guest));
  }
  expect(guest.role).toBe(role);
  const client = d.client.data(guest), me = guest.slot, other = h.session.slot;
  const key = f.sync.cinemaProgressKey(me, movie);
  const valid = await record(guest, "progress", key, progress());
  const setting = f.sync.cinemaPreferenceKey(me, "quality_preference");
  const good = await record(guest, "setting", setting, { value: "high" });
  const prior = f.snapshot();
  const invalid = [
    await record(guest, "progress", f.sync.cinemaProgressKey(other, movie), progress()),
    await record(guest, "progress", key, { ...progress(), tmdbId: 99 }),
    await record(guest, "progress", key, { ...progress(), outcome: "done" }),
    await record(guest, "progress", key, progress(), 0, other),
    { ...await record(guest, "progress", key, progress(), 0, other), device: me },
    { ...valid, ek: f.sync.installationNonce() },
    { ...valid, hlc: f.sync.advanceHlcLocal(valid.hlc, f.clock.now, me) },
    { ...valid, expectedRev: 2 }, { ...valid, ct: "eA" },
    await record(guest, "setting", "drive_order", { value: "[]" }),
    await record(guest, "setting", f.sync.cinemaPreferenceKey(other, "preferred_language"), { value: "English" }),
    await record(guest, "setting", "cue:mobile:llm_v1", { value: "forbidden" }),
    await record(guest, "lease", "patrol", { holderDeviceId: me, expiresAt: f.clock.now + DAY }),
    await record(guest, "lease", "cinema:v1", { hostId: me }),
    await record(guest, "lease", "acquire:115:one:movie:54", { state: "done" }),
    await record(guest, "connector_secret", "private", { token: "fixture" }),
    await record(guest, "drive", "115:one", { provider: "115", credential: "fixture" }, 1),
    await record(guest, "workspace", "SOUL.md", { path: "SOUL.md" }, 1),
    await record(guest, "title", "movie:54", { title: "other" }, 1),
    await record(guest, "progress", f.sync.cinemaProgressKey(other, movie), null),
    await f.sync.cinemaRequest(guest, order, f.clock.now),
  ];
  for (const item of invalid) {
    await expect(client.pushBatch([good, item])).rejects.toMatchObject({ status: 403 });
    await expect(client.putRecord(item.coll, item.ek, item)).rejects.toMatchObject({ status: 403 });
  }
  const version = { hlc: valid.hlc, deviceId: other, payload: progress(), deleted: false };
  const evidence = await f.sync.cinemaRecord(guest.keys, "progress", { ...version, logicalKey: key, deviceId: me,
    mergeState: [version, { ...version, deviceId: me }] });
  await expect(client.pushBatch([evidence])).rejects.toMatchObject({ status: 403 });
  await expect(client.pushBatch([await record(guest, "setting", setting, { value: "medium", credentials: {} })]))
    .rejects.toMatchObject({ status: 403 });
  const requestId = f.sync.installationNonce();
  const payload = { v: 1, kind: "request", requestId, requestedBy: me, hostEpoch: guest.hostEpoch, order };
  for (const bad of [{ ...payload, state: "done" }, { ...payload, requestedBy: other }, { ...payload, hostEpoch: 45 },
    { ...payload, order: { ...order, op: "patrol" } }, { ...payload, order: { ...order, claimNonce: "no" } }]) {
    await expect(client.request(await record(guest, "lease", f.sync.cinemaRequestKey(me, requestId), bad)))
      .rejects.toMatchObject({ status: 403 });
  }
  expect(f.snapshot()).toEqual(prior);
  expect((await client.pushBatch([valid, good])).results.map(r => r.ok)).toEqual([true, true]);
});

it("serves encrypted R2 objects only under the current device grant and reserves mutation to the host", async () => {
  const { h, host, phone } = await twoDevices();
  const { id, bytes, wire } = await movieBlob(h.session);
  expect(await phone.headBlob(id)).toBe(false);
  expect((await host.putBlob(id, wire)).sizeBytes).toBe(wire.length);
  expect(await phone.headBlob(id)).toBe(true);
  expect(await f.sync.openSyncBlob(h.session.keys, id, await phone.getBlob(id))).toEqual(bytes);
  const calls = f.bucket.calls;
  await expect(phone.putBlob(id, wire)).rejects.toMatchObject({ status: 403 });
  await expect(phone.deleteBlob(id)).rejects.toMatchObject({ status: 403 });
  expect(f.bucket.calls).toBe(calls);
  expect((await host.deleteBlob(id)).deleted).toBe(true);
  expect(await phone.headBlob(id)).toBe(false);
  expect(f.count("vault_locks")).toBe(0);
  expect((await host.status()).blobBytes).toBe(0);
});

it.each(["forged", "stale-generation", "stale-epoch", "expired", "evicted", "wiping", "unready", "hostless", "session-end"] as const)(
  "denies all ten data operations before conflicts, cursors, HEAD, R2 or accounting for %s", async state => {
    const { h, host, guest, viewer } = await twoDevices();
    const { id, wire } = await movieBlob(h.session);
    await host.putBlob(id, wire);
    const write = await record(h.session, "title", "movie:54", { title: "Fixture" });
    await host.pushBatch([write]);
    f.advance(MINUTE);
    const copy = { ...(state === "evicted" || state === "unready" ? guest : h.session) };
    const client = copy.slot === guest.slot ? viewer.client : h.client;
    const status = { forged: 401, "stale-generation": 409, "stale-epoch": 409, expired: 402, evicted: 403,
      wiping: 409, unready: 409, hostless: 409, "session-end": 401 }[state];
    switch (state) {
      case "forged": copy.deviceSessionToken = f.sync.installationNonce(); break;
      case "stale-generation": copy.incarnation = "old"; break;
      case "stale-epoch": copy.hostEpoch++; break;
      case "expired": f.refund(); break;
      case "session-end": f.advance(DAY); break;
      case "evicted": await h.client.remove(h.account, guest.slot); f.refund(); break;
      case "unready": f.sql.exec("UPDATE vaults SET ready_at=NULL"); break;
      case "wiping": f.sql.exec("UPDATE vaults SET wiping=1"); break;
      case "hostless": f.sql.exec("UPDATE vaults SET owner_slot=NULL,host_epoch=host_epoch+1"); break;
    }
    const data = client.data(copy);
    const snapshot = f.snapshot(), calls = f.bucket.calls;
    const operations: Record<string, () => Promise<unknown>> = {
      status: () => data.status(), changes: () => data.changes(0), batch: () => data.pushBatch([write]),
      put: () => data.putRecord(write.coll, write.ek, write), delete: () => data.deleteRecord(write.coll, write.ek, write),
      head: () => data.headBlob(id), get: () => data.getBlob(id), upload: () => data.putBlob(id, wire),
      remove: () => data.deleteBlob(id), request: () => data.request(write),
    };
    for (const [name, op] of Object.entries(operations)) {
      const expected = state === "unready" && ["upload", "remove"].includes(name) ? 403 : status;
      await expect(op(), name).rejects.toMatchObject({ status: expected });
    }
    expect(f.snapshot()).toEqual(snapshot);
    expect(f.bucket.calls).toBe(calls);
  });

it("expires at equality, returns only management state, and renews only on new installation proof", async () => {
  const { h, guest, viewer } = await twoDevices();
  f.advance(MINUTE);
  const third = await f.app("mobile");
  await expect(third.client.refresh(guest)).rejects.toMatchObject({ status: 401 });
  await expect(third.client.devices(guest)).rejects.toMatchObject({ status: 401 });
  f.refund();
  const before = f.snapshot();
  const expired = await viewer.client.refresh(guest);
  expect(expired).toMatchObject({ accountState: "expired" });
  for (const name of ["masterKey", "lease", "deviceSessionToken"]) expect(expired).not.toHaveProperty(name);
  expect((await viewer.client.devices(guest)).devices).toHaveLength(2);
  expect(f.snapshot()).toEqual(before);
  f.pay("renewal");
  await expect(viewer.client.data(guest).changes()).rejects.toMatchObject({ status: 401 });
  const refreshed = grant(await viewer.client.refresh(guest));
  expect(refreshed.role).toBe("viewer");
  expect(refreshed.slot).toBe(guest.slot);
  expect(refreshed.deviceSessionToken !== guest.deviceSessionToken).toBe(true);
  expect((await viewer.client.data(refreshed).changes()).device).toBe("live");
  f.refund("renewal");
  expect(await viewer.client.remove(refreshed, refreshed.slot)).toMatchObject({ evicted: true });
  f.pay("third");
  await expect(viewer.client.refresh(refreshed)).rejects.toMatchObject({ status: 403 });
  expect(grant(await h.client.refresh(h.session)).role).toBe("host");
});

it("binds client proof to the verb, body, cursor and single-use challenge, with no legacy fallback", async () => {
  const h = await f.cinema();
  let saved: Request | undefined;
  const w = await f.app("desktop", { installation: h.installation, transport: async (url, init) => {
    if (String(url).includes("/changes?")) saved = new Request(url, init);
    return f.transport(url, init);
  } });
  await w.client.data(h.session).changes();
  if (!saved) throw new Error("Missing fixture request");
  const before = f.snapshot();
  expect((await worker.fetch(saved.clone(), f.env, f.ctx)).status).toBe(401);
  const changed = new Request(origin + "/v2/changes?since=1", { headers: saved.headers });
  expect((await worker.fetch(changed, f.env, f.ctx)).status).toBe(401);
  const forged = new Request(origin + "/v2/records:batch", { headers: saved.headers, method: "POST", body: "{}" });
  expect((await worker.fetch(forged, f.env, f.ctx)).status).toBe(401);
  const edited = await f.app("desktop", { installation: h.installation, transport: (url, init) =>
    f.transport(url, String(url).endsWith("records:batch") ? { ...init, body: '{"items":[]}' } : init) });
  await expect(edited.client.data(h.session).pushBatch([await record(h.session, "title", "a", {})])).rejects.toMatchObject({ status: 401 });
  expect(f.snapshot()).toEqual(before);
  expect(f.routes.every(route => route.includes(" /v2/"))).toBe(true);
});

it("rolls back stale data races and enforces quota with Retry-After before committing any record", async () => {
  const h = await f.cinema(), data = h.client.data(h.session);
  const edit = await record(h.session, "title", "a", {});
  f.sql.prepare("INSERT INTO rate_limits VALUES(?,?,?)").run(h.session.vaultId, Math.floor(f.clock.now / MINUTE), WRITE_LIMIT);
  const before = f.snapshot();
  await expect(data.pushBatch([edit])).rejects.toMatchObject({ status: 429, retryAfter: "60" });
  expect(f.snapshot()).toEqual(before);
  f.advance(MINUTE);
  const raw = f.db.batch.bind(f.db);
  let calls = 0;
  vi.spyOn(f.db, "batch").mockImplementation(async statements => {
    if (++calls === 1) f.sql.prepare("UPDATE sync_accounts SET expires_at=?").run(f.clock.now);
    return raw(statements);
  });
  await expect(data.pushBatch([edit])).rejects.toMatchObject({ status: 402 });
  expect(f.count("records")).toBe(0);
  expect(f.count("rate_limits")).toBe(1);
});

it.each(["get", "head", "put"] as const)("rechecks authority during R2 %s and releases the lock on expiry", async op => {
  const h = await f.cinema(), g = h.session, data = h.client.data(g);
  const { id, wire } = await movieBlob(g);
  if (op !== "put") await data.putBlob(id, wire);
  const expire = () => { f.sql.prepare("UPDATE sync_accounts SET expires_at=?").run(f.clock.now); };
  if (op === "put") {
    const put = f.bucket.put.bind(f.bucket);
    vi.spyOn(f.bucket, "put").mockImplementation(async (key, bytes) => { await put(key, bytes); expire(); });
  } else if (op === "get") {
    const get = f.bucket.get.bind(f.bucket);
    vi.spyOn(f.bucket, "get").mockImplementation(async key => { const object = await get(key); expire(); return object; });
  } else {
    const head = f.bucket.head.bind(f.bucket);
    vi.spyOn(f.bucket, "head").mockImplementation(async key => { const obj = await head(key); expire(); return obj; });
  }
  await expect(op === "put" ? data.putBlob(id, wire) : op === "get" ? data.getBlob(id) : data.headBlob(id))
    .rejects.toMatchObject({ status: 402 });
  if (op === "put") {
    expect(f.bucket.objects.size).toBe(0);
    expect(f.count("blobs")).toBe(0);
  }
  expect(f.count("vault_locks")).toBe(0);
});

it("denies every v1 resource and refuses to consume a planted legacy invite even with a matching legacy verifier", async () => {
  const h = await f.cinema(), g = h.session;
  const token = f.sync.installationNonce();
  f.sql.prepare("UPDATE vaults SET auth_hash=?").run(await f.sync.sha256Hex(token));
  const secret = "a".repeat(64);
  f.sql.prepare("INSERT INTO cinema_links VALUES(?,?, 'never returned',?)").run(g.vaultId, secret, f.clock.now + MINUTE);
  const before = f.snapshot(), calls = f.bucket.calls, id = f.sync.installationNonce();
  for (const [method, path] of [["GET", "/status"], ["GET", "/changes"], ["GET", "/devices"], ["PUT", "/devices/" + id],
    ["DELETE", "/devices/" + id], ["POST", "/links"], ["POST", "/handoff"], ["POST", "/records:batch"],
    ["PUT", "/records/title/" + id], ["DELETE", "/records/title/" + id], ["GET", "/blobs/" + id],
    ["HEAD", "/blobs/" + id], ["PUT", "/blobs/" + id], ["DELETE", "/blobs/" + id], ["DELETE", ""]] as const) {
    const req = new Request(origin + "/v1/vaults/" + g.vaultId + path, {
      method, headers: { Authorization: "Bearer " + token, "X-Mediary-Device": g.slot },
    });
    expect((await worker.fetch(req, f.env, f.ctx)).status, method + " " + path.split("/")[1]).toBe(path === "/links" ? 404 : 401);
  }
  const collect = await worker.fetch(new Request(origin + "/v1/links/collect", {
    method: "POST", body: JSON.stringify({ id: secret }),
  }), f.env, f.ctx);
  expect(collect.status).toBe(404);
  expect(await collect.json()).toEqual({ error: "not_found" });
  expect(f.count("cinema_links")).toBe(1);
  expect(f.snapshot()).toEqual(before);
  expect(f.bucket.calls).toBe(calls);
});

it("requires an installation before reading any protected S3 route, and masks D1 failures", async () => {
  const slot = f.sync.installationNonce();
  const endpoints = [
    ["POST", "cinema/start"], ["POST", "cinema/ready"], ["POST", "devices/join"], ["POST", "devices/refresh"],
    ["GET", "devices"], ["DELETE", "devices/" + slot], ["POST", "host/switch"], ["DELETE", "cinema/data"],
    ["POST", "quick-logins"], ["DELETE", "quick-logins"], ["POST", "quick-logins/redeem"], ["GET", "status"],
    ["GET", "changes"], ["POST", "records:batch"], ["PUT", "records/title/" + slot], ["DELETE", "records/title/" + slot],
    ["GET", "blobs/" + slot], ["HEAD", "blobs/" + slot], ["PUT", "blobs/" + slot], ["DELETE", "blobs/" + slot],
    ["POST", "requests"], ["POST", "devices/challenge"],
  ] as const;
  for (const [method, path] of endpoints) {
    const r = await f.callV2(method, path);
    expect(r.status, method + " " + path.split("/")[0]).toBe(401);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Mediary-Sync-Error")).toBe("unauthorized");
    if (method === "HEAD") expect(r.body).toBeNull();
    else expect(await r.json()).toEqual({ error: "unauthorized" });
  }
  expect(f.count("otp_window")).toBe(0);
  const h = await f.cinema();
  const initial = f.snapshot();
  const db = f.env.DB;
  f.env.DB = { prepare() { throw new Error("private bindings"); }, batch: db.batch.bind(db) };
  await expect(h.client.data(h.session).changes()).rejects.toMatchObject({ status: 503, code: "unavailable" });
  f.env.DB = db;
  expect(f.snapshot()).toEqual(initial);
  delete f.env.MEDIARY_SYNC_ENV;
  expect((await f.callV2("POST", "cinema/start")).status).toBe(503);
});

it("revokes the installation on logout, denies other viewers without a host and permits only an explicit takeover", async () => {
  const { h, guest, viewer } = await twoDevices();
  const d = await f.app();
  const s = await d.login();
  const qr = await h.client.quickLogin(h.session);
  await h.client.logout(h.account);
  await expect(h.client.refresh(h.session)).rejects.toMatchObject({ status: 403 });
  await expect(viewer.client.data(guest).changes()).rejects.toMatchObject({ status: 409 });
  expect(await viewer.client.refresh(guest)).toMatchObject({ accountState: "needs_host" });
  const snapshot = (await d.client.me(s)).cinema!;
  expect(snapshot.ownerSlot).toBeNull();
  const intent = await d.intent("switch_host", s);
  const next = await d.client.switchHost(s, intent, snapshot, { prepared: true });
  expect(next.role).toBe("host");
  expect(grant(await viewer.client.refresh(guest)).role).toBe("viewer");
  await expect((await f.app("mobile")).client.redeem(qr.ticket)).rejects.toMatchObject({ status: 410 });
});

it("cannot let a superseded sensitive challenge authorize a later wipe", async () => {
  const h = await f.cinema();
  const intent = await h.intent("wipe_cinema", h.account);
  f.advance();
  await h.client.sendOtp("wipe_cinema", h.account);
  await expect(h.client.wipe(h.account, intent, h.session.incarnation, true)).rejects.toMatchObject({ status: 410 });
  expect(f.count("erase_jobs")).toBe(0);
  expect(f.count("v2_members")).toBe(1);
});

it("does not treat a lost R2 index commit response as permission to remove committed ciphertext", async () => {
  const h = await f.cinema(), data = h.client.data(h.session);
  const { id, bytes, wire } = await movieBlob(h.session);
  const raw = f.db.batch.bind(f.db);
  let injected = false;
  vi.spyOn(f.db, "batch").mockImplementation(async statements => {
    const result = await raw(statements);
    if (!injected && f.count("blobs") === 1) {
      injected = true;
      throw new Error("response interrupted");
    }
    return result;
  });
  await expect(data.putBlob(id, wire)).rejects.toMatchObject({ status: 503 });
  expect(injected).toBe(true);
  expect(f.count("vault_locks")).toBe(0);
  expect(f.count("blobs")).toBe(1);
  expect(f.bucket.objects.size).toBe(1);
  expect((await data.putBlob(id, wire)).sizeBytes).toBe(wire.length);
  expect(await f.sync.openSyncBlob(h.session.keys, id, await data.getBlob(id))).toEqual(bytes);
});

it("strips single-device mergeState on viewer progress conflicts and converges on /v2/records:batch without 403", async () => {
  const { guest, phone } = await twoDevices();
  const key = f.sync.cinemaProgressKey(guest.slot, movie);
  const remotePayload = f.sync.planProgress({ ...movie, positionSeconds: 100, durationSeconds: 1000,
    intent: "checkpoint", nowMs: f.clock.now }, "unused", null)!;
  const remoteHlc = f.sync.advanceHlcLocal(null, f.clock.now, guest.slot);
  const remoteWrite = await f.sync.cinemaRecord(guest.keys, "progress", {
    logicalKey: key, deviceId: guest.slot, hlc: remoteHlc, deleted: false, payload: remotePayload,
  });
  expect((await phone.pushBatch([remoteWrite])).results[0]).toMatchObject({ ok: true, rev: 1 });

  const store = createMemoryReplicaStore();
  const blobs = createMemoryReplicaBlobs();
  const adapter = new f.sync.EnvelopeReplicaAdapter({ store, blobs, deviceId: guest.slot });
  const localTime = f.clock.now + 500;
  const localPayload = f.sync.planProgress({ ...movie, positionSeconds: 400, durationSeconds: 1000,
    intent: "checkpoint", nowMs: localTime }, "unused", null)!;
  // Seed a local edit with remoteRev=0 to force a CAS conflict on pushBatch.
  await f.sync.authorReplicaRecord({ store, coll: "progress", logicalKey: key,
    payload: localPayload, deviceId: guest.slot, nowMs: localTime });

  const result = await f.sync.runSyncCycle({ client: phone, keys: guest.keys, deviceId: guest.slot, adapter });
  expect(result.remainingConflicts).toBe(0);
  expect(result.pushed).toBe(1);
  const settled = await adapter.getLocalRecord("progress", key);
  expect(settled?.envelope.mergeState).toBeUndefined();
  expect(settled?.envelope.payload).toMatchObject({ positionTicks: "4000000000" });
  expect(settled?.remoteRev).toBe(2);
  expect(settled?.localHash).toBe(settled?.pushedHash);

  // If resetAt exceeds the winning version's HLC within a single-device mergeState,
  // bump hlc so Worker accepts the compacted envelope.
  const store2 = createMemoryReplicaStore();
  const adapter2 = new f.sync.EnvelopeReplicaAdapter({ store: store2, blobs: createMemoryReplicaBlobs(), deviceId: guest.slot });
  const futureReset = f.sync.advanceHlcLocal(remoteHlc, localTime + 10_000, "other-device");
  const earlierLocal = f.sync.advanceHlcLocal(remoteHlc, localTime + 1_000, guest.slot);
  // Make the local version incomparable (smaller durationTicks than rev 2's 10000000000,
  // higher HLC + resetAt) so mergeSyncEnvelope emits a 2-version single-device mergeState.
  const localWithFutureReset = { ...localPayload, durationTicks: "5000000000", positionTicks: "1000000000", resetAt: futureReset };
  const localEnv = { logicalKey: key, deviceId: guest.slot, hlc: earlierLocal, deleted: false, payload: localWithFutureReset };
  const localHash2 = await f.sync.hashSyncEnvelope(localEnv);
  await adapter2.applyRemoteBatch({
    records: [{ coll: "progress", envelope: localEnv, remoteRev: 0, localHash: localHash2, pushedHash: null, expectedLocalHash: null }],
    blobs: [], workspaceConflicts: [], checkpoint: { cursor: 0, hlc: null, incarnation: guest.incarnation },
  });
  const result2 = await f.sync.runSyncCycle({ client: phone, keys: guest.keys, deviceId: guest.slot, adapter: adapter2 });
  expect(result2.remainingConflicts).toBe(0);
  expect(result2.pushed).toBe(1);
  const settled2 = await adapter2.getLocalRecord("progress", key);
  expect(settled2?.envelope.mergeState).toBeUndefined();
  expect(settled2!.envelope.hlc >= futureReset).toBe(true);
  expect(settled2!.envelope.hlc.endsWith("-" + f.sync.deviceShortId(guest.slot))).toBe(true);

  // Foreign-device mergeState must remain intact (not stripped).
  const foreignStore = createMemoryReplicaStore();
  const foreignAdapter = new f.sync.EnvelopeReplicaAdapter({ store: foreignStore, blobs: createMemoryReplicaBlobs(), deviceId: guest.slot });
  const otherId = f.sync.installationNonce();
  const foreignEnv = {
    logicalKey: key, deviceId: otherId, hlc: f.sync.advanceHlcLocal(remoteHlc, localTime + 20_000, otherId),
    deleted: false, payload: { ...localPayload, positionTicks: "6000000000" },
  };
  const foreignHash = await f.sync.hashSyncEnvelope(foreignEnv);
  await foreignAdapter.applyRemoteBatch({
    records: [{ coll: "progress", envelope: foreignEnv, remoteRev: 0, localHash: foreignHash, pushedHash: null, expectedLocalHash: null }],
    blobs: [], workspaceConflicts: [], checkpoint: { cursor: 0, hlc: null, incarnation: guest.incarnation },
  });
  await expect(f.sync.runSyncCycle({ client: phone, keys: guest.keys, deviceId: guest.slot, adapter: foreignAdapter }))
    .rejects.toMatchObject({ status: 403 });
  expect((await foreignAdapter.getLocalRecord("progress", key))?.envelope.mergeState).toHaveLength(2);
});

it("normalizes cinemaRequest fields to the Worker whitelist and rejects invalid requestId client-side", async () => {
  const { guest, phone } = await twoDevices();
  await expect(f.sync.cinemaRequest(guest, order, f.clock.now, "bad-id")).rejects.toThrow(RangeError);
  await expect(f.sync.cinemaRequest(guest, order, f.clock.now, "a".repeat(42))).rejects.toThrow(RangeError);
  const dirtyReplace = {
    op: "replace" as const,
    driveKey: "115:one",
    mediaType: "tv" as const,
    tmdbId: 54,
    title: "  Fixture Show  ",
    seasonNumber: 2,
    existingTitleId: "  title-54  ",
    replaceMessageId: "  msg-1  ",
    episodeTags: [" s02e01 ", "S02E01", "invalid", "s02e02"],
    note: "line1\x00<b>tag</b>\r\n" + "x".repeat(600),
    extraKey: "should-be-dropped",
  };
  const requestId = f.sync.installationNonce();
  const wire = await f.sync.cinemaRequest(guest, dirtyReplace as typeof dirtyReplace & typeof order, f.clock.now, requestId);
  const opened = await f.sync.openSyncRecord(guest.keys, { ...wire, rev: 1 });
  const sentOrder = (opened.payload as { order: Record<string, unknown> }).order;
  expect(sentOrder).not.toHaveProperty("logicalKey");
  expect(sentOrder).not.toHaveProperty("titleKey");
  expect(sentOrder).not.toHaveProperty("target");
  expect(sentOrder).not.toHaveProperty("extraKey");
  expect(sentOrder).toMatchObject({
    op: "replace",
    driveKey: "115:one",
    mediaType: "tv",
    tmdbId: 54,
    title: "Fixture Show",
    seasonNumber: 2,
    existingTitleId: "title-54",
    replaceMessageId: "msg-1",
    episodeTags: ["S02E01", "S02E02"],
  });
  expect(typeof sentOrder.note).toBe("string");
  expect((sentOrder.note as string).length).toBeLessThanOrEqual(500);
  expect(sentOrder.note as string).not.toContain("\x00");
  expect((await phone.request(wire)).ok).toBe(true);

  const seriesOrder = {
    op: "track_series" as const,
    driveKey: "115:one",
    mediaType: "tv" as const,
    tmdbId: 55,
    title: "  Series  ",
    anchorSeasonNumber: 3,
    extra: 1,
  };
  const seriesWire = await f.sync.cinemaRequest(guest, seriesOrder as typeof seriesOrder & typeof order, f.clock.now);
  const openedSeries = await f.sync.openSyncRecord(guest.keys, { ...seriesWire, rev: 1 });
  expect((openedSeries.payload as { order: Record<string, unknown> }).order).toEqual({
    op: "track_series",
    driveKey: "115:one",
    mediaType: "tv",
    tmdbId: 55,
    title: "Series",
    anchorSeasonNumber: 3,
  });
  expect((await phone.request(seriesWire)).ok).toBe(true);
});

it("preserves the four additional Worker error codes on SyncHttpError", async () => {
  const codes = ["invalid_email", "mail_unavailable", "json_required", "too_large"] as const;
  for (const code of codes) {
    expect(f.sync.SYNC_ERROR_CODES).toContain(code);
    const v2 = await f.app("desktop", {
      transport: async () => new Response(JSON.stringify({ error: code }), {
        status: 400, headers: { "X-Mediary-Sync-Error": code },
      }),
    });
    await expect(v2.client.sendOtp("login", "a@example.org")).rejects.toMatchObject({ name: "SyncHttpError", status: 400, code });
  }
});

it("cancels a hung streaming response reader and throws TimeoutError in MediarySyncV2Client.send()", async () => {
  vi.useFakeTimers();
  let cancelled = false;
  try {
    const app = await f.app("desktop", {
      transport: async () => new Response(new ReadableStream<Uint8Array>({
        pull() { return new Promise<void>(() => undefined); },
        cancel() { cancelled = true; },
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    const pending = app.client.sendOtp("login", "a@example.org");
    const assertion = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    expect(cancelled).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("restricts early-return shapes in MediarySyncV2Client.issue() per endpoint", async () => {
  const h = await f.cinema();
  const spoofed = (payload: unknown): typeof fetch => async (url, init) => {
    if (String(url).endsWith("/devices/challenge")) return f.transport(url, init);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const d = await f.app("desktop", { transport: spoofed({ existing: true }) });
  await expect(d.client.join(h.account, joinConsent)).rejects.toThrow("Invalid cinema response");
  await expect(d.client.redeem(f.sync.installationNonce())).rejects.toThrow("Invalid cinema response");
  await expect(d.client.switchHost(h.account, { cinemaIntent: f.sync.installationNonce(), expiresAt: f.clock.now + 1000, purpose: "switch_host" },
    { accountId: h.session.accountId, incarnation: h.session.incarnation, hostEpoch: h.session.hostEpoch, ownerSlot: h.session.ownerSlot, ready: true },
    { prepared: true })).rejects.toThrow("Invalid cinema response");
  await expect(d.client.refresh(h.session)).rejects.toThrow("Invalid cinema response");

  const d2 = await f.app("desktop", { transport: spoofed({ accountState: "expired" }) });
  await expect(d2.client.join(h.account, joinConsent)).rejects.toThrow("Invalid cinema response");
  await expect(d2.client.redeem(f.sync.installationNonce())).rejects.toThrow("Invalid cinema response");
  await expect(d2.client.switchHost(h.account, { cinemaIntent: f.sync.installationNonce(), expiresAt: f.clock.now + 1000, purpose: "switch_host" },
    { accountId: h.session.accountId, incarnation: h.session.incarnation, hostEpoch: h.session.hostEpoch, ownerSlot: h.session.ownerSlot, ready: true },
    { prepared: true })).rejects.toThrow("Invalid cinema response");
  await expect(d2.client.start(h.account, { sharingVersion: 1, library: "local" })).rejects.toThrow("Invalid cinema response");
});

it("permits owner-verified desktop viewers to insert merged new library records and new blobs only", async () => {
  const h = await f.cinema();
  const host = h.client.data(h.session);
  const existingBlob = await movieBlob(h.session);
  await host.putBlob(existingBlob.id, existingBlob.wire);
  const existingTitle = await record(h.session, "title", "movie:54", { title: "Existing" });
  await host.pushBatch([existingTitle]);

  // 1. Owner-verified desktop viewer
  const ownerDesktop = await f.app("desktop");
  const guest = await ownerDesktop.client.join(await ownerDesktop.login(), { sharingVersion: 1, library: "merge" });
  expect(guest.role).toBe("viewer");
  const desktopData = ownerDesktop.client.data(guest);

  // Positive: insert-only non-delete records across the 7 merge collections + valid workspace paths
  const newSubtitleBytes = new TextEncoder().encode("new subtitle for merge");
  const newSubtitleSha = await f.sync.sha256Hex(newSubtitleBytes);
  const newBlobId = await f.sync.deriveBlobId(guest.keys.kId, newSubtitleSha);
  const newBlobWire = await f.sync.sealSyncBlob(guest.keys, newBlobId, newSubtitleBytes);
  expect((await desktopData.putBlob(newBlobId, newBlobWire)).sizeBytes).toBe(newBlobWire.length);

  const inserts = [
    await record(guest, "title", "tv:99", { title: "Merged Show", type: "tv", tmdbId: 99 }),
    await record(guest, "season", "tv:99:s1:115:local", { titleKey: "tv:99", driveKey: "115:local", seasonNumber: 1 }),
    await record(guest, "episode", "tv:99:s1:115:local", { episodes: {} }),
    await record(guest, "copy", "tv:99:s1:115:local:S01E01", { fileIds: ["1"] }),
    await record(guest, "subtitle", `tv:99:s1:S01E01:${newSubtitleSha}`, { sha256: newSubtitleSha }),
    await record(guest, "workspace", "SOUL.md", { path: "SOUL.md", content: "soul", contentHash: await f.sync.sha256Hex("soul") }),
    await record(guest, "workspace", "MEMORY.md", { path: "MEMORY.md", content: "mem", contentHash: await f.sync.sha256Hex("mem") }),
    await record(guest, "workspace", "memories/taste-conflict-12345678.md", {
      path: "memories/taste-conflict-12345678.md", content: "c", contentHash: await f.sync.sha256Hex("c"),
    }),
    await record(guest, "drive", "115:local", { provider: "115", providerUid: "local", credentialEpoch: 0 }),
  ];
  expect((await desktopData.pushBatch(inserts)).results.every(r => r.ok)).toBe(true);

  // Negative: updates (expectedRev > 0), deletes, forbidden collections, invalid workspace keys, blob overwrite/delete
  const other = h.session.slot;
  const deniedRecords = [
    await record(guest, "title", "movie:54", { title: "Overwrite" }, 1),
    await record(guest, "title", "tv:100", null, 0),
    await record(guest, "title", "tv:99", null, 1),
    await record(guest, "drive", "115:local", { provider: "115", providerUid: "local" }, 1),
    await record(guest, "workspace", "memories/../evil.md", { path: "memories/../evil.md" }),
    await record(guest, "workspace", "other.md", { path: "other.md" }),
    await record(guest, "lease", "patrol", { holderDeviceId: guest.slot }),
    await record(guest, "connector", "88545ea6-5491-4a6c-9bd2-56646cc72dc4", { id: "88545ea6-5491-4a6c-9bd2-56646cc72dc4" }),
    await record(guest, "connector_secret", "88545ea6-5491-4a6c-9bd2-56646cc72dc4", { token: "x" }),
    await record(guest, "title", "tv:101", { title: "Spoof" }, 0, other),
    { ...await record(guest, "title", "tv:101", { title: "Spoof" }, 0, other), device: guest.slot },
  ];
  for (const bad of deniedRecords) {
    await expect(desktopData.pushBatch([bad])).rejects.toMatchObject({ status: 403 });
  }
  // Idempotent PUT on an already-indexed healthy blob succeeds as a no-op for merge desktops.
  expect((await desktopData.putBlob(existingBlob.id, existingBlob.wire)).sizeBytes).toBe(existingBlob.wire.length);
  expect((await desktopData.putBlob(newBlobId, newBlobWire)).sizeBytes).toBe(newBlobWire.length);
  // Missing/damaged R2 objects cannot be repaired by non-host merge desktops.
  const newKey = f.sql.prepare("SELECT storage_key FROM blobs WHERE blob_id=?").pluck().get(newBlobId) as string;
  f.bucket.objects.delete(newKey);
  await expect(desktopData.putBlob(newBlobId, newBlobWire)).rejects.toMatchObject({ status: 403 });
  await expect(desktopData.deleteBlob(newBlobId)).rejects.toMatchObject({ status: 403 });
  // Workspace payloads must match logicalKey and SHA-256 contentHash.
  await expect(desktopData.pushBatch([
    await record(guest, "workspace", "SOUL.md", { path: "MEMORY.md", content: "x", contentHash: await f.sync.sha256Hex("x") }),
  ])).rejects.toMatchObject({ status: 403 });
  await expect(desktopData.pushBatch([
    await record(guest, "workspace", "SOUL.md", { path: "SOUL.md", content: "x", contentHash: "bad-hash" }),
  ])).rejects.toMatchObject({ status: 403 });

  // 1b. cloud-only owner desktop cannot insert merge records or blobs until explicitly joining with library: "merge"
  const cloudOnlyDesktop = await f.app("desktop");
  const cloudOnlyGuest = await cloudOnlyDesktop.client.join(await cloudOnlyDesktop.login(), { sharingVersion: 1, library: "cloud-only" });
  const cloudOnlyData = cloudOnlyDesktop.client.data(cloudOnlyGuest);
  await expect(cloudOnlyData.pushBatch([await record(cloudOnlyGuest, "title", "tv:300", { title: "Denied" })]))
    .rejects.toMatchObject({ status: 403 });
  await expect(cloudOnlyData.putBlob(newBlobId, newBlobWire)).rejects.toMatchObject({ status: 403 });
  // Explicitly opting into merge enables it.
  const upgraded = await cloudOnlyDesktop.client.join(await cloudOnlyDesktop.login(), { sharingVersion: 1, library: "merge" });
  expect((await cloudOnlyDesktop.client.data(upgraded).pushBatch([await record(upgraded, "title", "tv:300", { title: "Allowed" })])).results[0]?.ok).toBe(true);

  // 2. QR desktop viewer (owner_verified = 0) stays strictly denied
  const qrDesktop = await f.app("desktop");
  const qrTicket = (await h.client.quickLogin(h.session)).ticket;
  const qrGuest = await qrDesktop.client.redeem(qrTicket);
  const qrData = qrDesktop.client.data(qrGuest);
  const qrBlobBytes = new TextEncoder().encode("qr subtitle");
  const qrBlobId = await f.sync.deriveBlobId(qrGuest.keys.kId, await f.sync.sha256Hex(qrBlobBytes));
  const qrBlobWire = await f.sync.sealSyncBlob(qrGuest.keys, qrBlobId, qrBlobBytes);
  await expect(qrData.pushBatch([await record(qrGuest, "title", "tv:200", { title: "QR blocked" })])).rejects.toMatchObject({ status: 403 });
  await expect(qrData.putBlob(qrBlobId, qrBlobWire)).rejects.toMatchObject({ status: 403 });
  await expect(qrData.deleteBlob(newBlobId)).rejects.toMatchObject({ status: 403 });

  // 3. Owner-verified mobile viewer (kind = "mobile") stays strictly denied
  const ownerMobile = await f.app("mobile");
  const mobileGuest = await ownerMobile.client.join(await ownerMobile.login(), { sharingVersion: 1, library: "cloud-only" });
  const mobileData = ownerMobile.client.data(mobileGuest);
  await expect(mobileData.pushBatch([await record(mobileGuest, "title", "tv:201", { title: "Mobile blocked" })])).rejects.toMatchObject({ status: 403 });
  await expect(mobileData.putBlob(qrBlobId, qrBlobWire)).rejects.toMatchObject({ status: 403 });
  await expect(mobileData.deleteBlob(newBlobId)).rejects.toMatchObject({ status: 403 });
});

it("serves GET/HEAD blobs without taking vault_locks and isolates slow DELETEs by storage_key generation", async () => {
  const h = await f.cinema();
  const host = h.client.data(h.session);
  const id = f.sync.installationNonce();
  const first = new Uint8Array([1, 2, 3, 4]);
  const second = new Uint8Array([5, 6, 7, 8, 9]);
  await host.putBlob(id, first);
  const firstKey = f.sql.prepare("SELECT storage_key FROM blobs WHERE blob_id=?").pluck().get(id) as string;
  expect(firstKey).toMatch(new RegExp(`^${h.session.vaultId}/${id}/`));

  // GET and HEAD succeed even while an exclusive blob lock is held by another isolate.
  f.sql.prepare("INSERT INTO vault_locks VALUES(?, 'other-owner', 'blob', ?)").run(h.session.vaultId, f.clock.now);
  expect(await host.headBlob(id)).toBe(true);
  expect(Array.from(await host.getBlob(id))).toEqual([1, 2, 3, 4]);
  f.sql.prepare("DELETE FROM vault_locks WHERE vault_id=?").run(h.session.vaultId);

  // Slow DELETE after lock expiry must only remove its detached storage_key, never a replacement upload.
  const origDelete = f.bucket.delete.bind(f.bucket);
  let replaced = false;
  const spy = vi.spyOn(f.bucket, "delete").mockImplementation(async keys => {
    if (!replaced && keys === firstKey) {
      replaced = true;
      // Lock expired and a new upload committed a brand new generation under the same blob_id.
      f.sql.prepare("UPDATE vault_locks SET acquired_at=? WHERE vault_id=?").run(f.clock.now - 20 * 60_000, h.session.vaultId);
      await host.putBlob(id, second);
    }
    await origDelete(keys);
  });
  await host.deleteBlob(id).catch(() => undefined);
  spy.mockRestore();
  expect(f.bucket.objects.has(firstKey)).toBe(false);
  const secondKey = f.sql.prepare("SELECT storage_key FROM blobs WHERE blob_id=?").pluck().get(id) as string;
  expect(secondKey).not.toBe(firstKey);
  expect(f.bucket.objects.has(secondKey)).toBe(true);
  expect(Array.from(await host.getBlob(id))).toEqual([5, 6, 7, 8, 9]);
});
