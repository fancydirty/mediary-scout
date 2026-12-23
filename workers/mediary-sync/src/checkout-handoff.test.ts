import { afterEach, beforeEach, expect, it } from "vitest";
import { accountId, activeCinema, address, device, parallel, type Session } from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import { MINUTE } from "./store.js";
import { buyer, paymentsFixture, type PaymentsFixture } from "./waffo-fixture.js";

let f: PaymentsFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());

const path = "checkout/handoff";
async function issueFrom(app: Awaited<ReturnType<typeof device>>, session: Session, extra: Record<string, string> = {}) {
  return f.callV2("POST", path, {}, { ...app.headers(session), "X-Mediary-Challenge": session.actionChallenge,
    "X-Mediary-Signature": await app.sign(path, session.actionChallenge), ...extra });
}

async function issue(surface: "desktop" | "nas" = "desktop") {
  const app = await buyer(f, surface);
  const response = await issueFrom(app, app.session);
  expect(response.status).toBe(200);
  const { ticket, expiresAt } = await response.json();
  expect(ticket).toMatch(/^[\w-]{43}$/);
  expect(expiresAt).toBe(f.clock.now + 5 * MINUTE);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.has("Set-Cookie")).toBe(false);
  return { app, ticket: ticket as string, expiresAt: expiresAt as number };
}
const redeem = (ticket: unknown, headers: Record<string, string>) =>
  f.callV2("POST", path + "/redeem", { ticket }, headers);
async function rejected(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.has("Set-Cookie")).toBe(false);
  expect(await response.json()).toEqual({ ok: false });
}

it.each(["desktop", "nas"] as const)("hands a %s to an installation-bound checkout session without allocating or changing seats", async surface => {
  const { app, ticket } = await issue(surface);
  const web = await device(f, "portal");
  activeCinema(f.sql, accountId(f.sql), f.clock.now);
  const before = f.snapshot();
  expect(JSON.stringify(f.sql.prepare("SELECT * FROM checkout_handoffs").all())).not.toContain(ticket);
  const reply = await redeem(ticket, web.headers());
  expect(reply.status).toBe(200);
  const cookie = reply.headers.get("Set-Cookie")!;
  expect(cookie).toMatch(/^__Host-ms_session=ms2_[\w-]{43}; Path=\/; Max-Age=1800; Secure; HttpOnly; SameSite=Lax$/);
  const status = await reply.json();
  expect(status).toEqual({ ok: true, accountState: "active", email: address, csrfToken: expect.stringMatching(/^[a-f0-9]{64}$/),
    passEnd: expect.any(Number), serverTime: f.clock.now });
  const s = await web.refresh({ ...status, cookie: cookie.split(";")[0] } as Session);
  expect(s.rights).toEqual({ mayBill: true, mayRequestOwnDeletion: false });
  expect(s).not.toHaveProperty("cinema");
  expect((await (await device(f, "portal")).me(s)).status).toBe(401);
  expect((await web.sendRequest("delete_account", s)).status).toBe(403);
  expect((await issueFrom(web, s)).status).toBe(403);
  const consent = app.consent("year");
  const headers = { ...web.headers(s), "X-Mediary-Challenge": s.actionChallenge,
    "X-Mediary-Signature": await web.sign("orders/create", consent.plan, consent.requestId, consent.termsRev,
      consent.privacyRev, consent.acceptedAt, s.actionChallenge) };
  expect((await f.callV2("POST", "orders", consent, headers)).status).toBe(201);
  expect((await f.callV2("GET", "orders", undefined, web.headers(s))).status).toBe(200);
  expect((await web.logout(await web.refresh(s))).status).toBe(204);
  expect(f.snapshot()).toEqual(before);
  expect(f.deliveries).toHaveLength(1);
  await rejected(await redeem(ticket, web.headers()));
});

it("accepts only native billing installations with a valid unused action proof, and rate limits issuance", async () => {
  const { app } = await issue();
  expect((await issueFrom(app, app.session)).status).toBe(409);
  const fresh = await app.refresh(app.session);
  expect((await issueFrom(app, fresh, { "X-Mediary-Signature": await app.sign("logout", fresh.actionChallenge) })).status).toBe(401);
  expect((await f.callV2("POST", path, {}, app.headers())).status).toBe(401);
  for (const surface of ["portal", "mobile"] as const) {
    f.advance();
    const other = await buyer(f, surface);
    expect((await issueFrom(other, other.session)).status).toBe(403);
  }
  for (let i = 0; i < 6; i++) expect((await issueFrom(app, await app.refresh(app.session))).status).toBe(200);
  const limited = await issueFrom(app, await app.refresh(app.session));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
});

it("checks exact portal origin, proof and pre-login CSRF before consuming, and admits exactly one concurrent redeem", async () => {
  const { ticket } = await issue();
  const web = await device(f, "portal"), headers = web.headers();
  expect((await redeem(ticket, { ...headers, Origin: "https://mediaryscout.app" })).status).toBe(403);
  expect((await redeem(ticket, { ...headers, "X-Mediary-CSRF": "" })).status).toBe(403);
  expect((await redeem(ticket, { ...headers, "X-Mediary-Client-Proof": "" })).status).toBe(401);
  expect((await f.callV2("POST", path + "/redeem?t=invalid", { ticket }, headers)).status).toBe(400);
  expect((await f.callV2("POST", path + "/redeem", { ticket, clientProof: web.clientProof }, headers)).status).toBe(400);
  const replies = await parallel(10, async () => redeem(ticket, (await device(f, "portal")).headers()));
  expect(replies.filter(r => r.headers.has("Set-Cookie"))).toHaveLength(1);
  for (const response of replies.filter(r => !r.headers.has("Set-Cookie"))) await rejected(response);
  expect(f.sql.prepare("SELECT count(*) FROM login_sessions WHERE surface='portal'").pluck().get()).toBe(1);
  expect(f.sql.prepare("SELECT count(*) FROM device_slots").pluck().get()).toBe(0);
});

it("returns the same answer for expired, malformed, unknown and revoked tickets and prunes expired rows", async () => {
  const { app, ticket, expiresAt } = await issue();
  const web = await device(f, "portal");
  for (const invalid of [null, "", "z".repeat(43), ticket + "!", 1]) await rejected(await redeem(invalid, web.headers()));
  f.advance(5 * MINUTE);
  expect(f.clock.now).toBe(expiresAt);
  await rejected(await redeem(ticket, web.headers()));
  const next = await (await issueFrom(app, await app.refresh(app.session))).json();
  await maintain(f.store, f.bucket, f.clock.now);
  expect(f.sql.prepare("SELECT expires_at FROM checkout_handoffs").all()).toEqual([{ expires_at: next.expiresAt }]);
  expect((await app.logout(await app.refresh(app.session))).status).toBe(204);
  await rejected(await redeem(next.ticket, web.headers()));
});

it("rolls back ticket consumption on a failed session insert and blocks a wipe at both edges", async () => {
  const { app, ticket } = await issue();
  const web = await device(f, "portal");
  f.sql.exec("CREATE TRIGGER fault BEFORE INSERT ON login_sessions BEGIN SELECT RAISE(ABORT,'fault'); END");
  expect((await redeem(ticket, web.headers())).status).toBe(503);
  f.sql.exec("DROP TRIGGER fault");
  expect(f.sql.prepare("SELECT used_at FROM checkout_handoffs").pluck().get()).toBeNull();
  activeCinema(f.sql, accountId(f.sql), f.clock.now);
  f.sql.exec("UPDATE vaults SET wiping=1");
  await rejected(await redeem(ticket, web.headers()));
  expect((await issueFrom(app, await app.refresh(app.session))).status).toBe(403);
  expect(f.sql.prepare("SELECT count(*) FROM login_sessions").pluck().get()).toBe(1);
});

it("never retains a ticket across account deletion", async () => {
  const { app, ticket } = await issue();
  const web = await device(f, "portal");
  expect((await app.remove(app.session, await app.intent(await app.refresh(app.session)))).status).toBe(202);
  await f.flush();
  await rejected(await redeem(ticket, web.headers()));
  expect(f.sql.prepare("SELECT count(*) FROM checkout_handoffs").pluck().get()).toBe(0);
  expect(f.sql.pragma("foreign_key_check")).toEqual([]);
});
