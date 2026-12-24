import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { managedAction } from "./v2-actions";

vi.mock("server-only", () => ({}));
let test: ManagedFixture;
afterEach(async () => { await test?.close(); });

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
