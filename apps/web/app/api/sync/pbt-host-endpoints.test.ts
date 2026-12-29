import { connection, NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { managedSession } from "../../../lib/sync/v2-access";
import { GET, POST } from "./host-endpoints/route";

const f = vi.hoisted(() => ({
  owner: vi.fn(), demo: vi.fn(), hostEndpoints: vi.fn(), rememberHostEndpoint: vi.fn(),
}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: vi.fn() }));
vi.mock("../../../lib/demo-mode", () => ({ isDemoMode: f.demo }));
vi.mock("../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: f.owner }));
vi.mock("../../../lib/workflow-runtime", () => ({ getWorkflowRepository: () => ({ [managedSession]: f }) }));

const scope = "c".repeat(32);
const origin = "http://192.168.1.75:3300";
const send = (method = "GET", extra = {}, search = "") => {
  const req = new NextRequest(origin + "/api/sync/host-endpoints" + search, { method,
    headers: { host: "192.168.1.75:3300", origin, "X-Mediary-View": scope, ...extra } });
  return method === "POST" ? POST(req) : GET(req);
};
beforeEach(() => {
  vi.clearAllMocks();
  f.demo.mockReturnValue(false);
  f.owner.mockResolvedValue(true);
  f.rememberHostEndpoint.mockResolvedValue(true);
  f.hostEndpoints.mockResolvedValue({ endpoints: [{ kind: "lan", origin }], preferred: "lan", ownerSlot: "hidden" });
});

it("withholds addresses from demo, unauthenticated requests, retired scopes and error bodies", async () => {
  for (const method of ["GET", "POST"]) {
    f.demo.mockReturnValueOnce(true);
    expect((await send(method)).status).toBe(403);
    f.owner.mockResolvedValueOnce(false);
    expect((await send(method)).status).toBe(401);
    expect((await send(method, { "X-Mediary-View": "" })).status).toBe(400);
    expect((await send(method, {}, "?origin=unapproved")).status).toBe(400);
  }
  expect(f.hostEndpoints).not.toHaveBeenCalled();
  expect(f.rememberHostEndpoint).not.toHaveBeenCalled();
  expect(connection).toHaveBeenCalledBefore(f.owner);
  f.hostEndpoints.mockResolvedValueOnce(null).mockRejectedValueOnce(Error(origin));
  for (const code of [409, 503]) {
    const response = await send();
    expect(response.status).toBe(code);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("");
  }
});

it("returns an allowlisted projection only, and a direct LAN hint never comes from remote headers", async () => {
  const response = await send();
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ endpoints: [{ kind: "lan", origin }], preferred: "lan" });
  expect(f.hostEndpoints).toHaveBeenCalledWith(scope, origin);
  for (const header of ["x-mediary-remote", "x-forwarded-host", "via", "forwarded", "x-real-ip"]) {
    await send("GET", { [header]: "spoof.example.org" });
    expect(f.hostEndpoints).toHaveBeenLastCalledWith(scope, null);
  }
  f.hostEndpoints.mockResolvedValueOnce({ endpoints: [{ kind: "lan", origin: origin + "?api_key=x" }], preferred: "private" });
  expect(await (await send()).json()).toEqual({ endpoints: [] });
});

it("only accepts a scoped, same-origin type for a local choice", async () => {
  const header = { "X-Mediary-Endpoint-Kind": "proxy" };
  expect((await send("POST", { ...header, origin: "https://bad.example.org" })).status).toBe(403);
  expect((await send("POST", { "X-Mediary-Endpoint-Kind": origin })).status).toBe(400);
  const unexpected = new NextRequest(origin + "/api/sync/host-endpoints", { method: "POST", body: origin,
    headers: { ...header, host: "192.168.1.75:3300", origin, "X-Mediary-View": scope } });
  expect((await POST(unexpected)).status).toBe(400);
  expect(f.rememberHostEndpoint).not.toHaveBeenCalled();
  expect((await send("POST", header)).status).toBe(204);
  expect(f.rememberHostEndpoint).toHaveBeenCalledExactlyOnceWith(scope, "proxy");
  f.rememberHostEndpoint.mockResolvedValueOnce(false);
  expect((await send("POST", header)).status).toBe(409);
});
