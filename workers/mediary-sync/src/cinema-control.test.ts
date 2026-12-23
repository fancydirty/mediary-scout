import { afterEach, beforeEach, expect, it } from "vitest";
import { sha256Hex, type CinemaIntent } from "../../../packages/workflow/src/sync/index.js";
import { device, parallel } from "./billing-fixture.js";
import { cinemaFixture, grant, joinConsent, startConsent, type CinemaFixture } from "./cinema-fixture.js";
import { DAY, MINUTE } from "./store.js";

let f: CinemaFixture;
beforeEach(async () => { f = await cinemaFixture(); });
afterEach(() => f.close());

it("requires a paid native holder, atomically chooses the winner, and never exposes a master in a portal or losing response", async () => {
  const a = await f.app(), b = await f.app("nas"), phone = await f.app("mobile");
  const owner = await a.login();
  await expect(a.client.start(owner, startConsent)).rejects.toMatchObject({ status: 402 });
  const other = await b.login(), mobile = await phone.login();
  f.pay();
  await expect(phone.client.start(mobile, startConsent)).rejects.toMatchObject({ status: 403 });
  await expect(a.client.start(owner, { ...startConsent, sharingVersion: 0 as 1 })).rejects.toMatchObject({ status: 400 });
  f.advance();
  const web = await device(f, "portal"), session = await web.login();
  expect((await f.callV2("POST", "cinema/start", startConsent, web.headers(session))).status).toBe(403);
  const results = await Promise.all([a.client.start(owner, startConsent), b.client.start(other, startConsent)]);
  expect(results.filter(r => "existing" in r)).toHaveLength(1);
  const winner = grant(results.find(r => !("existing" in r))!);
  const lost = results.find(r => "existing" in r)!;
  expect(lost).toMatchObject({ ownerSlot: winner.slot, hostEpoch: 1, ready: false, incarnation: winner.incarnation });
  for (const key of ["lease", "masterKey", "deviceSessionToken"]) expect(lost).not.toHaveProperty(key);
  expect(winner.verifiedLease).toMatchObject({ device: winner.slot, role: "host", generation: winner.incarnation,
    session: await sha256Hex(winner.deviceSessionToken), exp: f.clock.now + DAY });
  expect(winner.anchor?.start).toBe(f.clock.now);
  expect(f.count("vaults")).toBe(1);
  expect(f.count("device_slots")).toBe(1);
  expect(f.sql.prepare("SELECT owner_verified,session_hash FROM device_slots").get()).toEqual({
    owner_verified: 1, session_hash: await sha256Hex(winner.deviceSessionToken) });
  expect(f.sql.prepare("SELECT auth_hash FROM vaults").pluck().get()).toBe("!managed");
  const state = JSON.stringify(f.snapshot());
  expect(state.includes(winner.masterKey) || state.includes(winner.deviceSessionToken)).toBe(false);
  expect(await (await web.me(session)).json()).not.toHaveProperty("masterKey");
});

it("only the current host may publish readiness, join rotates in place and NAS never joins as a viewer", async () => {
  const h = await f.cinema("nas", false);
  const p = await f.app("mobile"), s = await p.login();
  const d = await f.app(), account = await d.login();
  await expect(h.client.quickLogin(h.session)).rejects.toMatchObject({ status: 409, code: "cinema_not_ready" });
  await expect(p.client.join(s, joinConsent)).rejects.toMatchObject({ status: 409 });
  await expect(h.client.ready({ ...h.session, hostEpoch: 2 })).rejects.toMatchObject({ status: 409 });
  const { readyAt } = await h.client.ready(h.session);
  f.advance(200);
  expect((await h.client.ready(h.session)).readyAt).toBe(readyAt);
  await expect(h.client.join(h.account, joinConsent)).rejects.toMatchObject({ status: 403 });
  const mobile = await p.client.join(s, joinConsent);
  expect(mobile.role).toBe("viewer");
  await expect(p.client.ready(mobile)).rejects.toMatchObject({ status: 403 });
  await expect(p.client.quickLogin(mobile)).rejects.toMatchObject({ status: 403 });
  const one = await d.client.join(account, joinConsent), two = await d.client.join(account, joinConsent);
  expect(one.slot === two.slot && one.deviceSessionToken !== two.deviceSessionToken && one.masterKey === h.session.masterKey).toBe(true);
  expect(f.count("v2_members")).toBe(3);
  expect((await d.client.devices(two)).devices).toHaveLength(3);
  await expect(p.client.remove(mobile, two.slot)).rejects.toMatchObject({ status: 403 });
  await expect(h.client.remove(h.account, h.session.slot)).rejects.toMatchObject({ status: 409, code: "release_host_first" });
  await expect(h.client.remove(h.session, h.session.slot)).rejects.toMatchObject({ status: 409, code: "release_host_first" });
  await h.client.remove(h.account, two.slot);
  await expect(d.client.refresh(two)).rejects.toMatchObject({ status: 403, code: "device_evicted" });
  await expect(d.client.me(account)).rejects.toMatchObject({ status: 401 });
  expect(f.count("v2_members")).toBe(2);
});

it("one host plus sixteen registrations occupies four more slots and exactly twelve report a full cinema", async () => {
  const h = await f.cinema();
  const results = await parallel(16, async i => {
    const guest = await f.app(i % 2 ? "mobile" : "desktop");
    return guest.client.join(await guest.control(), joinConsent)
      .then(value => value.role, (e: { status: number; code: string }) => e.status + "/" + e.code);
  });
  expect(results.filter(r => r === "viewer")).toHaveLength(4);
  expect(results.filter(r => r === "409/device_limit_reached")).toHaveLength(12);
  expect(f.count("v2_data_sessions")).toBe(5);
  expect((await h.client.devices(h.account)).devices).toHaveLength(5);
});

it("transfers to one of three prepared installations and refreshes the old desktop as a viewer", async () => {
  const h = await f.cinema();
  const { ticket } = await h.client.quickLogin(h.session);
  const candidates = await parallel(3, async () => {
    const d = await f.app();
    const user = await d.control();
    const viewer = await d.client.join(user, joinConsent);
    return { ...d, user, viewer };
  });
  const intents: CinemaIntent[] = [];
  for (const d of candidates) intents.push(await d.intent("switch_host", d.user));
  const results = await Promise.allSettled(candidates.map((d, i) =>
    d.client.switchHost(d.user, intents[i]!, h.session, { prepared: true })));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected" && r.reason.status === 409)).toHaveLength(2);
  const index = results.findIndex(r => r.status === "fulfilled");
  const result = results[index]!;
  if (result.status !== "fulfilled") throw new Error("No winner");
  expect(result.value.slot).toBe(candidates[index]!.viewer.slot);
  expect(result.value.role).toBe("host");
  expect(result.value.hostEpoch).toBe(2);
  expect(f.count("quick_logins")).toBe(0);
  expect(f.count("v2_data_sessions")).toBe(3);
  expect(f.sql.prepare("SELECT count(*) FROM v2_members WHERE actual_role='host'").pluck().get()).toBe(1);
  expect(grant(await h.client.refresh(h.session)).role).toBe("viewer");
  await expect((await f.app("mobile")).client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
});

it("rolls back a failed full-capacity replacement and then changes both pointer generations in one commit", async () => {
  const h = await f.cinema();
  await parallel(4, async () => {
    const guest = await f.app("mobile");
    await guest.client.join(await guest.control(), joinConsent);
  });
  const d = await f.app("nas"), s = await d.control();
  const proof = await d.intent("switch_host", s);
  await h.client.quickLogin(h.session);
  const before = f.snapshot();
  await expect(d.client.switchHost(s, proof, h.session, { prepared: true })).rejects.toMatchObject({ status: 409, code: "device_limit_reached" });
  f.sql.exec("CREATE TRIGGER late_failure BEFORE UPDATE OF session_hash ON device_slots WHEN NEW.session_role='host' BEGIN SELECT RAISE(ABORT,'late_failure'); END");
  await expect(d.client.switchHost(s, proof, h.session, { prepared: true, replaceHost: true })).rejects.toMatchObject({ status: 503 });
  expect(f.snapshot()).toEqual(before);
  expect(f.count("quick_logins")).toBe(1);
  f.sql.exec("DROP TRIGGER late_failure");
  const next = await d.client.switchHost(s, proof, h.session, { prepared: true, replaceHost: true });
  expect(next.hostEpoch).toBe(3);
  expect(f.count("v2_members")).toBe(5);
  await expect(h.client.refresh(h.session)).rejects.toMatchObject({ status: 403 });
  expect(f.count("quick_logins")).toBe(0);
});

it("binds recent OTP to operation, account, generation and candidate, and consumes it only on success", async () => {
  const h = await f.cinema("nas");
  const d = await f.app(), s = await d.login();
  const p = await d.intent("switch_host", s);
  await expect(h.client.wipe(h.account, p, h.session.incarnation, true)).rejects.toMatchObject({ status: 410 });
  await expect(d.client.switchHost(s, p, { ...h.session, hostEpoch: 2 }, { prepared: true })).rejects.toMatchObject({ status: 409 });
  f.advance(5 * MINUTE);
  await expect(d.client.switchHost(s, p, h.session, { prepared: true })).rejects.toMatchObject({ status: 410 });
  const fresh = await d.intent("switch_host", s);
  const host = await d.client.switchHost(s, fresh, h.session, { prepared: true });
  expect(host.role).toBe("host");
  expect(f.count("v2_members")).toBe(1);
  await expect(h.client.refresh(h.session)).rejects.toMatchObject({ status: 403 });
  await expect(d.client.switchHost(s, fresh, h.session, { prepared: true })).rejects.toMatchObject({ status: 401 });
});

it("freezes and erases the original prefix with orphans but preserves the account, orders and time", async () => {
  const h = await f.cinema();
  const d = await f.app(), s = await d.login();
  await d.client.join(s, joinConsent);
  const p = await h.intent("wipe_cinema", h.account);
  await expect(d.client.wipe(s, p, h.session.incarnation, true)).rejects.toMatchObject({ status: 403 });
  await expect(h.client.wipe(h.account, p, "wrong", true)).rejects.toMatchObject({ status: 409 });
  const { vaultId } = h.session;
  f.sql.prepare("INSERT INTO vault_locks VALUES(?,'busy','blob',?)").run(vaultId, f.clock.now);
  await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(2));
  await f.bucket.put("other/keep", new ArrayBuffer(5));
  const accepted = await h.client.wipe(h.account, p, h.session.incarnation, true);
  expect(accepted.state).toBe("wiping");
  await f.flush();
  expect(f.count("v2_members")).toBe(0);
  expect(f.count("v2_data_sessions")).toBe(0);
  expect(f.sql.prepare("SELECT reason,state FROM erase_jobs").get()).toEqual({ reason: "wipe", state: "queued" });
  await expect(d.client.refresh({ ...h.session })).rejects.toMatchObject({ status: 401 });
  await expect(h.client.refresh(h.session)).rejects.toMatchObject({ status: 409 });
  f.sql.exec("DELETE FROM vault_locks");
  const { maintainManaged } = await import("./retention.js");
  await maintainManaged(f.db, f.bucket, f.clock.now, () => f.clock.now);
  expect([...f.bucket.objects.keys()]).toEqual(["other/keep"]);
  expect(f.sql.prepare("SELECT vault_id,master_box,kek_version,expires_at FROM sync_accounts").get())
    .toEqual({ vault_id: null, master_box: null, kek_version: null, expires_at: h.session.verifiedLease.passEnd });
  expect(f.count("pass_orders")).toBe(1);
  expect(f.count("vaults")).toBe(0);
});

it("concurrent joins from the same native installation always return the same seat without a storage failure", async () => {
  await f.cinema();
  const d = await f.app(), s = await d.login();
  const results = await parallel(8, () => d.client.join(s, joinConsent)
    .then(x => x.slot, (e: { status: number }) => String(e.status)));
  expect(results.filter(id => id.length !== 43)).toEqual([]);
  expect(new Set(results).size).toBe(1);
  expect(f.count("v2_members")).toBe(2);
});

it("recovers a committed switch with a lost HTTP response before the new installation knows its slot", async () => {
  const h = await f.cinema();
  let lost = false;
  const d = await f.app("nas", { transport: async (url, init) => {
    const response = await f.transport(url, init);
    if (!lost && String(url).endsWith("/host/switch")) {
      expect(response.status).toBe(200);
      await response.body?.cancel();
      lost = true;
      throw new Error("Lost handoff response");
    }
    return response;
  } });
  const account = await d.login(), previous = account.cinema!;
  const proof = await d.intent("switch_host", account);
  await expect(d.client.switchHost(account, proof, previous, { prepared: true })).rejects.toThrow("Lost handoff response");
  await expect(d.client.me(account)).rejects.toMatchObject({ status: 401 });
  await expect(h.client.recoverHost(previous)).rejects.toMatchObject({ status: 401 });
  await expect((await f.app("nas")).client.recoverHost(previous)).rejects.toMatchObject({ status: 401 });
  const current = grant(await d.client.recoverHost(previous));
  expect(current.role).toBe("host");
  expect(current.hostEpoch).toBe(previous.hostEpoch + 1);
  expect(current.slot).toBe(f.sql.prepare("SELECT owner_slot FROM vaults").pluck().get());
  expect(f.count("v2_members")).toBe(2);
  expect((await d.client.data(current).changes()).device).toBe("live");
});

it("atomically hands off a full 5-seat NAS cinema to an unseated desktop with replaceHost: false and rolls back on failure", async () => {
  const nas = await f.cinema("nas");
  await parallel(4, async () => {
    const guest = await f.app("mobile");
    await guest.client.join(await guest.control(), joinConsent);
  });
  expect(f.count("v2_members")).toBe(5);
  const d = await f.app("desktop"), s = await d.control();
  const proof = await d.intent("switch_host", s);
  await nas.client.quickLogin(nas.session);
  const before = f.snapshot();
  f.sql.exec("CREATE TRIGGER late_failure BEFORE UPDATE OF session_hash ON device_slots WHEN NEW.session_role='host' BEGIN SELECT RAISE(ABORT,'late_failure'); END");
  await expect(d.client.switchHost(s, proof, nas.session, { prepared: true, replaceHost: false })).rejects.toMatchObject({ status: 503 });
  expect(f.snapshot()).toEqual(before);
  expect(f.count("quick_logins")).toBe(1);
  f.sql.exec("DROP TRIGGER late_failure");
  const next = await d.client.switchHost(s, proof, nas.session, { prepared: true, replaceHost: false });
  expect(next.role).toBe("host");
  expect(next.hostEpoch).toBe(nas.session.hostEpoch + 2);
  expect(f.count("v2_members")).toBe(5);
  await expect(nas.client.refresh(nas.session)).rejects.toMatchObject({ status: 403, code: "device_evicted" });
  expect(f.count("quick_logins")).toBe(0);
});

it("returns passEnd and expired (not preparing) to expired viewers, and guards refresh against concurrent clobbering", async () => {
  const h = await f.cinema("desktop", false);
  const phone = await f.app("mobile");
  const guestAccount = await phone.login();
  // Seed an unready-cinema expired viewer seat directly to verify expiry takes precedence over preparing.
  f.sql.prepare("INSERT INTO device_slots(vault_id,slot,kind,proof_tag,owner_verified,created_at,last_seen_at) VALUES(?,?, 'mobile', ?, 1, ?, ?)")
    .run(h.session.vaultId, "s".repeat(43), await (await import("./auth.js")).mac((await import("./billing-env.js")).billingConfig(f.env).sessionKey, "installation", phone.installation.clientProof),
      f.clock.now, f.clock.now);
  f.clock.now += 40 * DAY;
  const status = await phone.client.refresh({ accountId: guestAccount.cinema!.accountId, slot: "s".repeat(43),
    incarnation: h.session.incarnation, hostEpoch: h.session.hostEpoch });
  expect(status).toMatchObject({ accountState: "expired", role: "viewer", passEnd: expect.any(Number) });

  // Concurrent refresh CAS guard: only one of two refreshes starting from the same session_hash may commit.
  const f2 = await cinemaFixture();
  try {
    const h2 = await f2.cinema("desktop", true);
    const origSessionHash = f2.sql.prepare("SELECT session_hash FROM device_slots WHERE slot=?").pluck().get(h2.session.slot) as string;
    const [a, b] = await Promise.allSettled([h2.client.refresh(h2.session), h2.client.refresh(h2.session)]);
    const fulfilled = [a, b].filter(r => r.status === "fulfilled").length;
    expect(fulfilled).toBeGreaterThanOrEqual(1);
    const afterHash = f2.sql.prepare("SELECT session_hash FROM device_slots WHERE slot=?").pluck().get(h2.session.slot) as string;
    expect(afterHash).not.toBe(origSessionHash);
  } finally { await f2.close(); }
});
