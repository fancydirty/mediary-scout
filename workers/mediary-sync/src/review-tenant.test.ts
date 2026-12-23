import { afterEach, beforeEach, expect, it } from "vitest";
import { address } from "./billing-fixture.js";
import { cinemaFixture, fixtureCode, grant, joinConsent, type CinemaFixture } from "./cinema-fixture.js";
import worker from "./index.js";
import { reviewFixture, type ReviewFixture } from "./review-fixture.js";
import { DAY, MINUTE } from "./store.js";

let f: CinemaFixture, r: ReviewFixture;
beforeEach(async () => { f = await cinemaFixture(); r = await reviewFixture(f); });
afterEach(async () => {
  try { await f.close(); } finally { r.close(); }
});

it("keeps reserved mail out of ordinary registration when disabled, partially bound, outside the window, or on the wrong platform", async () => {
  const { apple, play } = r;
  f.env.TEST_EMAIL_ALLOWLIST += "," + apple.mail + "," + play.mail;
  const ios = await f.app("mobile", { platform: "ios" }), android = await f.app("mobile", { platform: "android" });
  const send = () => ios.client.sendOtp("login", apple.mail);
  f.env.APPLE_REVIEW_ENABLED = "0";
  await expect(send()).rejects.toMatchObject({ status: 403 });
  f.env.APPLE_REVIEW_ENABLED = "1";
  f.clock.now = r.from - 1;
  await expect(send()).rejects.toMatchObject({ status: 403 });
  f.clock.now = r.from;
  await expect(android.client.sendOtp("login", apple.mail)).rejects.toMatchObject({ status: 403 });
  await expect(ios.client.sendOtp("login", play.mail)).rejects.toMatchObject({ status: 403 });
  await expect((await f.app("desktop", { platform: "ios" })).client.sendOtp("login", apple.mail)).rejects.toMatchObject({ status: 403 });
  await expect((await f.app("mobile")).client.sendOtp("login", apple.mail)).rejects.toMatchObject({ status: 403 });
  for (const key of ["APPLE_REVIEW_EMAIL_TAG", "APPLE_REVIEW_CODE_MAC", "APPLE_REVIEW_FROM", "APPLE_REVIEW_UNTIL",
    "APPLE_REVIEW_DB", "APPLE_REVIEW_BLOBS"] as const) {
    const original = f.env[key];
    delete f.env[key];
    await expect(send()).rejects.toMatchObject({ status: 503 });
    Object.assign(f.env, { [key]: original });
  }
  f.env.APPLE_REVIEW_DB = f.db;
  await expect(send()).rejects.toMatchObject({ status: 503 });
  f.env.APPLE_REVIEW_DB = apple.store.db;
  f.env.APPLE_REVIEW_BLOBS = play.store.bucket;
  await expect(send()).rejects.toMatchObject({ status: 503 });
  f.env.APPLE_REVIEW_BLOBS = apple.store.bucket;
  f.env.PLAY_REVIEW_ENABLED = "0";
  await expect(android.client.sendOtp("login", play.mail)).rejects.toMatchObject({ status: 403 });
  f.env.PLAY_REVIEW_ENABLED = "1";
  delete f.env.PLAY_REVIEW_BLOBS;
  await expect(android.client.sendOtp("login", play.mail)).rejects.toMatchObject({ status: 503 });
  expect(f.deliveries).toHaveLength(0);
  expect(f.count("sync_accounts")).toBe(0);
  expect(f.count("otp_challenges")).toBe(0);
});

it("accepts the exact normalized address, has no bypass for plus aliases or a second mailbox, and never accepts a review value on ordinary accounts", async () => {
  const user = await f.app("mobile", { platform: "ios" });
  const aliases = ["ios+another@example.org", "i.os@example.org", "ios@example.org.invalid", "other@example.org", address];
  f.env.TEST_EMAIL_ALLOWLIST += "," + aliases.join(",");
  for (const email of aliases) {
    const app = await f.app("desktop");
    const sent = await app.client.sendOtp("login", email);
    expect(sent.scope).toBeUndefined();
    for (const demo of [r.apple, r.play]) {
      await expect(app.client.verifyOtp("login", sent, demo.code)).rejects.toMatchObject({ status: 401 });
    }
    expect((await app.client.verifyOtp("login", sent, fixtureCode(f))).accountState).toBe("inactive");
    f.advance();
  }
  expect(f.deliveries).toHaveLength(aliases.length);
  expect(f.count("sync_accounts")).toBe(aliases.length);
  const sent = await user.client.sendOtp("login", "  IOS@EXAMPLE.ORG  ");
  expect(typeof sent.scope).toBe("string");
  await expect(user.client.verifyOtp("login", sent, r.play.code)).rejects.toMatchObject({ status: 401 });
  expect((await user.client.verifyOtp("login", sent, r.apple.code)).accountState).toBe("active");
  expect(f.deliveries).toHaveLength(aliases.length);
});

it.each(["apple", "play"] as const)("applies normal challenge, rate, purpose, five-attempt and single-use guards to %s", async name => {
  const review = r[name];
  const app = await f.app("mobile", { platform: review.platform });
  const send = () => app.client.sendOtp("login", review.mail);
  const sent = await send();
  expect(f.deliveries).toHaveLength(0);
  await expect(send()).rejects.toMatchObject({ status: 429, retryAfter: "60" });
  const wrong = name === "apple" ? r.play.code : r.apple.code;
  for (let i = 0; i < 5; i++) await expect(app.client.verifyOtp("login", sent, wrong)).rejects.toMatchObject({ status: 401 });
  await expect(app.client.verifyOtp("login", sent, review.code)).rejects.toMatchObject({ status: 410 });
  f.advance();
  const next = await send();
  const result = await app.client.verifyOtp("login", next, review.code);
  await expect(app.client.verifyOtp("login", next, review.code)).rejects.toMatchObject({ status: 410 });
  await expect(app.client.verifyOtp("delete_account", next, review.code, result)).rejects.toMatchObject({ status: 410 });
  f.advance();
  const last = await send();
  f.advance(10 * MINUTE);
  await expect(app.client.verifyOtp("login", last, review.code)).rejects.toMatchObject({ status: 410 });
  expect(f.count("otp_challenges")).toBe(0);
  expect(f.count("login_sessions")).toBe(0);
  expect(review.store.sql.prepare("SELECT count(*) FROM otp_challenges").pluck().get()).toBe(3);
  expect(f.deliveries).toHaveLength(0);
});

it("rejects every directed pair of ordinary, Apple and Play credentials even when they share the same installation", async () => {
  const normal = await f.cinema();
  const installation = await f.sync.createInstallationProof();
  const mobile = await f.app("mobile", { platform: "ios", installation });
  const account = await mobile.login();
  const standard = { ...mobile, account, grant: await mobile.client.join(account, joinConsent) };
  const apple = await r.apple.login(installation), play = await r.play.login(installation);
  const parties = [standard, apple, play];
  const hosts = [normal, r.apple.host, r.play.host];
  const tickets = await Promise.all(hosts.map((h, i) => h.client.quickLogin([normal.session, r.apple.session, r.play.session][i]!)));
  let checks = 0;
  for (const [i, party] of parties.entries()) {
    expect((await party.client.data(party.grant).changes()).device).toBe("live");
    for (const [j, other] of parties.entries()) {
      if (i === j) continue;
      await expect(party.client.me(other.account)).rejects.toMatchObject({ status: 401 });
      await expect(party.client.refresh(other.grant)).rejects.toMatchObject({ status: 401 });
      await expect(party.client.data(other.grant).changes()).rejects.toMatchObject({ status: 401 });
      await expect(party.client.redeem(tickets[j]!.ticket)).rejects.toMatchObject({ status: 410 });
      checks += 4;
    }
  }
  expect(checks).toBe(24);
  expect(f.count("quick_logins")).toBe(1);
  for (const demo of [r.apple, r.play]) {
    expect(demo.store.sql.prepare("SELECT count(*) FROM quick_logins").pluck().get()).toBe(1);
  }
});

it("cuts Apple sessions and leases off exactly at until, while Play remains active after a long sleep", async () => {
  const a = await r.apple.login(), p = await r.play.login();
  expect(a.grant.verifiedLease.exp).toBe(r.until);
  expect(p.grant.verifiedLease.exp).toBe(r.from + DAY);
  f.clock.now = r.until - 1;
  expect((await a.client.data(a.grant).changes()).device).toBe("live");
  f.advance(1);
  await expect(a.client.data(a.grant).changes()).rejects.toMatchObject({ status: 403 });
  await expect(a.client.refresh(a.grant)).rejects.toMatchObject({ status: 403 });
  await expect(a.client.me(a.account)).rejects.toMatchObject({ status: 403 });
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM login_sessions WHERE revoked_at IS NULL").pluck().get()).toBe(0);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(0);
  f.advance(35 * DAY);
  expect(grant(await p.client.refresh(p.grant)).role).toBe("viewer");
  expect((await r.play.login()).grant.role).toBe("viewer");
});

it("revokes expired Apple identities from scheduled maintenance without waiting for a request", async () => {
  await r.apple.login();
  await r.play.login();
  f.clock.now = r.until;
  worker.scheduled({ scheduledTime: f.clock.now, cron: "*/5 * * * *" }, f.env, f.ctx);
  await f.flush();
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(0);
  expect(r.play.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(2);
});

it("evicts non-host viewer seats on revoke so 4 reviewers filling the group can be replaced later", async () => {
  for (let i = 0; i < 4; i++) {
    f.advance();
    await r.apple.login();
  }
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM device_slots WHERE evicted_at IS NULL").pluck().get()).toBe(5);
  f.clock.now = r.until;
  worker.scheduled({ scheduledTime: f.clock.now, cron: "*/5 * * * *" }, f.env, f.ctx);
  await f.flush();
  // Only the provisioned host remains un-evicted.
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM device_slots WHERE evicted_at IS NULL").pluck().get()).toBe(1);
  expect(r.apple.store.sql.prepare("SELECT slot FROM device_slots WHERE evicted_at IS NULL").pluck().get()).toBe(r.apple.session.slot);
});

it("still revokes and runs erase maintenance when a review tenant is disabled and codeMac is removed", async () => {
  const { maintainReviews } = await import("./review-tenant.js");
  const { billingConfig } = await import("./billing-env.js");
  await r.apple.login();
  f.env.APPLE_REVIEW_ENABLED = "0";
  delete f.env.APPLE_REVIEW_CODE_MAC;
  await maintainReviews(f.env, billingConfig(f.env), f.clock.now, () => f.clock.now);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(0);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM device_slots WHERE evicted_at IS NULL").pluck().get()).toBe(1);
});

it("actually erases a review account on fresh mobile confirmation and leaves both neighboring stores intact", async () => {
  const ordinary = await f.cinema(), p = await r.play.login(), a = await r.apple.login();
  const id = f.sync.installationNonce();
  for (const host of [ordinary, { ...r.play.host, session: r.play.session }, { ...r.apple.host, session: r.apple.session }]) {
    await host.client.data(host.session).putBlob(id, new Uint8Array([1, 2, 3]));
  }
  f.advance();
  const confirm = await a.client.sendOtp("delete_account", a.account);
  const intent = await a.client.verifyOtp("delete_account", confirm, r.apple.code, a.account);
  const accepted = await a.client.deleteAccount(a.account, intent);
  await f.flush();
  expect((await a.client.deletionStatus(accepted.receipt)).state).toBe("done");
  await expect(p.client.deletionStatus(accepted.receipt)).rejects.toMatchObject({ status: 401 });
  await expect(ordinary.client.deletionStatus(accepted.receipt)).rejects.toMatchObject({ status: 401 });
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
  expect(r.apple.store.bucket.objects.size).toBe(0);
  expect(r.play.store.bucket.objects.size).toBe(1);
  expect(f.bucket.objects.size).toBe(1);
  expect(await p.client.data(p.grant).headBlob(id)).toBe(true);
  expect(await ordinary.client.data(ordinary.session).headBlob(id)).toBe(true);
  await expect(a.client.refresh(a.grant)).rejects.toMatchObject({ status: 401 });
});

it("isolates tenant maintenance failures so Play still runs when Apple fails", async () => {
  await r.apple.login();
  await r.play.login();
  f.clock.now = r.until;
  const originalDb = f.env.APPLE_REVIEW_DB!;
  f.env.APPLE_REVIEW_DB = {
    prepare() { throw new Error("apple d1 fault"); },
    batch() { throw new Error("apple d1 fault"); },
  };
  const { maintainReviews } = await import("./review-tenant.js");
  const { billingConfig } = await import("./billing-env.js");
  await expect(maintainReviews(f.env, billingConfig(f.env), f.clock.now, () => f.clock.now)).rejects.toThrow("apple d1 fault");
  f.env.APPLE_REVIEW_DB = originalDb;
  expect(r.play.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(2);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(2);
});

it("revokes sessions and drains queued erase jobs when a review tenant is disabled but still bound", async () => {
  const { maintainReviews } = await import("./review-tenant.js");
  const { billingConfig } = await import("./billing-env.js");
  const a = await r.apple.login();
  const id = f.sync.installationNonce();
  await r.apple.host.client.data(r.apple.session).putBlob(id, new Uint8Array([4, 5, 6]));
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM login_sessions WHERE revoked_at IS NULL").pluck().get()).toBeGreaterThan(0);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBeGreaterThan(0);
  // First verify disabling the switch revokes active sessions on maintenance.
  f.env.APPLE_REVIEW_ENABLED = "0";
  await maintainReviews(f.env, billingConfig(f.env), f.clock.now, () => f.clock.now);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM login_sessions WHERE revoked_at IS NULL").pluck().get()).toBe(0);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(0);
  // Re-enable briefly to queue an erase job held by a vault lock, then disable again and drain.
  f.env.APPLE_REVIEW_ENABLED = "1";
  f.advance(MINUTE);
  const a2 = await r.apple.login();
  f.advance(MINUTE);
  const confirm = await a2.client.sendOtp("delete_account", a2.account);
  const intent = await a2.client.verifyOtp("delete_account", confirm, r.apple.code, a2.account);
  r.apple.store.sql.prepare("INSERT INTO vault_locks VALUES(?,'busy','blob',?)").run(r.apple.session.vaultId, f.clock.now);
  await r.apple.store.bucket.put(r.apple.session.vaultId + "/orphan", new ArrayBuffer(3));
  const accepted = await a2.client.deleteAccount(a2.account, intent);
  expect(accepted.receipt).toBeTruthy();
  await f.flush();
  expect(r.apple.store.sql.prepare("SELECT state FROM erase_jobs").pluck().get()).toBe("queued");
  r.apple.store.sql.exec("DELETE FROM vault_locks");
  f.env.APPLE_REVIEW_ENABLED = "0";
  await maintainReviews(f.env, billingConfig(f.env), f.clock.now, () => f.clock.now);
  expect(r.apple.store.sql.prepare("SELECT count(*) FROM erase_jobs WHERE state<>'done'").pluck().get()).toBe(0);
  expect(r.apple.store.bucket.objects.size).toBe(0);
  void a;
});
