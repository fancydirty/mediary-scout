import { afterEach, beforeEach, expect, it } from "vitest";
import { accountId, activeCinema, address, billingFixture, device, origin, type BillingFixture } from "./billing-fixture.js";
import worker from "./index.js";
import { DAY, MINUTE } from "./store.js";
import { now, token } from "./test-fixture.js";

let f: BillingFixture;
beforeEach(() => { f = billingFixture(); });
afterEach(() => f.close());

it.each(["nas", "desktop", "portal"] as const)("establishes an isolated %s control session without provisioning a vault", async surface => {
  const app = await device(f, surface);
  const s = await app.login("  Test.Person+sync@EXAMPLE.ORG  ");
  expect(s).toMatchObject({ surface, email: address, revision: 0, accountState: "inactive", passEnd: 0,
    sessionExpiresAt: now + 30 * MINUTE, rights: { mayBill: true, mayRequestOwnDeletion: true } });
  expect(Boolean(s.sessionToken)).toBe(surface !== "portal");
  expect(Boolean(s.cookie)).toBe(surface === "portal");
  const me = await app.me(s);
  expect(me.status).toBe(200);
  expect(me.headers.get("Cache-Control")).toBe("no-store");
  expect(me.headers.has("Access-Control-Allow-Origin")).toBe(false);
  expect(await me.json()).toMatchObject({ email: address, serverTime: now, surface });
  expect(f.snapshot().vaults).toEqual([]);
  expect(f.sql.prepare("SELECT typeof(email_box) AS storage,length(email_tag) AS n FROM sync_accounts").get())
    .toEqual({ storage: "blob", n: 64 });
  expect((await app.me(s, { Authorization: "Bearer " + token })).status).toBe(401);
  expect((await f.call("GET", "/status", { token: s.sessionToken ?? s.cookie! })).status).toBe(401);
  const other = await device(f, surface);
  expect((await other.me(s)).status).toBe(401);
  expect((await app.logout(s)).status).toBe(204);
  expect((await app.me(s)).status).toBe(401);
  expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(1);
});

it("does not create accounts on mobile, but verified existing holders can delete even without a pass", async () => {
  const phone = await device(f, "mobile");
  const unknown = await phone.login();
  expect(unknown).toMatchObject({ accountState: "unknown", rights: { mayRequestOwnDeletion: false, mayBill: false } });
  expect(unknown.sessionToken).toBeUndefined();
  expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
  expect(f.sql.prepare("SELECT count(*) FROM login_sessions").pluck().get()).toBe(0);
  f.advance();
  const pc = await device(f);
  const desktop = await pc.login();
  f.advance();
  const s = await phone.login();
  expect(s.rights).toEqual({ mayRequestOwnDeletion: true, mayBill: false });
  const proof = await phone.intent(s);
  expect((await pc.me(desktop)).status).toBe(200);
  const accepted = await phone.remove(s, proof);
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toMatchObject({ receipt: proof.receipt });
  expect(await (await f.status(proof.receipt)).json()).toEqual({ state: "done", acceptedAt: f.clock.now,
    doneAt: f.clock.now, message: "账号已注销" });
  expect((await pc.me(desktop)).status).toBe(401);
  expect((await phone.me(s)).status).toBe(401);
  expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
  expect(f.bucket.calls).toBe(0);
  f.advance(7 * DAY);
  expect((await f.status(proof.receipt)).status).toBe(401);
});

it("binds the portal cookie to the exact origin, CSRF token and installation on every change", async () => {
  const web = await device(f, "portal");
  for (const Origin of ["https://mediaryscout.app", origin + ".example.org", "null", ""]) {
    expect((await web.sendRequest("login", undefined, address, { Origin })).status).toBe(403);
  }
  expect((await web.sendRequest("login", undefined, address, { "X-Mediary-CSRF": "" })).status).toBe(403);
  const sent = await web.send();
  const response = await web.verify(sent);
  const cookie = response.headers.get("Set-Cookie")!;
  expect(cookie).toMatch(/^__Host-ms_session=ms2_[\w-]{43}; Path=\/; Max-Age=1800; Secure; HttpOnly; SameSite=Lax$/);
  const s = { ...await response.json(), cookie: cookie.split(";")[0] };
  expect(s.sessionToken).toBeUndefined();
  expect((await web.logout(s, { "X-Mediary-CSRF": "login" })).status).toBe(403);
  expect((await web.logout(s, { Origin: "https://mediaryscout.app" })).status).toBe(403);
  expect((await web.me(s, { Cookie: s.cookie + "; " + s.cookie })).status).toBe(401);
  expect((await web.me(s, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  const result = await web.logout(s);
  expect(result.status).toBe(204);
  expect(result.headers.get("Set-Cookie")).toContain("Max-Age=0");
});

it("accepts a bodyless logout carrying an empty stream without Content-Type", async () => {
  const web = await device(f, "portal");
  const s = await web.login();
  const emptyStream = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    body: emptyStream,
    duplex: "half",
    headers: {
      Origin: origin,
      Cookie: s.cookie!,
      "X-Mediary-Client-Proof": web.clientProof,
      "X-Mediary-CSRF": s.csrfToken!,
      "X-Mediary-Challenge": s.actionChallenge,
      "X-Mediary-Signature": await web.sign("logout", s.actionChallenge),
    },
  };
  const response = await worker.fetch(new Request(origin + "/v2/logout", init), f.env, f.ctx);
  expect(response.status).toBe(204);
  expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
});

it("separates native tokens, browser credentials, invalid installation signatures and expiration", async () => {
  const app = await device(f);
  const s = await app.login();
  expect((await app.me(s, { Origin: origin })).status).toBe(403);
  expect((await app.me(s, { Cookie: "__Host-ms_session=" + s.sessionToken })).status).toBe(401);
  expect((await app.logout(s, { "X-Mediary-Signature": await app.sign("different", s.actionChallenge) })).status).toBe(401);
  f.advance(5 * MINUTE);
  expect((await app.logout(s)).status).toBe(401);
  f.advance(25 * MINUTE - 1);
  expect((await app.me(s)).status).toBe(200);
  f.advance(1);
  expect((await app.me(s)).status).toBe(401);
});

it("logs a host out of its own slot and control plane without erasing the cinema or another installation", async () => {
  const host = await device(f);
  const session = await host.login();
  const tag = f.sql.prepare("SELECT client_tag FROM login_sessions").pluck().get() as string;
  const vault = activeCinema(f.sql, accountId(f.sql), f.clock.now, undefined, tag);
  f.advance();
  const portal = await device(f, "portal");
  const web = await portal.login();
  expect((await portal.logout(web)).status).toBe(204);
  expect(f.sql.prepare("SELECT count(*) FROM v2_data_sessions").pluck().get()).toBe(2);
  expect((await host.logout(session)).status).toBe(204);
  expect(f.sql.prepare("SELECT owner_slot,host_epoch,last_host_slot FROM vaults WHERE id=?").get(vault))
    .toEqual({ owner_slot: null, host_epoch: 2, last_host_slot: "host" });
  expect(f.sql.prepare("SELECT session_hash,evicted_at FROM device_slots WHERE slot='host'").get())
    .toEqual({ session_hash: null, evicted_at: f.clock.now });
  expect(f.sql.prepare("SELECT evicted_at FROM device_slots WHERE slot='phone'").pluck().get()).toBeNull();
  expect(f.sql.prepare("SELECT count(*) FROM quick_logins").pluck().get()).toBe(0);
  expect(f.sql.prepare("SELECT count(*) FROM records").pluck().get()).toBe(1);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(1);
  expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(0);
});

it("does not reveal or send data when the bound email box is corrupt", async () => {
  const app = await device(f);
  const s = await app.login();
  f.advance();
  f.sql.exec("UPDATE sync_accounts SET email_box=zeroblob(40)");
  expect((await app.me(s)).status).toBe(503);
  expect((await app.sendRequest("delete_account", s)).status).toBe(503);
  expect(f.deliveries).toHaveLength(1);
  expect(f.sql.prepare("SELECT count(*) FROM deletion_intents").pluck().get()).toBe(0);
});
