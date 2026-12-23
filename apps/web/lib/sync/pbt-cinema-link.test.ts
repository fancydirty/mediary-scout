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
    expect(test.f.count("v2_members")).toBe(1);
    expect(test.f.routes.join(" ")).not.toContain(ticket);
  }), { numRuns: 16, seed: 520510 });
});

it("exposes only QR pixels, limits the joined profile to viewing, and denies a second installation", async () => {
  test = await managedFixture();
  const host = test.device();
  await host.start();
  const qr = await host.s.action({ op: "quick" });
  const ui = await host.s.accountView(qr);
  expect(ui.qr?.image.startsWith("data:image/png;base64,")).toBe(true);
  expect(JSON.stringify(ui)).not.toContain(qr.quick!.ticket);
  const viewer = test.device();
  const grant = await viewer.s.action({ op: "redeem", ticket: qr.quick!.ticket });
  expect(grant).toMatchObject({ role: "viewer", mayBill: false, mayRequestOwnDeletion: false });
  const second = test.device();
  await expect(second.s.action({ op: "redeem", ticket: qr.quick!.ticket })).rejects.toMatchObject({ code: "ticket_expired" });
  for (const request of [{ op: "checkout" }, { op: "challenge", purpose: "delete_account" }, { op: "quick" },
    { op: "remove", slot: await host.slot() }] as const) await expect(viewer.s.action(request)).rejects.toThrow();
  expect(JSON.stringify(await viewer.s.accountView())).not.toMatch(/email"|@|ticket|masterKey|deviceSession|checkout|orders/);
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
  expect(test.f.count("quick_logins")).toBe(0);
  await host.s.action({ op: "remove", slot: guests[1]!.devices!.find(d => d.self)!.slot });
  expect((await host.s.action({ op: "quick" })).quick).toBeDefined();
});
