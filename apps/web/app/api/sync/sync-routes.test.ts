import { NextRequest, connection } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncHttpError } from "@media-track/workflow/sync";
import { CinemaError, managedSession } from "../../../lib/sync/v2-access";
import { GET as local } from "./status/route";
import { GET, POST, DELETE } from "./v2/route";

const f = vi.hoisted(() => ({
  demo: vi.fn(), owner: vi.fn(), repo: vi.fn(), action: vi.fn(), accountView: vi.fn(), summary: vi.fn(), joinStatus: vi.fn(),
}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/demo-mode", () => ({ isDemoMode: f.demo }));
vi.mock("../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: f.owner }));
vi.mock("../../../lib/workflow-runtime", () => ({ getWorkflowRepository: f.repo }));
const origin = "http://mediary.local";
const slot = "s".repeat(43);
const proof = "a".repeat(32);
const driveModes = { cs_test: "local_override" };
const revision = "b".repeat(64);
const standalone = { phase: "standalone", enabled: false, scope: "first", access: { view: "solo", scope: "local" },
  role: "standalone", localLabel: "书房电脑", email: "hidden@example.org", drives: [], devices: [] };

function request(method: string, body?: unknown, from: string | null = origin, site?: string) {
  return new NextRequest(origin + "/api/sync/v2", {
    method, headers: { host: "mediary.local", "content-type": "application/json", "x-mediary-view": "first",
      ...(from ? { origin: from } : {}), ...(site ? { "sec-fetch-site": site } : {}) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

async function check(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return status === 204 ? null : response.json();
}

const mutations = [
  { op: "retain-local", confirm: true }, { op: "send", email: "holder@example.org" }, { op: "verify", code: "000009" },
  { op: "start", driveModes }, { op: "join-viewer" }, { op: "preview" }, { op: "join", choice: "merge", revision, driveModes },
  { op: "join", choice: "merge", revision, driveModes },
  { op: "join", choice: "cloud-only", revision, driveModes: {} },
  { op: "resolve-merge", choice: "merge", revision, driveModes },
  { op: "resolve-merge", choice: "cloud-only", revision, driveModes: {} },
  { op: "drive", storageId: "a", mode: "synced" },
  { op: "cancel-order", key: revision }, { op: "cancel" }, { op: "leave" }, { op: "sync" }, { op: "check" },
  { op: "quick" }, { op: "redeem", ticket: slot }, { op: "remove", slot }, { op: "drain", target: slot }, { op: "resume" },
  { op: "challenge", purpose: "delete_account" }, { op: "verify-intent", purpose: "wipe_cinema", code: "001230" },
  { op: "discard-intent", proof }, { op: "wipe", proof, confirm: true }, { op: "switch", mode: "takeover", code: "012345", confirm: true },
  { op: "switch", mode: "takeover", code: "012345", confirm: true, hostImport: { revision, choice: "merge", driveModes } },
  { op: "delete-account", confirm: true, proof }, { op: "deletion-status" }, { op: "checkout" }, { op: "roster" },
];

beforeEach(() => {
  vi.clearAllMocks();
  f.demo.mockReturnValue(false);
  f.owner.mockResolvedValue(true);
  f.repo.mockReturnValue({ [managedSession]: f });
  f.action.mockResolvedValue(standalone);
  f.accountView.mockResolvedValue(standalone);
  f.summary.mockResolvedValue(standalone);
});

describe.each([...mutations.map(input => ({ name: input.op, call: () => POST(request("POST", input)) })),
  { name: "close", call: () => DELETE(request("DELETE")) }, { name: "account", call: () => GET(request("GET")) },
  { name: "status", call: () => local(request("GET")) }])("owner boundary $name", ({ call }) => {
  it("refuses non-owners before touching the service", async () => {
    f.owner.mockResolvedValue(false);
    await check(await call(), 401);
    expect(connection).toHaveBeenCalledBefore(f.owner);
    expect(f.repo).not.toHaveBeenCalled();
  });
  it("blocks demo requests before checking identity or reading a repository", async () => {
    f.demo.mockReturnValue(true);
    await check(await call(), 403);
    expect(f.owner).not.toHaveBeenCalled();
    expect(f.repo).not.toHaveBeenCalled();
  });
});

describe.each(mutations)("v2 $op", input => {
  it("does not accept foreign or unproven mutation origins", async () => {
    for (const req of [request("POST", input, null), request("POST", input, "https://example.test"), request("POST", input, origin, "cross-site")]) {
      await check(await POST(req), 403);
    }
    expect(f.owner).not.toHaveBeenCalled();
    expect(f.action).not.toHaveBeenCalled();
  });
  it("only forwards the validated action and scope", async () => {
    const response = await check(await POST(request("POST", input)), input.op === "delete-account" ? 202 : 200);
    expect(response).toEqual({ ok: true, status: standalone });
    expect(f.action).toHaveBeenCalledExactlyOnceWith(input, "first");
    expect(connection).toHaveBeenCalledBefore(f.repo);
  });
  it("never forwards client-supplied identities or legacy options", async () => {
    for (const extra of [{ accountId: "another" }, { serverUrl: origin }, { keyOrUri: "MS1-" }, { role: "host" },
      { defaultServerUrl: "https://other.invalid" }, { isCustomServerUrl: true }, { maskedKey: "private" }]) {
      await check(await POST(request("POST", { ...input, ...extra })), 400);
    }
    expect(f.action).not.toHaveBeenCalled();
  });
  it("never echoes transport secrets or an exception", async () => {
    f.action.mockRejectedValueOnce(new Error("private-credential"));
    expect(await check(await POST(request("POST", input)), 503)).toEqual({ ok: false, code: "sync_unavailable" });
  });
});

it("reads a non-sensitive local summary without touching account, order or billing controls", async () => {
  const res = await check(await local(request("GET")), 200);
  expect(res.status).toMatchObject({ enabled: false, canIssue: false, used: 0 });
  expect(JSON.stringify(res)).not.toMatch(/"(?:email|slot|masterKey|drives|token|orders|qrDataUrl)"|hidden@/i);
  expect(f.action).not.toHaveBeenCalled();
  expect(f.accountView).not.toHaveBeenCalled();
  f.summary.mockRejectedValueOnce(new Error("hidden"));
  expect(await check(await local(request("GET")), 503)).toEqual({ ok: false, code: "unavailable" });
});

it("keeps the initiating join projection separate from the general status response", async () => {
  const req = request("GET");
  req.headers.set("X-Mediary-Join-View", "joining");
  const syncProgress = { pulled: 500, hasMore: true };
  f.joinStatus.mockResolvedValueOnce({ syncProgress }).mockResolvedValueOnce(null);
  expect(await check(await local(req), 200)).toEqual({ ok: true, status: { syncProgress } });
  expect(f.joinStatus).toHaveBeenCalledExactlyOnceWith("joining");
  expect(await check(await local(req), 409)).toMatchObject({ code: "partition_changed" });
  expect(f.summary).not.toHaveBeenCalled();
  expect(f.accountView).not.toHaveBeenCalled();

  const emptyScopeReq = request("GET");
  emptyScopeReq.headers.set("X-Mediary-Join-View", "");
  f.joinStatus.mockResolvedValueOnce(null);
  expect(await check(await local(emptyScopeReq), 409)).toMatchObject({ code: "partition_changed" });
  expect(f.joinStatus).toHaveBeenLastCalledWith("");
  expect(f.summary).not.toHaveBeenCalled();
});

it("only accepts an empty same-origin DELETE to revoke a quick ticket", async () => {
  await check(await DELETE(request("DELETE", undefined, null)), 403);
  await check(await DELETE(request("DELETE", { op: "wipe" })), 400);
  expect(f.action).not.toHaveBeenCalled();
  await check(await DELETE(request("DELETE")), 204);
  expect(f.action).toHaveBeenCalledExactlyOnceWith({ op: "revoke-quick" }, "first");
  await check(await DELETE(request("DELETE", "")), 204);
  expect(f.action).toHaveBeenCalledTimes(2);
});

it.each(["{", "null", [], {}, "x".repeat(8193), { op: "pair" }, { op: "role" }, { op: "enable" },
  { op: "verify", code: 123456 }, { op: "verify", code: "12345" }, { op: "redeem", ticket: "MS1-" },
  { op: "redeem", ticket: "mediary-sync://pair?v=1" }, { op: "revoke-quick" }, { op: "drive", storageId: " ", mode: "synced" },
  { op: "join-viewer", driveModes }, { op: "join-viewer", choice: "merge" },
  { op: "start", driveModes: { d: "global" } }, { op: "remove", slot: "short" }, { op: "wipe", proof, confirm: false },
  { op: "delete-account", code: "123456", confirm: true }, { op: "switch", mode: "standby", code: "123456", confirm: true },
  { op: "cancel-order", key: "patrol" }, { op: "leave", wipeRemoteVault: true }, { op: "retain-local" },
])("rejects missing, malformed or obsolete input %#", async input => {
  expect(await check(await POST(request("POST", input)), 400)).toMatchObject({ code: "invalid_input" });
  expect(f.action).not.toHaveBeenCalled();
});

it.each([["payment_required", 402], ["device_limit_reached", 409], ["device_evicted", 403], ["unauthorized", 401],
  ["invalid_code", 400], ["rate_limited", 429]] as const)("retains the safe upstream status for %s", async (code, status) => {
  f.action.mockRejectedValueOnce(new SyncHttpError(status, null, code));
  expect(await check(await POST(request("POST", { op: "check" })), status)).toEqual({ ok: false, code });
});
it("fails closed on concurrent profile replacement", async () => {
  f.action.mockRejectedValueOnce(new CinemaError("partition_changed", 409));
  await check(await POST(request("POST", { op: "sync" })), 409);
});

it.each([GET, local])("rejects obsolete query fields before any read", async read => {
  await check(await read(new NextRequest(origin + "/api/sync/v2?serverUrl=invalid")), 400);
  expect(f.accountView).not.toHaveBeenCalled();
  expect(f.summary).not.toHaveBeenCalled();
});

it("retains only known codes from the other Next module graph", async () => {
  for (const code of ["rate_limited", "unknown-private-value"]) {
    f.action.mockRejectedValueOnce(Object.assign(new Error("private"), { name: "SyncHttpError", code, status: 429 }));
    const body = await check(await POST(request("POST", { op: "check" })), 429);
    expect(body.code).toBe(code === "rate_limited" ? code : "sync_failed");
  }
});
