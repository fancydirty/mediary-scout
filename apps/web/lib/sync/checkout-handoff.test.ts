import { afterEach, expect, it, vi } from "vitest";
import { deviceSummary } from "./device-summary";
import { managedFixture, type ManagedFixture } from "./test-worker";
import { managedAction } from "./v2-actions";

vi.mock("server-only", () => ({}));
let test: ManagedFixture;
afterEach(async () => { await test?.close(); });

it.each(["desktop", "nas"] as const)("only includes the one-time handoff in the %s checkout fragment", async surface => {
  test = await managedFixture();
  const app = test.device(surface);
  await app.login();
  const tickets = new Set<string>();
  for (const plan of ["month", "year"] as const) {
    const reply = await app.s.action({ op: "checkout", plan });
    const url = new URL(reply.checkout!);
    expect(url.origin + url.pathname + url.search).toBe("https://sync-test.mediaryscout.app/checkout?plan=" + plan);
    expect(url.hash).toMatch(/^#t=[\w-]{43}$/);
    tickets.add(url.hash.slice(3));
    expect(JSON.stringify(test.f.routes)).not.toContain(url.hash.slice(3));
    expect(deviceSummary(reply)).not.toHaveProperty("checkout");
    expect(await app.s.accountView()).not.toHaveProperty("checkout");
  }
  expect(tickets.size).toBe(2);
  expect(test.f.routes.filter(r => r === "POST /v2/checkout/handoff")).toHaveLength(2);
  expect(test.f.devices.size).toBe(0);
  expect(test.f.routes.some(r => r.startsWith("POST /v2/orders"))).toBe(false);
  expect(managedAction.safeParse({ op: "checkout", plan: "year#t=untrusted" }).success).toBe(false);
});

it("falls back to email checkout on a failed or malformed handoff but never on failed authorization", async () => {
  test = await managedFixture();
  const app = test.device();
  await app.login();
  const regular = "https://sync-test.mediaryscout.app/checkout?plan=year";
  for (const reply of [new Response(null, { status: 503 }), Response.json({ ticket: "?t=invalid", expiresAt: test.f.clock.now + 1000 })]) {
    test.transport.mockImplementation((url, init) => String(url).endsWith("/handoff") ? Promise.resolve(reply) : test.f.transport(url, init));
    expect((await app.s.action({ op: "checkout" })).checkout).toBe(regular);
  }
  test.f.advance(30 * 86_400_000);
  await expect(app.s.action({ op: "checkout" })).rejects.toMatchObject({ status: 401 });
});
