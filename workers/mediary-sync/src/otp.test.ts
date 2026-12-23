import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { address, addresses, billingFixture, device, parallel, second, type BillingFixture, type Sent } from "./billing-fixture.js";
import { guardMiss } from "./d1-batch.js";
import { generateCode } from "./otp.js";
import { DAY, MINUTE } from "./store.js";
import { now } from "./test-fixture.js";

let f: BillingFixture;
beforeEach(() => { f = billingFixture(); });
afterEach(() => f.close());
const wrong = (sent: Sent) => ({ ...sent, code: sent.code === "000000" ? "000001" : "000000" });
const count = (table: string) => f.sql.prepare(`SELECT count(*) FROM ${table}`).pluck().get();

it("rejects the biased tail and preserves all six digits including leading zeroes", () => {
  const draws = [2 ** 32 - 1, 4_294_000_000, 13, 999999, 0];
  const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation(array => {
    if (!(array instanceof Uint32Array)) throw new Error("Expected uint32 draw");
    array[0] = draws.shift()!;
    return array;
  });
  try {
    expect(generateCode()).toBe("000013");
    expect(generateCode()).toBe("999999");
    expect(generateCode()).toBe("000000");
    expect(draws).toEqual([]);
  } finally { spy.mockRestore(); }
});

it("admits one of eight correct responses across independent Worker requests", async () => {
  const app = await device(f);
  const sent = await app.send();
  expect(sent).toMatchObject({ resendAt: now + MINUTE, expiresAt: now + 10 * MINUTE });
  const responses = await parallel(8, () => app.verify(sent));
  expect(responses.filter(r => r.status === 200)).toHaveLength(1);
  expect(responses.filter(r => r.status === 409 || r.status === 410)).toHaveLength(7);
  expect(count("login_sessions")).toBe(1);
  expect(count("sync_accounts")).toBe(1);
  expect(count("sync_guard")).toBe(0);
  expect(f.sql.prepare("SELECT attempts,spent_at FROM otp_challenges").get()).toEqual({ attempts: 1, spent_at: now });
});

it("binds both mail alternatives to the same one-time challenge and issues fresh CIDs on resend", async () => {
  const app = await device(f);
  const first = await app.send();
  f.advance(MINUTE);
  const second = await app.send();
  const ids = new Set<string>();
  for (const [i, challenge] of [first, second].entries()) {
    const mail = f.deliveries[i]!;
    for (const part of [mail.text, mail.html]) {
      expect(part.match(/[0-9]{6}/g)).toEqual([challenge.code]);
      expect(part).toContain("10 分钟内有效");
      expect(part).not.toContain(challenge.challengeId);
      expect(part).not.toContain(address);
    }
    for (const a of mail.attachments) ids.add(a.contentId);
  }
  expect(ids.size).toBe(4);
  expect((await app.verify(first)).status).toBe(410);
  expect((await app.verify(second)).status).toBe(200);
  expect((await app.verify(second)).status).toBe(410);
});

it("charges only five errors in an eight-way race, then refuses even the correct code", async () => {
  const app = await device(f);
  const sent = await app.send();
  const results = await parallel(8, () => app.verify(wrong(sent)));
  expect(results.filter(r => r.status === 401)).toHaveLength(5);
  expect(results.filter(r => [409, 410].includes(r.status))).toHaveLength(3);
  expect((await app.verify(sent)).status).toBe(410);
  expect(f.sql.prepare("SELECT attempts,spent_at FROM otp_challenges").get()).toEqual({ attempts: 5, spent_at: now });
  expect(count("login_sessions")).toBe(0);
  expect(count("sync_accounts")).toBe(0);
});

it("enforces 60s, expires at exactly ten minutes, and admits a correct fifth attempt 1 ms before", async () => {
  const app = await device(f);
  const first = await app.send();
  f.advance(MINUTE - 1);
  const early = await app.sendRequest();
  expect(early.status).toBe(429);
  expect(early.headers.get("Retry-After")).toBe("1");
  expect(f.deliveries).toHaveLength(1);
  expect(count("otp_window")).toBe(5);
  f.advance(1);
  const second = await app.send();
  expect((await app.verify(first)).status).toBe(410);
  f.advance(10 * MINUTE);
  expect((await app.verify(second)).status).toBe(410);
  const third = await app.send();
  f.advance(10 * MINUTE - 1);
  for (let i = 0; i < 4; i++) expect((await app.verify(wrong(third))).status).toBe(401);
  expect((await app.verify(third)).status).toBe(200);
  expect(count("login_sessions")).toBe(1);
});

it("does not switch installations, surface, session, purpose or address when reusing an OTP", async () => {
  const app = await device(f);
  const other = await device(f);
  const login = await app.send();
  expect((await other.verify(login)).status).toBe(410);
  expect((await app.verify(login, "login", undefined, { "X-Mediary-Signature": await other.sign("otp/verify", "login", login.challengeId, login.code) })).status).toBe(401);
  const { challengeId, code } = login;
  expect((await f.callV2("POST", "otp/verify", { challengeId, code, clientProof: app.clientProof, surface: "mobile", purpose: "login" },
    { "X-Mediary-Signature": await app.sign("otp/verify", "login", challengeId, code) })).status).toBe(403);
  const s = await (await app.verify(login)).json();
  f.advance();
  const s2 = await app.login();
  f.advance();
  const deletion = await app.send("delete_account", s);
  expect((await app.verify(deletion, "login")).status).toBe(410);
  expect((await app.verify(deletion, "delete_account", s2)).status).toBe(410);
  for (const purpose of ["wipe_cinema", "switch_host"] as const) {
    const beforeMail = f.deliveries.length;
    const beforeBuckets = count("otp_window");
    const blocked = await app.sendRequest(purpose, await app.refresh(s));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "needs_host" });
    expect((await app.verify(deletion, purpose, s)).status).toBe(409);
    expect(f.deliveries).toHaveLength(beforeMail);
    expect(count("otp_window")).toBe(beforeBuckets);
  }
  expect(count("deletion_intents")).toBe(0);
  expect((await app.verify(deletion, "delete_account", s)).status).toBe(200);
  expect(count("deletion_intents")).toBe(1);
  expect(count("login_sessions")).toBe(2);
});

it("retains an independent current challenge per installation, never creating duplicate accounts", async () => {
  const one = await device(f);
  const two = await device(f);
  const a = await one.send();
  f.advance();
  const b = await two.send();
  const responses = await Promise.all([one.verify(a), two.verify(b)]);
  expect(responses.map(r => r.status)).toEqual([200, 200]);
  expect(count("sync_accounts")).toBe(1);
  expect(count("login_sessions")).toBe(2);
  expect(f.sql.prepare("SELECT count(DISTINCT account_id) FROM login_sessions").pluck().get()).toBe(1);
});

it("rolls the OTP and new account back on a failed session insert, and can retry", async () => {
  const app = await device(f);
  const sent = await app.send();
  f.sql.exec("CREATE TRIGGER fail_session BEFORE INSERT ON login_sessions BEGIN SELECT RAISE(ABORT,'private db details'); END");
  const failed = await app.verify(sent);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "unavailable" });
  expect(f.sql.prepare("SELECT attempts,spent_at FROM otp_challenges").get()).toEqual({ attempts: 0, spent_at: null });
  expect(count("sync_accounts")).toBe(0);
  expect(count("login_sessions")).toBe(0);
  expect(count("otp_window")).toBe(5);
  f.sql.exec("DROP TRIGGER fail_session");
  expect((await app.verify(sent)).status).toBe(200);
});

it("rolls all five reservations back if a late guard fails, without mailing or invalidating the previous code", async () => {
  const app = await device(f);
  const first = await app.send();
  f.advance();
  f.sql.exec("CREATE TRIGGER ignore_otp BEFORE INSERT ON otp_challenges BEGIN SELECT RAISE(IGNORE); END");
  const r = await app.sendRequest();
  expect(r.status).toBe(409);
  expect(count("otp_window")).toBe(5);
  expect(count("otp_challenges")).toBe(1);
  expect(f.deliveries).toHaveLength(1);
  expect((await app.verify(first)).status).toBe(200);
});

it("reserves the global budget once per accepted mail across ten contenders and frees the exact 24h boundary", async () => {
  f.env.OTP_DAILY_BUDGET = 3;
  const app = await device(f);
  const results = await parallel(10, i => app.sendRequest("login", undefined, addresses[i]));
  expect(results.filter(r => r.status === 202)).toHaveLength(3);
  expect(results.filter(r => r.status === 429)).toHaveLength(7);
  expect(count("otp_window")).toBe(15);
  expect(count("otp_challenges")).toBe(3);
  expect(f.deliveries).toHaveLength(3);
  f.advance(DAY - 1);
  expect((await app.sendRequest()).headers.get("Retry-After")).toBe("1");
  f.advance(1);
  expect((await app.sendRequest()).status).toBe(202);
});

it("enforces one shared mail cooldown for different installations and an independent 5/hour and 10/day", async () => {
  const app = await device(f);
  const other = await device(f);
  const responses = await Promise.all([app.sendRequest(), other.sendRequest()]);
  expect(responses.map(r => r.status).sort()).toEqual([202, 429]);
  for (let i = 1; i < 5; i++) {
    f.advance();
    expect((await app.sendRequest()).status).toBe(202);
  }
  f.advance();
  expect((await other.sendRequest()).headers.get("Retry-After")).toBe(String(55 * 60));
  f.clock.now = now + 60 * MINUTE;
  for (let i = 0; i < 5; i++) {
    expect((await app.sendRequest()).status).toBe(202);
    f.advance();
  }
  f.clock.now = now + DAY - 1;
  expect((await other.sendRequest()).status).toBe(429);
  f.advance(1);
  expect((await other.sendRequest()).status).toBe(202);
  expect(f.deliveries).toHaveLength(11);
});

it("shares installation quota across emails, never across different installations", async () => {
  const app = await device(f);
  for (let i = 0; i < 10; i++) expect((await app.sendRequest("login", undefined, addresses[i])).status).toBe(202);
  expect((await app.sendRequest()).status).toBe(429);
  expect((await (await device(f)).sendRequest()).status).toBe(202);
  f.advance(60 * MINUTE);
  expect((await app.sendRequest("login", undefined, second)).status).toBe(202);
});

it("shares per-inbox OTP rate limits across +tag aliases", async () => {
  const one = "victim+1@example.org";
  const two = "victim+2@example.org";
  f.env.TEST_EMAIL_ALLOWLIST = [one, two].join(",");
  const app = await device(f);
  const other = await device(f);
  expect((await app.sendRequest("login", undefined, one)).status).toBe(202);
  const blocked = await other.sendRequest("login", undefined, two);
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBe("60");
  f.advance();
  expect((await other.sendRequest("login", undefined, two)).status).toBe(202);
  const buckets = f.sql.prepare("SELECT DISTINCT bucket FROM otp_window").pluck().all() as string[];
  expect(buckets.some(b => b.startsWith("inbox:"))).toBe(true);
});

it.each([["192.0.2.1", "192.0.2.220", "192.0.3.1"], ["2001:db8:1:2::1", "2001:0db8:1:2:0::b", "2001:db8:1:3::1"]])(
  "aggregates network prefix %s across clients and ignores spoofable forwarding headers", async (ip, peer, different) => {
    const devices = await parallel(4, () => device(f));
    for (let i = 0; i < 30; i++) {
      const response = await devices[i % 3]!.sendRequest("login", undefined, addresses[i], { "CF-Connecting-IP": ip });
      expect(response.status).toBe(202);
    }
    const app = devices[3]!;
    const r = await app.sendRequest("login", undefined, address, { "CF-Connecting-IP": peer, "X-Forwarded-For": different });
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("600");
    expect((await app.sendRequest("login", undefined, address, { "CF-Connecting-IP": different })).status).toBe(202);
    f.advance(10 * MINUTE);
    expect((await app.sendRequest("login", undefined, second, { "CF-Connecting-IP": peer })).status).toBe(202);
    const buckets = JSON.stringify(f.sql.prepare("SELECT * FROM otp_window").all());
    for (const value of [ip, peer, different, address, app.clientProof]) expect(buckets).not.toContain(value);
  });

it("limits verification independently of sending, including spent challenge replays", async () => {
  const app = await device(f);
  const sent = await app.send();
  expect((await app.verify(sent)).status).toBe(200);
  for (let i = 0; i < 29; i++) expect((await app.verify(sent)).status).toBe(410);
  expect((await app.verify(sent)).status).toBe(429);
  expect((await app.sendRequest("login", undefined, second)).status).toBe(202);
  f.advance(10 * MINUTE);
  expect((await app.verify(sent)).status).toBe(410);
});

it("does not admit an earlier in-flight request that reaches D1 after a newer send", async () => {
  const app = await device(f);
  const original = await app.send();
  f.advance(-1);
  const delayed = await (await device(f)).sendRequest();
  expect(delayed.status).toBe(429);
  expect(f.deliveries).toHaveLength(1);
  f.advance(1);
  expect((await app.verify(original)).status).toBe(200);
});

it("does not consume a known mobile login if the session insert silently affects no row", async () => {
  const desktop = await device(f);
  await desktop.login();
  f.advance();
  const phone = await device(f, "mobile");
  const sent = await phone.send();
  f.sql.exec("CREATE TRIGGER lose_session BEFORE INSERT ON login_sessions BEGIN SELECT RAISE(IGNORE); END");
  expect((await phone.verify(sent)).status).toBe(409);
  f.sql.exec("DROP TRIGGER lose_session");
  const response = await phone.verify(sent);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ accountState: "inactive", surface: "mobile" });
});

it("detects guard CHECK failures wrapped in a D1_ERROR cause chain", () => {
  expect(guardMiss(new Error("D1_ERROR", { cause: new Error("CHECK constraint failed: n=1: SQLITE_CONSTRAINT") }))).toBe(true);
  expect(guardMiss(new Error("D1_ERROR", { cause: new Error("CHECK constraint failed: attempts BETWEEN 0 AND 5") }))).toBe(false);
});

it("rejects switch_host and wipe_cinema OTP requests for mobile/portal, no cinema, and wiping cinema before mailing or charging", async () => {
  const desktop = await device(f, "desktop");
  const desktopSession = await desktop.login();
  f.advance();
  const phone = await device(f, "mobile");
  const phoneSession = await phone.login();
  f.advance();
  const web = await device(f, "portal");
  const webSession = await web.login();
  const mailCount = f.deliveries.length;
  const bucketCount = count("otp_window");
  for (const purpose of ["switch_host", "wipe_cinema"] as const) {
    const mRes = await phone.sendRequest(purpose, phoneSession);
    expect(mRes.status).toBe(403);
    expect(await mRes.json()).toEqual({ error: "forbidden" });
    const wRes = await web.sendRequest(purpose, webSession);
    expect(wRes.status).toBe(403);
    expect(await wRes.json()).toEqual({ error: "forbidden" });
    const dRes = await desktop.sendRequest(purpose, desktopSession);
    expect(dRes.status).toBe(409);
    expect(await dRes.json()).toEqual({ error: "needs_host" });
  }
  f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at,wiping) VALUES('v1','!managed','inc1',?,?,0)")
    .run(f.clock.now, f.clock.now);
  f.sql.prepare("UPDATE sync_accounts SET vault_id='v1',master_box='box',kek_version=1").run();
  f.sql.prepare("UPDATE vaults SET wiping=1 WHERE id='v1'").run();
  for (const purpose of ["switch_host", "wipe_cinema"] as const) {
    const wipingRes = await desktop.sendRequest(purpose, desktopSession);
    expect(wipingRes.status).toBe(409);
    expect(await wipingRes.json()).toEqual({ error: "cinema_wiping" });
  }
  expect(f.deliveries).toHaveLength(mailCount);
  expect(count("otp_window")).toBe(bucketCount);
});
