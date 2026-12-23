import { vi } from "vitest";
import {
  createInstallationProof, installationNonce, MediarySyncV2Client, type CinemaDataClient, type DeviceGrant, type CinemaKeys,
} from "../../src/sync/index.js";

export const testOrigin = "https://sync-test.mediaryscout.app";

/** Exercise the real signed data client with an adversarial response fixture.
 * The transport owns the data replies only. Every call still signs a fresh
 * challenge, an installation, a request digest and the fixed v2 path. */
export function testWire(keys: Pick<CinemaKeys, "vaultId">, data: typeof fetch, deviceId = "alice",
  session = installationNonce(), incarnation = "test-incarnation"): CinemaDataClient {
  const wire = createInstallationProof().then(installation => {
    const client = new MediarySyncV2Client({ surface: "desktop", installation, audience: "sync-test", publicKeys: {},
      transport: async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== testOrigin || !url.pathname.startsWith("/v2/")) throw new Error("Unexpected destination");
        if (url.pathname === "/v2/devices/challenge") {
          return Response.json({ challenge: "fixture." + new Headers(init?.headers).get("X-Mediary-Nonce") });
        }
        return data(input, init);
      } });
    const grant = { slot: /^[\w-]{43}$/.test(deviceId) ? deviceId : installationNonce(), accountId: "fixture",
      vaultId: keys.vaultId, incarnation, hostEpoch: 1, deviceSessionToken: session } as DeviceGrant;
    return client.data(grant);
  });
  return { vaultId: keys.vaultId, managedDevice: deviceId,
    status: async () => (await wire).status(),
    changes: async (...args) => (await wire).changes(...args),
    pushBatch: async (...args) => (await wire).pushBatch(...args),
    putRecord: async (...args) => (await wire).putRecord(...args),
    deleteRecord: async (...args) => (await wire).deleteRecord(...args),
    request: async item => (await wire).request(item),
    headBlob: async id => (await wire).headBlob(id),
    getBlob: async id => (await wire).getBlob(id),
    putBlob: async (...args) => (await wire).putBlob(...args),
    deleteBlob: async id => (await wire).deleteBlob(id) };
}

// Load through Vitest to avoid dragging the Worker's platform types into
// either the root TypeScript build or Next's client module graph.
interface Fixture {
  transport: typeof fetch; publicKeys: Record<string, string>; bucket: { objects: Map<string, ArrayBuffer> };
  cinema(): Promise<{ session: DeviceGrant; client: MediarySyncV2Client; installation: Awaited<ReturnType<typeof createInstallationProof>> }>;
  app(kind: "mobile"): Promise<{ client: MediarySyncV2Client }>;
  advance(ms: number): void;
  close(): Promise<void>;
}

export async function workerCinema() {
  const { cinemaFixture } = await vi.importActual<{ cinemaFixture(): Promise<Fixture> }>(
    "../../../../workers/mediary-sync/src/cinema-fixture.ts");
  const worker = await cinemaFixture();
  const host = await worker.cinema();
  const transport = vi.fn(worker.transport);
  const client = new MediarySyncV2Client({ installation: host.installation, transport, surface: "desktop",
    audience: "sync-test", publicKeys: worker.publicKeys }).data(host.session);
  async function phone() {
    const viewer = await worker.app("mobile");
    const grant = await viewer.client.redeem((await host.client.quickLogin(host.session)).ticket);
    return viewer.client.data(grant);
  }
  return { keys: host.session.keys, client, phone, transport, advance: worker.advance, blobs: worker.bucket.objects, close: worker.close };
}
