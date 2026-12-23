import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { address, billingFixture, device, origin, second, type BillingFixture } from "./billing-fixture.js";
import { billingConfig } from "./billing-env.js";
import { normalizeEmail } from "./email.js";
import type { Env } from "./index.js";
import worker from "./index.js";
import { DAY, MINUTE } from "./store.js";

let f: BillingFixture;
beforeEach(() => { f = billingFixture(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  f.close();
});

it("normalizes outer whitespace and ASCII case while preserving dots and plus-tags", () => {
  expect(normalizeEmail("  Test.Person+sync@EXAMPLE.ORG  ")).toBe(address);
  expect(normalizeEmail("Lin@example.com")).toBe(normalizeEmail("lin@example.com"));
  expect(normalizeEmail("testperson+sync@example.org")).not.toBe(address);
  for (const invalid of ["", "x", "a@@example.org", "a@localhost", ".x@a.b", "x.@a.b", "x..y@example.org",
    "x@example.23", "x@-dash.com", "x@dash-.com", "x@under_score.com", "a@b..com", "x @a.b", "a@b.c\r\n",
    "user <a@b.com>", "a@b.com,me@there.net", "a\r\nBcc: b@example.org", "a".repeat(65) + "@b.com",
    "a@" + "x".repeat(64) + ".org", "foo@exаmple.org", null, 9]) {
    expect(() => normalizeEmail(invalid)).toThrow("invalid_email");
  }
});

it("fails closed on missing bindings, weak or shared secrets, mixed environments and bad budgets", async () => {
  const app = await device(f);
  const original = { ...f.env };
  for (const field of ["DB", "BLOBS", "MEDIARY_SYNC_REQUIRE_DEVICE", "EMAIL_FROM", "OTP_DAILY_BUDGET", "SYNC_ORIGIN",
    "EMAIL_INDEX_KEY", "EMAIL_BOX_KEY", "OTP_HMAC_KEY", "RATE_LIMIT_KEY", "SESSION_KEY", "TEST_EMAIL_ALLOWLIST"] as const) {
    delete f.env[field];
    expect((await app.sendRequest()).status).toBe(503);
    Object.assign(f.env, original);
  }
  for (const patch of [{ MEDIARY_SYNC_REQUIRE_DEVICE: "0" }, { SYNC_ORIGIN: "https://sync.mediaryscout.app" },
    { OTP_DAILY_BUDGET: "0" }, { OTP_DAILY_BUDGET: "1x" }, { OTP_DAILY_BUDGET: 1.5 }, { EMAIL_INDEX_KEY: "weak" },
    { SESSION_KEY: original.EMAIL_BOX_KEY }, { MEDIARY_SYNC_ENV: "staging" }, { TEST_EMAIL_ALLOWLIST: "*" },
    { TEST_EMAIL_ALLOWLIST: "  " }, { TEST_EMAIL_ALLOWLIST: address + ",*" }, { EMAIL_FROM: "foo@example.org" }]) {
    Object.assign(f.env, patch);
    expect((await app.sendRequest()).status).toBe(503);
    Object.assign(f.env, original);
  }
  delete f.env.MEDIARY_SYNC_ENV;
  expect((await app.sendRequest()).status).toBe(404);
  expect((await worker.fetch(new Request("https://self.test/v1/hello"), f.env)).status).toBe(200);
  expect(f.deliveries).toHaveLength(0);
  expect(f.sql.prepare("SELECT count(*) FROM otp_window").pluck().get()).toBe(0);
});

it("requires an exact test recipient, rejects oversized bodies and never offers a v2 cross-origin preflight", async () => {
  const app = await device(f);
  f.env.TEST_EMAIL_ALLOWLIST = JSON.stringify([address]);
  for (const to of [second, address.replace("person", "other"), address + ".example.org", address.replace("+sync", "")]) {
    expect((await app.sendRequest("login", undefined, to)).status).toBe(403);
  }
  expect((await f.callV2("POST", "otp/send", { clientProof: app.clientProof, purpose: "login", email: address,
    surface: "desktop" }, {}, "https://sync.mediaryscout.app")).status).toBe(403);
  expect((await f.callV2("POST", "otp/send", { clientProof: app.clientProof, padding: "x".repeat(5000) })).status).toBe(413);
  expect((await f.callV2("POST", "otp/send", {}, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await f.callV2("POST", "otp/send?email=forbidden", {})).status).toBe(400);
  const preflight = await f.callV2("OPTIONS", "otp/send");
  expect(preflight.status).toBe(404);
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(f.deliveries).toHaveLength(0);
  expect((await app.sendRequest()).status).toBe(202);
});

it("delivers a plain text code once, with identical login response shape before and after registration", async () => {
  const app = await device(f);
  const spy = vi.fn();
  vi.stubGlobal("fetch", spy);
  f.env.RESEND_API_KEY = "test-backup";
  const first = await app.send();
  expect(Object.keys(first).sort()).toEqual(["challengeId", "code", "expiresAt", "resendAt"]);
  expect(Object.keys(f.deliveries[0]!).sort()).toEqual(["from", "subject", "text", "to"]);
  const message = f.deliveries[0]!;
  expect(message.to).toBe(address);
  expect(message.from.email).toBe(f.env.EMAIL_FROM);
  expect(message.text.match(/\b\d{6}\b/g)).toHaveLength(1);
  expect(message.text).not.toMatch(/https?:|<|>|@/);
  expect(message.subject).not.toContain(first.code);
  expect(first.challengeId).not.toContain(address);
  expect((await app.verify(first)).status).toBe(200);
  f.advance();
  const next = await app.send();
  expect(Object.keys(next).sort()).toEqual(Object.keys(first).sort());
  expect(next.challengeId).not.toBe(first.challengeId);
  expect(spy).not.toHaveBeenCalled();
  const stored = f.sql.prepare("SELECT * FROM otp_challenges").all() as { id: string; code_mac: string }[];
  for (const row of stored) {
    expect(row.code_mac).toMatch(/^[0-9a-f]{64}$/);
    expect(row.id).not.toBe(first.challengeId);
  }
  expect(JSON.stringify(stored)).not.toContain(address);
  expect(JSON.stringify(f.sql.prepare("SELECT * FROM sync_accounts").all())).not.toContain(address);
});

it.each(["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED"])("uses the same code on explicit CF rejection %s", async code => {
  const original = vi.fn(async () => { throw { code }; });
  const backup = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", backup);
  f.env.EMAIL = { send: original };
  f.env.RESEND_API_KEY = "test-backup";
  const app = await device(f);
  const result = await app.sendRequest();
  expect(result.status).toBe(202);
  expect(original).toHaveBeenCalledTimes(1);
  expect(backup).toHaveBeenCalledTimes(1);
  const [url, init] = backup.mock.calls[0]!;
  expect(url).toBe("https://api.resend.com/emails");
  expect(init.redirect).toBe("error");
  expect(init.signal).toBeInstanceOf(AbortSignal);
  const payload = JSON.parse(String(init.body));
  expect(payload.to).toEqual([address]);
  expect(payload.text).toBe(vi.mocked(f.env.EMAIL.send).mock.calls[0]![0].text);
  const sent = { ...await result.json(), code: /\b\d{6}\b/.exec(payload.text)![0] };
  expect((await app.verify(sent)).status).toBe(200);
});

it("never uses the backup for policy errors or an absent primary, and keeps challengeId on timeout", async () => {
  const backup = vi.fn();
  vi.stubGlobal("fetch", backup);
  f.env.RESEND_API_KEY = "test-backup";
  const app = await device(f);
  delete f.env.EMAIL;
  expect((await app.sendRequest()).status).toBe(503);
  for (const code of ["E_RECIPIENT_SUPPRESSED", "E_RECIPIENT_NOT_ALLOWED", "E_DELIVERY_FAILED", "E_INTERNAL_SERVER_ERROR", "unknown"]) {
    f.env.EMAIL = { async send() { throw { code, message: "sensitive details" }; } };
    const result = await app.sendRequest();
    expect(result.status).toBe(503);
    expect(result.headers.get("Retry-After")).toBe("60");
    f.advance();
  }
  f.advance(60 * 60 * 1000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let started!: () => void;
  const sendStarted = new Promise<void>(resolve => { started = resolve; });
  f.env.EMAIL = { send: () => { started(); return new Promise<void>(() => {}); } };
  const timedOut = app.sendRequest();
  await sendStarted;
  await vi.advanceTimersByTimeAsync(5000);
  const res = await timedOut;
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({ challengeId: expect.any(String) });
  expect(backup).not.toHaveBeenCalled();

  vi.useRealTimers();
  f.advance();
  f.env.EMAIL = { async send() { throw { code: "E_RATE_LIMIT_EXCEEDED" }; } };
  const abortError = new DOMException("aborted", "TimeoutError");
  backup.mockRejectedValueOnce(abortError);
  const backupTimedOut = await app.sendRequest();
  expect(backupTimedOut.status).toBe(202);
  expect(await backupTimedOut.json()).toMatchObject({ challengeId: expect.any(String) });

  f.advance();
  backup.mockResolvedValueOnce(new Response("{}", { status: 500 }));
  expect((await app.sendRequest()).status).toBe(503);
});

it("does not deliver a queued backup after revocation and emits no request or provider details", async () => {
  const backup = vi.fn();
  vi.stubGlobal("fetch", backup);
  const loggers = ["log", "info", "warn", "error", "debug"] as const;
  const spies = loggers.map(k => vi.spyOn(console, k).mockImplementation(() => {}));
  const app = await device(f);
  f.env.RESEND_API_KEY = "test-backup";
  f.env.EMAIL = { async send(message) {
    f.sql.exec("DELETE FROM otp_challenges");
    throw { code: "E_RATE_LIMIT_EXCEEDED", message: message.to + message.text };
  } };
  expect((await app.sendRequest()).status).toBe(409);
  expect(backup).not.toHaveBeenCalled();
  f.advance();
  f.env.EMAIL = { async send(message) { throw new Error(message.to + message.text + origin); } };
  const response = await app.sendRequest();
  expect(await response.json()).toEqual({ error: "mail_unavailable" });
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it("accepts a complete production configuration without accessing any external service", () => {
  const prod: Env = { ...f.env, MEDIARY_SYNC_ENV: "prod", SYNC_ORIGIN: "https://sync.mediaryscout.app" };
  delete prod.TEST_EMAIL_ALLOWLIST;
  expect(billingConfig(prod).recipients).toBeNull();
});

it("keeps an in-flight timed-out primary send alive with waitUntil without issuing a second send", async () => {
  vi.useFakeTimers();
  try {
    const { deliverOtp } = await import("./email.js");
    const waited: Promise<unknown>[] = [];
    const send = vi.fn<(message: import("./email.js").EmailMessage) => Promise<void>>(() => new Promise<void>(() => undefined));
    const cfg = { ...billingConfig(f.env), email: { send } };
    const pending = deliverOtp(cfg, address, "login", "123456", async () => true, {
      ctx: { waitUntil: p => waited.push(p) }, ttlMinutes: 3,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe("timeout");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].text).toContain("3 分钟内有效");
    expect(waited).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it("caps session-bound OTP expiresAt to session.expires_at and binds review scope into challengeContext", async () => {
  const app = await device(f, "desktop");
  const session = await app.login();
  f.advance(27 * MINUTE);
  const refreshed = await app.refresh(session);
  const res = await app.sendRequest("delete_account", refreshed);
  expect(res.status).toBe(202);
  const body = await res.json() as { expiresAt: number };
  expect(body.expiresAt).toBe(session.sessionExpiresAt);
  expect(body.expiresAt).toBeLessThan(f.clock.now + 10 * MINUTE);
  expect(f.deliveries.at(-1)!.text).toContain("3 分钟内有效");
});

it("still executes scheduled storage erasure when OTP_HMAC_KEY is invalid while reporting config error cause", async () => {
  const { managed } = await import("./billing-fixture.js");
  managed(f, "expired-vault", f.clock.now - 181 * DAY);
  const brokenEnv: Env = { ...f.env, OTP_HMAC_KEY: "short" };
  const jobs: Promise<unknown>[] = [];
  worker.scheduled({ scheduledTime: f.clock.now }, brokenEnv, { waitUntil: p => jobs.push(p) });
  await expect(Promise.all(jobs)).rejects.toThrow("maintenance incomplete");
  expect(f.sql.prepare("SELECT count(*) FROM vaults WHERE id='expired-vault'").pluck().get()).toBe(0);
});
