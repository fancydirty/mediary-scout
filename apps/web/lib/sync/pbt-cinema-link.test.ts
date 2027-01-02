import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { managedAction } from "./v2-actions";
import { deviceSummary, isTrialOnly } from "./device-summary";

vi.mock("server-only", () => ({}));
let test: ManagedFixture;
afterEach(async () => { await test?.close(); });

it("keeps trial metadata scoped to the control session across OTP, QR, restart, checkout and lease refresh", async () => {
  test = await managedFixture();
  const { f } = test;
  const trialEndsAt = f.state.passEnd = f.clock.now + 7 * 86_400_000;
  let field: number | undefined = trialEndsAt;
  test.transport.mockImplementation(async (url, init) => {
    const res = await f.transport(url, init);
    if (!res.ok || !/\/(otp\/verify|me|quick-logins\/redeem)$/.test(String(url))) return res;
    const body = await res.json();
    (body.account ?? body).trialEndsAt = field;
    return Response.json(body);
  });
  const host = test.device("nas");
  const login = await host.login();
  expect(login).toMatchObject({ trialEndsAt, passEnd: trialEndsAt });
  field = undefined;
  const legacy = await host.s.action({ op: "check" });
  expect(legacy).not.toHaveProperty("trialEndsAt");
  expect(legacy.detailsRevision).not.toBe(login.detailsRevision);
  field = trialEndsAt;
  await host.s.action({ op: "check" });
  const mounted = await host.s.action({ op: "start", driveModes: {} });
  expect(isTrialOnly(deviceSummary(mounted))).toBe(true);
  const viewer = test.device();
  const issued = await host.s.action({ op: "quick" });
  const joined = await viewer.s.action({ op: "redeem", ticket: issued.quick!.ticket });
  expect(joined.trialEndsAt).toBe(trialEndsAt);
  await viewer.s.close();
  const reopened = viewer.open();
  expect((await reopened.accountView()).trialEndsAt).toBe(trialEndsAt);
  f.advance();
  f.pay();
  // The receipt can arrive through /me or a signed device refresh first.
  const checkout = await host.s.action({ op: "checkout" });
  expect(isTrialOnly(checkout)).toBe(false);
  expect(checkout.access).toEqual(mounted.access);
  const synced = await reopened.action({ op: "check" });
  expect(synced.passEnd).toBe(f.state.passEnd);
  expect(isTrialOnly(synced)).toBe(false);
  expect((await host.s.action({ op: "check" })).passEnd).toBe(f.state.passEnd);
  await reopened.action({ op: "leave" });
  expect(await reopened.summary()).not.toHaveProperty("trialEndsAt");
  field = undefined;
  await reopened.action({ op: "send", email: "second@example.org" });
  expect(await reopened.action({ op: "verify", code: test.code() })).not.toHaveProperty("trialEndsAt");
});

it("binds each new QR to an active host and a single 120s window, revocable before use", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 42 }), fc.boolean(), async (index, revoke) => {
    const { quick } = await host.s.action({ op: "quick" });
    expect(quick!.expiresAt - test.f.clock.now).toBe(120_000);
    const ticket = quick!.ticket;
    const phone = await test.f.app("mobile");
    const tampered = ticket.slice(0, index) + (ticket[index] === "a" ? "b" : "a") + ticket.slice(index + 1);
    await expect(phone.client.redeem(tampered)).rejects.toMatchObject({ code: "ticket_expired" });
    if (revoke) await host.s.action({ op: "revoke-quick" });
    else test.f.advance(120000);
    await expect(phone.client.redeem(ticket)).rejects.toMatchObject({ code: "ticket_expired" });
    expect(test.f.devices.size).toBe(1);
    expect(test.f.routes.join(" ")).not.toContain(ticket);
  }), { numRuns: 16, seed: 520510 });
});

it("exposes only QR pixels and persists holder access on the viewer without exposing either token", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  const qr = await host.s.action({ op: "quick" });
  const ui = await host.s.accountView(qr);
  expect(ui.qr?.image.startsWith("data:image/png;base64,")).toBe(true);
  expect(JSON.stringify(ui)).not.toContain(qr.quick!.ticket);
  const viewer = test.device();
  const grant = await viewer.s.action({ op: "redeem", ticket: qr.quick!.ticket });
  expect(grant).toMatchObject({ role: "viewer", mayBill: true, mayRequestOwnDeletion: true, needsEmail: false });
  expect(JSON.stringify(grant)).not.toMatch(/email"|@|ms2_|sessionToken|deviceSessionToken|masterKey/);
  const second = test.device();
  await expect(second.s.action({ op: "redeem", ticket: qr.quick!.ticket })).rejects.toMatchObject({ code: "ticket_expired" });
  for (const request of [{ op: "quick" }, { op: "delete-account", proof: "missing", confirm: true },
    { op: "remove", slot: await host.slot() }] as const) await expect(viewer.s.action(request)).rejects.toThrow();
  const details = await viewer.s.accountView();
  expect(details.email).toBe(test.address);
  expect(JSON.stringify(details)).not.toMatch(/ticket|masterKey|deviceSession|ms2_|sessionToken|actionChallenge|checkout/);
  await viewer.s.close();
  const reopened = viewer.open();
  await reopened.start();
  expect(await reopened.accountView()).toMatchObject({ email: test.address, mayRequestOwnDeletion: true, role: "viewer" });
  await expect(reopened.action({ op: "checkout" })).resolves.toMatchObject({ checkout: expect.stringContaining("#t=") });
  await expect(reopened.action({ op: "challenge", purpose: "delete_account" })).resolves.toHaveProperty("resendAt");
  expect(test.f.routes.every(r => r.includes(" /v2/"))).toBe(true);
  expect(managedAction.safeParse({ op: "redeem", ticket: "mediary-sync://link?v=1" }).success).toBe(false);
});

it("R1.03 denies issuance at holder expiry with a valid host lease, allows cleanup and resumes after verification", async () => {
  test = await managedFixture();
  const host = test.device("nas");
  await host.start();
  const day = 86_400_000;
  test.f.state.passEnd += 7 * day;
  test.f.advance(30 * day - 10_000);
  await host.s.action({ op: "sync" });
  const issued = await host.s.action({ op: "quick" });
  expect(issued.quick).toBeDefined();
  test.f.advance(10_000);
  const expired = await host.s.summary();
  expect(expired).toMatchObject({ mayRequestOwnDeletion: false, access: { view: "cinema", role: "host" } });
  const before = test.f.routes.length;
  await expect(host.s.action({ op: "quick" }, expired.scope).then(() => "issued"))
    .rejects.toMatchObject({ status: 401, code: "email_required" });
  expect(test.f.routes.slice(before)).not.toContain("POST /v2/quick-logins");
  expect(test.f.hasTicket).toBe(true);
  await host.s.action({ op: "revoke-quick" }, expired.scope);
  expect(test.f.hasTicket).toBe(false);
  const verified = await host.login();
  expect(verified.mayRequestOwnDeletion).toBe(true);
  await expect(host.s.action({ op: "quick" }, verified.scope)).resolves.toHaveProperty("quick");
  await host.s.action({ op: "revoke-quick" });
});

it("R1.03 rejects a direct quick request before any control session exists", async () => {
  test = await managedFixture();
  const host = test.device("nas");
  await expect(host.s.action({ op: "quick" })).rejects.toMatchObject({ status: 401, code: "email_required" });
  expect(test.f.routes).toEqual([]);
});

it("R1.03 checks the live holder when a still-cached control session was revoked", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  test.transport.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v2/devices" && new Headers(init?.headers).has("Authorization")) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    return test.f.transport(url, init);
  });
  await expect(host.s.action({ op: "quick" }).then(() => "issued")).rejects.toMatchObject({ status: 401 });
  expect(test.f.hasTicket).toBe(false);
  expect((await host.s.summary()).access.view).toBe("cinema");
});

it("refuses to issue a QR at capacity even if the local roster is stale", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  const guests = [];
  for (let i = 0; i < 4; i++) {
    const guest = test.device();
    const qr = (await host.s.action({ op: "quick" })).quick!;
    guests.push(await guest.s.action({ op: "redeem", ticket: qr.ticket }));
  }
  expect(guests.at(-1)?.devices).toHaveLength(5);
  await expect(host.s.action({ op: "quick" })).rejects.toMatchObject({ code: "device_limit_reached" });
  expect(test.f.hasTicket).toBe(false);
  await host.s.action({ op: "remove", slot: guests[1]!.devices!.find(d => d.self)!.slot });
  expect((await host.s.action({ op: "quick" })).quick).toBeDefined();
});
