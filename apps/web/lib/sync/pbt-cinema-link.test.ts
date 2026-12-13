import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  authorReplicaRecord, base64UrlToBytes, bytesToBase64Url, deriveVaultKeys, EnvelopeReplicaAdapter,
  formatMasterSyncKey, LINK_REQUEST_PREFIX, LINK_WINDOW_MS, MediarySyncHttpClient,
  parseCinemaLink, parseSyncPairingUri, runSyncCycle,
} from "@media-track/workflow/sync";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { createCinemaLink, sealCinemaLink } from "./cinema-link";
import { workerFixture } from "./test-worker";

vi.mock("server-only", () => ({}));
const server = "http://sync.test";
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

it("binds an invitation to one QR, endpoint and time window", async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.nat({ max: 92 }), async (master, index) => {
    const now = Date.now();
    const [a, b] = await Promise.all([createCinemaLink(server, now), createCinemaLink(server, now)]);
    const request = (await parseCinemaLink(a.qr, server))!;
    expect(request.code).toBe(a.code);
    expect(await parseCinemaLink(a.qr, "http://other.test")).toBeNull();
    expect(await parseCinemaLink(a.qr, server, now + LINK_WINDOW_MS)).toBeNull();
    const sealed = sealCinemaLink(request, master);
    expect(bytesToBase64Url(a.open(sealed))).toBe(bytesToBase64Url(master));
    expect(() => b.open(sealed)).toThrow();
    expect(() => a.open(sealed, now + LINK_WINDOW_MS)).toThrow();
    const tampered = base64UrlToBytes(sealed);
    tampered[index] = tampered[index]! ^ 1;
    expect(() => a.open(bytesToBase64Url(tampered))).toThrow();
  }), { numRuns: 16 });
});

it("only delivers a paired phone's confirmed request through the live host, once", async () => {
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIARY_SYNC_URL", server);
  const worker = workerFixture(() => Date.now(), { requireDeviceHeader: true });
  try {
    const transport = vi.fn<typeof fetch>((input, init) => worker.transport(input, init));
    vi.stubGlobal("fetch", transport);
    const { collectCinemaLink, enableMediarySync, runMediarySyncNow } = await import("./index");
    const activated = await enableMediarySync({ accountId: DEFAULT_ACCOUNT_ID });
    if (!activated.ok) throw Error(activated.message);
    const sync = async () => expect(await runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
    await sync();
    const { masterBytes } = parseSyncPairingUri(activated.reveal.pairingUri);
    const keys = await deriveVaultKeys(masterBytes);
    const store = createMemoryReplicaStore(), deviceId = "phone";
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    const client = new MediarySyncHttpClient(server, keys, transport, { allowInsecureHttp: true });
    const phone = () => runSyncCycle({ adapter, keys, deviceId, client });
    const ask = (hostId: string, qr: string) => authorReplicaRecord({ store, deviceId, coll: "setting",
      logicalKey: LINK_REQUEST_PREFIX + deviceId, payload: { hostId, qr } });
    const link = await createCinemaLink(server);
    await phone();
    await ask(activated.status.deviceId, link.qr);
    await phone(); await sync();
    expect(await collectCinemaLink(link.id)).toBeNull();
    await authorReplicaRecord({ store, deviceId, coll: "device", logicalKey: deviceId,
      payload: { deviceId, v: 1, label: "手机", platformKind: "mobile", role: "follower", routingProtocol: 1, joinedAt: Date.now(), acquireTargets: [] } });
    await ask("previous-host", link.qr);
    await phone(); await sync();
    expect(await collectCinemaLink(link.id)).toBeNull();
    await ask(activated.status.deviceId, link.qr);
    await phone(); await sync();
    const sealed = await collectCinemaLink(link.id);
    expect(sealed).toBeTruthy();
    expect(formatMasterSyncKey(link.open(sealed!)) === activated.reveal.formattedKey).toBe(true);
    await sync();
    expect(await collectCinemaLink(link.id)).toBeNull();
    const requests = JSON.stringify(transport.mock.calls);
    for (const sensitive of [activated.reveal.formattedKey, bytesToBase64Url(masterBytes), link.qr, activated.reveal.pairingUri]) {
      expect(requests.includes(sensitive)).toBe(false);
    }
  } finally { worker.close(); }
});
