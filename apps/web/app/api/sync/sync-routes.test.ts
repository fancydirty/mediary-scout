import { NextRequest, connection } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncPairingReveal, SyncStatusSnapshot } from "../../../lib/sync-types";
import { POST as cinema } from "./cinema/route";
import { POST as driveMode } from "./drive-mode/route";
import { POST as evictDevice } from "./evict-device/route";
import { POST as cancelOrder } from "./cancel-order/route";
import { POST as dismissNotice } from "./dismiss-notice/route";
import { POST as enable } from "./enable/route";
import { POST as pair } from "./pair/route";
import { POST as reveal } from "./reveal/route";
import { POST as role } from "./role/route";
import { POST as rotate } from "./rotate/route";
import { GET as status } from "./status/route";
import { POST as syncNow } from "./sync-now/route";
import { POST as unlink } from "./unlink/route";

const mocks = vi.hoisted(() => ({
  isDemoMode: vi.fn(),
  resolveCurrentIsOwner: vi.fn(),
  services: {
    getSyncStatusSnapshot: vi.fn(),
    enableMediarySync: vi.fn(),
    pairMediarySync: vi.fn(),
    revealMediarySyncPairing: vi.fn(),
    runMediarySyncNow: vi.fn(),
    updateMediarySyncRole: vi.fn(),
    changeMediaryCinema: vi.fn(),
    setMediarySyncDriveMode: vi.fn(),
    unlinkMediarySync: vi.fn(),
    rotateMediarySyncKey: vi.fn(),
    evictMediarySyncDevice: vi.fn(),
    cancelMediarySyncOrder: vi.fn(),
    dismissMediarySyncNotice: vi.fn(),
  },
}));
vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  connection: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../lib/demo-mode", () => ({ isDemoMode: mocks.isDemoMode }));
vi.mock("../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: mocks.resolveCurrentIsOwner }));
vi.mock("../../../lib/sync", () => mocks.services);

const SERVER_URL = "https://example.test";
const ORIGIN = "http://mediary.local";
const snapshot: SyncStatusSnapshot = {
  enabled: true, serverUrl: SERVER_URL, defaultServerUrl: SERVER_URL, isCustomServerUrl: false,
  deviceId: "device1", deviceLabel: "NAS", role: "primary", vaultId: "vault1", maskedKey: "MS1-••••-ABCD",
  cursor: 0, lastSyncAt: null, lastSyncResult: null, remoteQuota: null,
  patrolLease: { holderDeviceId: null, holderIsSelf: false, expiresAtMs: null, active: false }, drives: [],
};
const pairing: SyncPairingReveal = {
  vaultId: "vault1", formattedKey: "MS1-TEST-SECRET", pairingUri: "mediary-sync://pair?v=1&k=TESTSECRET",
  qrDataUrl: "data:image/png;base64,cXJjb2Rl", serverUrl: SERVER_URL,
};
const ok = { ok: true, status: snapshot };
const withReveal = { ...ok, reveal: pairing };

function request(path: string, body?: unknown, origin: string | null = ORIGIN, fetchSite?: string) {
  return new NextRequest(`${ORIGIN}/api/sync/${path}`, {
    method: "POST",
    headers: {
      host: "mediary.local",
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
      ...(fetchSite ? { "sec-fetch-site": fetchSite } : {}),
    },
    body: typeof body === "string" ? body : body === undefined ? null : JSON.stringify(body),
  });
}

const mutations = [
  { path: "cinema", handler: cinema, service: "changeMediaryCinema", input: { operation: "standby", revision: 1, deviceId: "nas", enabled: true }, output: ok },
  { path: "enable", handler: enable, service: "enableMediarySync", input: { serverUrl: "http://127.0.0.1:8787", deviceLabel: "客厅", role: "primary", driveModes: { cs_test: "local_override" } }, output: withReveal },
  { path: "pair", handler: pair, service: "pairMediarySync", input: { keyOrUri: pairing.pairingUri, role: "follower", deviceLabel: "移动端", driveModes: { "123:foo": "synced" } }, output: ok },
  { path: "reveal", handler: reveal, service: "revealMediarySyncPairing", input: undefined, output: withReveal },
  { path: "sync-now", handler: syncNow, service: "runMediarySyncNow", input: undefined, output: ok },
  { path: "role", handler: role, service: "updateMediarySyncRole", input: { role: "follower", deviceLabel: "NAS", serverUrl: SERVER_URL }, output: ok },
  { path: "drive-mode", handler: driveMode, service: "setMediarySyncDriveMode", input: { storageId: "drive1", credentialMode: "local_override" }, output: ok },
  { path: "unlink", handler: unlink, service: "unlinkMediarySync", input: { wipeRemoteVault: true }, output: { ok: true, status: { ...snapshot, enabled: false } } },
  { path: "rotate", handler: rotate, service: "rotateMediarySyncKey", input: { wipePreviousRemoteVault: true }, output: withReveal },
  { path: "evict-device", handler: evictDevice, service: "evictMediarySyncDevice", input: { deviceId: "device-2" }, output: ok },
  { path: "cancel-order", handler: cancelOrder, service: "cancelMediarySyncOrder", input: { key: "acquire:115:abc:movie:42" }, output: ok },
  { path: "dismiss-notice", handler: dismissNotice, service: "dismissMediarySyncNotice", input: undefined, output: ok },
] as const;
const endpoints = [
  { path: "status", handle: status },
  ...mutations.map(({ path, handler, input }) => ({ path, handle: () => handler(request(path, input)) })),
];

async function check(response: Response, expectedStatus: number) {
  expect(response.status).toBe(expectedStatus);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isDemoMode.mockReturnValue(false);
  mocks.resolveCurrentIsOwner.mockResolvedValue(true);
  mocks.services.getSyncStatusSnapshot.mockResolvedValue(snapshot);
  for (const { service, output } of mutations) mocks.services[service].mockResolvedValue(output);
});

describe.each(endpoints)("/api/sync/$path owner boundary", ({ handle }) => {
  it("returns 401 without calling any sync service for non-owners", async () => {
    mocks.resolveCurrentIsOwner.mockResolvedValue(false);
    expect(await check(await handle(), 401)).toMatchObject({ ok: false, code: "unauthorized" });
    expect(connection).toHaveBeenCalledOnce();
    for (const fn of Object.values(mocks.services)) expect(fn).not.toHaveBeenCalled();
  });

  it("returns 403 in demo mode before resolving the owner or touching sync state", async () => {
    mocks.isDemoMode.mockReturnValue(true);
    expect(await check(await handle(), 403)).toMatchObject({ ok: false, code: "demo_read_only" });
    expect(mocks.resolveCurrentIsOwner).not.toHaveBeenCalled();
    for (const fn of Object.values(mocks.services)) expect(fn).not.toHaveBeenCalled();
  });
});

describe.each(mutations)("POST /api/sync/$path", ({ path, handler, service, input, output }) => {
  it("rejects mismatched origin, cross-site metadata, and unproven origin without calling the service", async () => {
    for (const req of [request(path, input, "http://untrusted.test"), request(path, input, ORIGIN, "cross-site"), request(path, input, null)]) {
      expect(await check(await handler(req), 403)).toMatchObject({ ok: false, code: "cross_origin" });
    }
    expect(mocks.resolveCurrentIsOwner).not.toHaveBeenCalled();
    expect(mocks.services[service]).not.toHaveBeenCalled();
  });

  it("forwards only validated input and returns the expected no-store payload", async () => {
    const withForeignAccount = input === undefined ? undefined : { ...input, accountId: "acct_not_the_owner" };
    expect(await check(await handler(request(path, withForeignAccount)), 200)).toEqual(output);
    expect(mocks.services[service]).toHaveBeenCalledExactlyOnceWith(...(input === undefined ? [] : [input]));
  });

  it("does not expose thrown exceptions that may contain a pairing secret", async () => {
    mocks.services[service].mockRejectedValueOnce(new Error(pairing.pairingUri));
    const body = await check(await handler(request(path, input)), 500);
    expect(body).toMatchObject({ ok: false, code: "internal_error" });
    expect(JSON.stringify(body)).not.toContain(pairing.pairingUri);
  });
});

it("GET status probes remote quota without returning pairing material", async () => {
  const body = await check(await status(), 200);
  expect(body).toEqual(ok);
  expect(mocks.services.getSyncStatusSnapshot).toHaveBeenCalledExactlyOnceWith(undefined, { probeRemote: true });
  expect(mocks.services.revealMediarySyncPairing).not.toHaveBeenCalled();
  const serialized = JSON.stringify(body);
  for (const secret of [pairing.formattedKey, pairing.pairingUri, pairing.qrDataUrl]) expect(serialized).not.toContain(secret);
});

it("does not expose pairing reveal through a GET handler", async () => {
  expect(await import("./reveal/route")).not.toHaveProperty("GET");
});

it("no-store also covers unexpected status failures", async () => {
  mocks.services.getSyncStatusSnapshot.mockRejectedValueOnce(new Error(pairing.formattedKey));
  const body = await check(await status(), 500);
  expect(JSON.stringify(body)).not.toContain(pairing.formattedKey);
});

it.each([
  ["enable", enable, "enableMediarySync", ["{", "null", [], { role: "admin" }, { serverUrl: "file:///etc" }, { serverUrl: "https://user:secret@foo.test" }, { deviceLabel: 123 }, { driveModes: { cs_test: "global" } }]],
  ["pair", pair, "pairMediarySync", [undefined, {}, { keyOrUri: " " }, { keyOrUri: "X".repeat(2501) }, { keyOrUri: 123 }, { keyOrUri: "key", role: "admin" }, { keyOrUri: "key", serverUrl: false }, { keyOrUri: "key", driveModes: ["local_override"] }]],
  ["role", role, "updateMediarySyncRole", [{ role: "admin" }, { serverUrl: "not-a-url" }, { deviceLabel: false }, "null"]],
  ["drive-mode", driveMode, "setMediarySyncDriveMode", [{ credentialMode: "synced" }, { storageId: "  ", credentialMode: "synced" }, { storageId: "s", credentialMode: "global" }]],
  ["unlink", unlink, "unlinkMediarySync", ["{", { wipeRemoteVault: "false" }, { wipeRemoteVault: null }]],
  ["rotate", rotate, "rotateMediarySyncKey", [{ wipePreviousRemoteVault: 1 }, { wipePreviousRemoteVault: null }]],
  ["evict-device", evictDevice, "evictMediarySyncDevice", [undefined, {}, { deviceId: " " }, { deviceId: 1 }]],
  ["cancel-order", cancelOrder, "cancelMediarySyncOrder", [undefined, {}, { key: "patrol" }, { key: 1 }]],
  ["dismiss-notice", dismissNotice, "dismissMediarySyncNotice", ["null", "{"]],
] as const)("%s rejects malformed input without calling the service", async (path, handler, service, badInputs) => {
  for (const input of badInputs) {
    expect(await check(await handler(request(path, input)), 400)).toMatchObject({ ok: false, code: "invalid_input" });
  }
  expect(mocks.services[service]).not.toHaveBeenCalled();
});

it.each([
  ["enable", enable, "enableMediarySync"],
  ["unlink", unlink, "unlinkMediarySync"],
  ["rotate", rotate, "rotateMediarySyncKey"],
] as const)("%s accepts an absent optional body", async (path, handler, service) => {
  await check(await handler(request(path)), 200);
  expect(mocks.services[service]).toHaveBeenCalledExactlyOnceWith({});
});

it("pair accepts a long self-hosted pairing URI input but never echoes key material on validation failure", async () => {
  const input = { keyOrUri: "X".repeat(2500) };
  mocks.services.pairMediarySync.mockResolvedValueOnce({ ok: false, code: "invalid_key", message: input.keyOrUri });
  const body = await check(await pair(request("pair", input)), 400);
  expect(mocks.services.pairMediarySync).toHaveBeenCalledExactlyOnceWith(input);
  expect(body).toMatchObject({ ok: false, code: "invalid_key" });
  expect(JSON.stringify(body)).not.toContain(input.keyOrUri);
});

it("pair maps upstream reachability errors to 502 without echoing the supplied key", async () => {
  mocks.services.pairMediarySync.mockResolvedValueOnce({ ok: false, code: "remote_unreachable", message: pairing.formattedKey });
  const result = await check(await pair(request("pair", { keyOrUri: pairing.formattedKey })), 502);
  expect(result).toMatchObject({ ok: false, code: "remote_unreachable", message: expect.stringContaining("暂时无法连接") });
  expect(JSON.stringify(result)).not.toContain(pairing.formattedKey);
});

it("gives actionable missing-vault feedback without echoing the supplied key", async () => {
  mocks.services.pairMediarySync.mockResolvedValueOnce({ ok: false, code: "vault_not_found", message: pairing.formattedKey });
  const result = await check(await pair(request("pair", { keyOrUri: pairing.formattedKey })), 400);
  expect(result).toMatchObject({ ok: false, code: "vault_not_found", message: expect.stringContaining("创建它的设备") });
  expect(JSON.stringify(result)).not.toContain(pairing.formattedKey);
});

it.each([
  ["enable", enable, "enableMediarySync"],
  ["sync-now", syncNow, "runMediarySyncNow"],
] as const)("%s distinguishes remote errors from invalid state", async (path, handler, service) => {
  for (const [code, httpStatus] of [["remote_unavailable", 502], ["not_enabled", 400]] as const) {
    const error = { ok: false, code, message: "同步服务不可用" };
    mocks.services[service].mockResolvedValueOnce(error);
    expect(await check(await handler(request(path)), httpStatus)).toEqual(error);
  }
});

it.each([
  ["enable", enable, "enableMediarySync", {}],
  ["pair", pair, "pairMediarySync", { keyOrUri: pairing.formattedKey }],
] as const)("%s maps entitlement, roster and authorization refusals", async (path, handler, service, input) => {
  for (const [code, status] of [["payment_required", 402], ["device_limit_reached", 403], ["device_evicted", 403],
    ["demo_mode", 403], ["unauthorized", 401], ["remote_unreachable", 502], ["remote_http_error", 502]] as const) {
    mocks.services[service].mockResolvedValueOnce({ ok: false, code, message: "同步组操作未完成" });
    const body = await check(await handler(request(path, input)), status);
    expect(body).toMatchObject({ ok: false, code });
    expect(JSON.stringify(body)).not.toContain(pairing.formattedKey);
  }
});
