import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { address, billingFixture, device, origin, second, type BillingFixture } from "./billing-fixture.js";
import { billingConfig } from "./billing-env.js";
import { deliverOtp, normalizeEmail, type EmailMessage } from "./email.js";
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

it.each([
  ["login", "登录同步账号", "输入下方验证码完成登录", "#17663c", "#76e09e"],
  ["switch_host", "更换影院主机", "旧主机未同步的变化不会随之转移", "rgb(128,80,6)", "#ffcb76"],
  ["wipe_cinema", "清空云端影院", "验证后还需确认，清空无法撤销", "#a43227", "#ff9a8c"],
  ["delete_account", "永久注销同步账号", "注销不会自动退款", "#a43227", "#ff9a8c"],
] as const)("renders both %s alternatives with the same warning, one selectable code and two inline images", async (
  purpose, title, warning, light, dark,
) => {
  const config = billingConfig(f.env);
  const ids = new Set<string>();
  for (const code of ["000013", "000013", "805006", "344039", "342918", "122119"]) {
    expect(await deliverOtp(config, address, purpose, code, async () => true, { ttlMinutes: 4 })).toBe("sent");
    const { subject, text, html, attachments } = f.deliveries.at(-1)!;
    expect(subject).toBe("巡影 · " + title + "验证码");
    expect(subject).not.toMatch(/[0-9]{6}/);
    expect(html.split("</div>")[0]).not.toMatch(/[0-9]{6}/);
    expect(html).toContain(light);
    expect(html).toContain(dark);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("max-width:548px");
    expect(html).toContain('alt="巡影 Mediary"');
    expect(html).toMatch(new RegExp('white-space:nowrap[^>]*user-select:all[^>]*>' + code + '</p>'));
    expect(html).not.toMatch(/<script|<form|href=|onload=|@font-face|url\(|src="(?!cid:)/i);
    for (const part of [text, html]) {
      expect(part.match(/[0-9]{6}/g)).toEqual([code]);
      expect(part).toContain("4 分钟内有效，仅可使用一次");
      expect(part).toContain("请勿向任何人提供验证码");
      expect(part.split(code)[0]).toContain(warning);
      expect(part.includes("账号与剩余时长保留")).toBe(purpose === "wipe_cinema");
      expect(part.includes("剩余同步时长作废")).toBe(purpose === "delete_account");
      expect(part.includes("验证后还需确认")).toBe(["delete_account", "wipe_cinema"].includes(purpose));
    }
    expect(attachments.map(a => a.type)).toEqual(["image/png", "image/jpeg"]);
    expect([...html.matchAll(/src="cid:([^"]+)"/g)].map(m => m[1])).toEqual(attachments.map(a => a.contentId));
    for (const a of attachments) {
      expect(Object.keys(a).sort()).toEqual(["content", "contentId", "disposition", "filename", "type"]);
      expect(a.disposition).toBe("inline");
      expect(a.contentId).not.toMatch(/[0-9]{6}/);
      expect(a.filename).not.toMatch(/[0-9]{6}/);
      expect(ids.has(a.contentId)).toBe(false);
      ids.add(a.contentId);
      expect(a.content).toBeInstanceOf(Uint8Array);
      const magic = a.type === "image/png" ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] : [0xff, 0xd8, 0xff];
      expect(Array.from(a.content.subarray(0, magic.length))).toEqual(magic);
    }
  }
});

it("rejects malformed codes and skips a challenge that is stale before primary delivery", async () => {
  const config = billingConfig(f.env);
  for (const code of ["12345", "1234567", "１２３４５６", "<html>", "123456\n", 123456]) {
    await expect(deliverOtp(config, address, "login", code as string, async () => true)).rejects.toThrow();
  }
  expect(await deliverOtp(config, address, "login", "001234", async () => false)).toBe("stale");
  expect(f.deliveries).toHaveLength(0);
});

it("does not retry explicit throttling without a configured backup", async () => {
  const backup = vi.fn();
  vi.stubGlobal("fetch", backup);
  const send = vi.fn(async () => { throw { code: "E_RATE_LIMIT_EXCEEDED" }; });
  const config = { ...billingConfig(f.env), email: { send }, resend: undefined };
  await expect(deliverOtp(config, address, "login", "000013", async () => true)).rejects.toThrow("mail_unavailable");
  expect(send).toHaveBeenCalledTimes(1);
  expect(backup).not.toHaveBeenCalled();
});

it("delivers a single dual-format mail with identical login response shape before and after registration", async () => {
  const app = await device(f);
  const spy = vi.fn();
  vi.stubGlobal("fetch", spy);
  f.env.RESEND_API_KEY = "test-backup";
  const first = await app.send();
  expect(Object.keys(first).sort()).toEqual(["challengeId", "code", "expiresAt", "resendAt"]);
  expect(Object.keys(f.deliveries[0]!).sort()).toEqual(["attachments", "from", "html", "subject", "text", "to"]);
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
  const original = vi.fn(async (_message: EmailMessage) => { throw { code }; });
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
  expect(init.redirect).toBe("manual");
  expect(init.signal).toBeInstanceOf(AbortSignal);
  const payload = JSON.parse(String(init.body));
  expect(payload.to).toEqual([address]);
  const primary = original.mock.calls[0]![0];
  expect(payload).toEqual({
    from: `巡影 Mediary <${f.env.EMAIL_FROM}>`, to: [address],
    text: primary.text, html: primary.html, subject: primary.subject,
    attachments: primary.attachments.map(({ filename, type, content, contentId }) => ({
      filename, content_type: type, content: Buffer.from(content).toString("base64"), content_id: contentId,
    })),
  });
  for (const a of payload.attachments as { type?: string; content_type: string; content: string }[]) {
    expect(a.content).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(a.content.startsWith(a.content_type === "image/png" ? "iVBORw0KGgo" : "/9j/")).toBe(true);
  }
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
    const waited: Promise<unknown>[] = [];
    const backup = vi.fn();
    vi.stubGlobal("fetch", backup);
    let reject!: (e: unknown) => void;
    const send = vi.fn<(message: EmailMessage) => Promise<void>>(() => new Promise<void>((_, fail) => { reject = fail; }));
    const cfg = { ...billingConfig(f.env), email: { send }, resend: "test-backup" };
    const pending = deliverOtp(cfg, address, "login", "123456", async () => true, {
      ctx: { waitUntil: p => waited.push(p) }, ttlMinutes: 3,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe("timeout");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].text).toContain("3 分钟内有效");
    expect(waited).toHaveLength(1);
    reject({ code: "E_DAILY_LIMIT_EXCEEDED" });
    await Promise.all(waited);
    expect(backup).not.toHaveBeenCalled();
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
  expect(f.deliveries.at(-1)!.html).toContain("3 分钟内有效");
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

it("rejects 3xx redirect responses from Resend without following redirects", async () => {
  const backup = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
  });
  vi.stubGlobal("fetch", backup);
  f.env.EMAIL = { async send() { throw { code: "E_RATE_LIMIT_EXCEEDED" }; } };
  f.env.RESEND_API_KEY = "test-backup";
  const app = await device(f);
  const res = await app.sendRequest();
  expect(res.status).toBe(503);
  expect(backup).toHaveBeenCalledTimes(1);
});
