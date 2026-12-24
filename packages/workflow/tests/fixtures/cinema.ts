import { vi } from "vitest";
import { createInProcessSyncWorker } from "../../src/mobile-testing/index.js";
import { reject, reply } from "../../src/mobile-testing/mailbox.js";
import { createInstallationProof, installationNonce, MediarySyncV2Client, type V2Options } from "../../src/sync/index.js";

export const address = "test.person+sync@example.org";
export const second = "second@example.org";

/** Drive the same HTTP client in Web and portable tests, with an isolated clock per household. */
export async function cinemaFixture() {
  const clock = { now: 1_800_000_000_000 };
  const timer = vi.isFakeTimers() ? undefined : vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  if (!timer) Object.defineProperty(clock, "now", { get: () => Date.now(), set: (t: number) => vi.setSystemTime(t) });
  const fixture = createInProcessSyncWorker({
    clock: () => clock.now,
    controlRoute(route, headers, hasSession) {
      if (route !== "POST /v2/checkout/handoff") return;
      if (!hasSession || !headers.get("X-Mediary-Challenge") || !headers.get("X-Mediary-Signature")) return reject(401, "unauthorized");
      return reply({ ticket: installationNonce(), expiresAt: clock.now + 60_000 });
    },
  });
  const publicKeys = await fixture.publicKeys;
  const advance = (ms = 60_000) => { clock.now += ms; };
  const pay = () => { fixture.state.passEnd = clock.now + 30 * 86_400_000; };
  const refund = () => { fixture.state.passEnd = clock.now; };
  async function app(surface: V2Options["surface"] = "desktop") {
    const installation = await createInstallationProof();
    const client = new MediarySyncV2Client({ surface, installation, audience: "sync-test", publicKeys,
      transport: fixture.transport, clock: () => ({ boot: "fixture", clock: "test", elapsed: clock.now, includesSleep: true }) });
    async function login() {
      advance();
      const sent = await client.sendOtp("login", address);
      return client.verifyOtp("login", sent, fixture.state.code);
    }
    return { installation, client, login };
  }
  async function cinema() {
    const host = await app();
    const owner = await host.login();
    pay();
    const session = await host.client.start(owner, { sharingVersion: 1, library: "local" });
    if ("existing" in session) throw new Error("Unexpected pre-existing test cinema");
    await host.client.ready(session);
    return { ...host, session };
  }
  async function close() {
    timer?.mockRestore();
    fixture.close();
  }
  return {
    clock, advance, pay, refund, app, cinema, close, publicKeys,
    transport: fixture.transport, routes: fixture.routes, state: fixture.state, flush: fixture.flush,
    devices: fixture.devices, accounts: fixture.accounts, box: fixture.box, blobs: fixture.blobs,
    get hasCinema() { return fixture.hasCinema; },
    get hasTicket() { return fixture.hasTicket; },
  };
}

// Give Web's declaration emitter a stable name for the workspace fixture.
export interface CinemaFixture extends Awaited<ReturnType<typeof cinemaFixture>> {}
export const fixtureCode = (f: CinemaFixture) => f.state.code;
