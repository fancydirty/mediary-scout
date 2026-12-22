import fc from "fast-check";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parallel } from "./billing-fixture.js";
import { cinemaFixture, joinConsent, type CinemaFixture } from "./cinema-fixture.js";
import { MINUTE } from "./store.js";

let f: CinemaFixture;
beforeEach(async () => { f = await cinemaFixture(); });
afterEach(() => f.close());

it("eight scanners produce exactly one viewer, no plaintext ticket and no authority over another device", async () => {
  const host = await f.cinema("nas");
  const { ticket, expiresAt } = await host.client.quickLogin(host.session);
  expect(expiresAt).toBe(f.clock.now + 2 * MINUTE);
  expect(f.sql.prepare("SELECT digest FROM quick_logins").pluck().get()).toBe(await f.sync.sha256Hex(ticket));
  const contenders = await parallel(8, i => f.app(i % 2 ? "desktop" : "mobile"));
  const results = await Promise.allSettled(contenders.map(d => d.client.redeem(ticket)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected" && [409, 410].includes(r.reason.status))).toHaveLength(7);
  const i = results.findIndex(r => r.status === "fulfilled");
  const r = results[i]!;
  if (r.status !== "fulfilled") throw new Error("Missing winner");
  expect(r.value.role).toBe("viewer");
  expect(f.count("quick_logins")).toBe(0);
  expect(f.count("v2_data_sessions")).toBe(2);
  expect(f.sql.prepare("SELECT owner_verified FROM device_slots WHERE slot=?").pluck().get(r.value.slot)).toBe(0);
  const viewer = contenders[i]!.client;
  const roster = await viewer.devices(r.value);
  expect(roster.devices).toHaveLength(2);
  expect(JSON.stringify(roster)).not.toMatch(/ownerVerified|email|passEnd|order|billing|session|ticket|master/i);
  await expect(viewer.remove(r.value, host.session.slot)).rejects.toMatchObject({ status: 403 });
  await expect(viewer.quickLogin(r.value)).rejects.toMatchObject({ status: 403 });
  await expect(viewer.revokeQuickLogin(r.value)).rejects.toMatchObject({ status: 403 });
  await expect(contenders[(i + 1) % 8]!.client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
});

it("rolls back both ticket deletion and seat allocation at capacity or on a failed token write", async () => {
  const host = await f.cinema();
  const { ticket } = await host.client.quickLogin(host.session);
  const phone = await f.app("mobile");
  const viewers = await parallel(4, async () => {
    const d = await f.app();
    return d.client.join(await d.control(), joinConsent);
  });
  const before = f.snapshot();
  await expect(phone.client.redeem(ticket)).rejects.toMatchObject({ status: 409, code: "device_limit_reached" });
  expect(f.count("quick_logins")).toBe(1);
  expect(f.snapshot()).toEqual(before);
  await host.client.remove(host.account, viewers[0]!.slot);
  f.sql.exec("CREATE TRIGGER fail_issue BEFORE UPDATE OF session_hash ON device_slots BEGIN SELECT RAISE(IGNORE); END");
  await expect(phone.client.redeem(ticket)).rejects.toMatchObject({ status: 409 });
  expect(f.count("quick_logins")).toBe(1);
  expect(f.count("v2_members")).toBe(4);
  f.sql.exec("DROP TRIGGER fail_issue");
  expect((await phone.client.redeem(ticket)).role).toBe("viewer");
  expect(f.count("v2_members")).toBe(5);
  expect(f.count("quick_logins")).toBe(0);
});

it("recovers a lost response with fresh proof, rotating only the original slot, and never restores an eviction", async () => {
  const host = await f.cinema();
  const { ticket } = await host.client.quickLogin(host.session);
  let lost = false;
  const guest = await f.app("mobile", { transport: async (url, init) => {
    const response = await f.transport(url, init);
    if (!lost && String(url).endsWith("/quick-logins/redeem")) {
      expect(response.status).toBe(200);
      await response.body?.cancel();
      lost = true;
      throw new Error("Lost reply");
    }
    return response;
  } });
  await expect(guest.client.redeem(ticket)).rejects.toThrow("Lost reply");
  const original = f.sql.prepare("SELECT slot,session_hash FROM device_slots WHERE owner_verified=0").get() as {
    slot: string; session_hash: string;
  };
  await expect((await f.app("desktop", { installation: guest.installation })).client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
  const result = await guest.client.redeem(ticket);
  expect(result.slot).toBe(original.slot);
  expect(result.verifiedLease.session !== original.session_hash).toBe(true);
  expect(f.count("v2_members")).toBe(2);
  await host.client.remove(host.account, result.slot);
  await expect(guest.client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
  expect(f.count("v2_members")).toBe(1);
});

it("invalidates a ticket on replacement, explicit cancellation, handoff and shortened entitlement", async () => {
  const h = await f.cinema();
  const newCode = () => h.client.quickLogin(h.session);
  const guest = await f.app("mobile");
  const old = await newCode(), current = await newCode();
  await expect((await f.app("nas")).client.redeem(current.ticket)).rejects.toMatchObject({ status: 403 });
  await expect(guest.client.redeem(old.ticket)).rejects.toMatchObject({ status: 410 });
  await h.client.revokeQuickLogin(h.session);
  await expect(guest.client.redeem(current.ticket)).rejects.toMatchObject({ status: 410 });
  const shortened = await newCode();
  f.pay("second");
  f.refund("second");
  expect(f.count("quick_logins")).toBe(0);
  await expect(guest.client.redeem(shortened.ticket)).rejects.toMatchObject({ status: 410 });
  const d = await f.app(), account = await d.login();
  const last = await newCode();
  const intent = await d.intent("switch_host", account);
  await d.client.switchHost(account, intent, h.session, { prepared: true });
  await expect(guest.client.redeem(last.ticket)).rejects.toMatchObject({ status: 410 });
});

it("never admits a ticket outside its half-open lifetime or on the wrong installation", async () => {
  const h = await f.cinema();
  const guest = await f.app("mobile");
  await fc.assert(fc.asyncProperty(fc.oneof(fc.constant(119999), fc.constant(120000),
    fc.integer({ min: 0, max: 240000 })), fc.boolean(), async (delay, cancelled) => {
    const { ticket } = await h.client.quickLogin(h.session);
    if (cancelled) await h.client.revokeQuickLogin(h.session);
    f.advance(delay);
    if (delay >= 120000 || cancelled) {
      await expect(guest.client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
    } else {
      const viewer = await guest.client.redeem(ticket);
      await expect((await f.app("mobile")).client.redeem(ticket)).rejects.toMatchObject({ status: 410 });
      await guest.client.remove(viewer, viewer.slot);
    }
    expect(f.count("v2_members")).toBe(1);
  }), { seed: 5122304, numRuns: 25, examples: [[119999, false], [120000, false]] });
});

it("never resurrects a live-looking 120-second QR after a natural pass gap and renewal", async () => {
  const h = await f.cinema();
  f.advance(30 * 86_400_000 - 10_000);
  const host = await h.client.refresh(h.session);
  if (!("deviceSessionToken" in host)) throw new Error("No active host");
  const { ticket } = await h.client.quickLogin(host);
  f.advance(10_001);
  f.pay("after-natural-expiry");
  await h.client.refresh(h.session);
  const scan = await f.app("mobile");
  const status = await scan.client.redeem(ticket).then(() => 200, (e: { status: number }) => e.status);
  expect(status).toBe(410);
  expect(f.count("v2_members")).toBe(1);
});
