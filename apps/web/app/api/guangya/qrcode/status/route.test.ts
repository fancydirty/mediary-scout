import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { poll, connect, auth, demo } = vi.hoisted(() => ({ poll: vi.fn(), connect: vi.fn(), auth: vi.fn(), demo: { enabled: false } }));
vi.mock("@media-track/workflow", () => ({ GuangYaDeviceLogin: class { poll = poll; } }));
vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => demo.enabled }));
vi.mock("../../../../../lib/subtitle-api-auth", () => ({ isSameOriginMutation: (req: NextRequest) => req.headers.get("origin") === "http://localhost:3000" }));
vi.mock("../../../../../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: () => auth(),
  UnauthenticatedAccountError: class UnauthenticatedAccountError extends Error {},
  connectGuangYa: (...args: unknown[]) => connect(...args),
  StorageOwnedByOtherAccountError: class StorageOwnedByOtherAccountError extends Error {},
}));
vi.mock("next/server", async () => ({ ...(await vi.importActual<typeof import("next/server")>("next/server")), connection: vi.fn() }));

import { DriveLoginMismatch } from "../../../../../lib/settings-drive";
import { POST } from "./route";

const request = (headers: Record<string, string> = {}, payload: unknown = { deviceCode: "device-once" }) =>
  new NextRequest("http://localhost:3000/api/guangya/qrcode/status", {
    method: "POST",
    headers: { origin: "http://localhost:3000", "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });

describe("POST /api/guangya/qrcode/status", () => {
  beforeEach(() => { vi.clearAllMocks(); demo.enabled = false; auth.mockResolvedValue("acct_default"); poll.mockResolvedValue({ status: "pending" }); });
  it("rejects cross-origin before consuming device code", async () => { expect((await POST(request({ origin: "https://evil.test" }))).status).toBe(403); expect(poll).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); });
  it("requires JSON before consuming device code", async () => { expect((await POST(request({ "content-type": "text/plain" }))).status).toBe(415); expect(poll).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); });
  it("rejects demo and unauthenticated requests before consuming device code", async () => {
    demo.enabled = true; expect((await POST(request())).status).toBe(403); expect(poll).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
    demo.enabled = false;
    const { UnauthenticatedAccountError } = await import("../../../../../lib/workflow-runtime");
    auth.mockRejectedValueOnce(new UnauthenticatedAccountError());
    expect((await POST(request())).status).toBe(401); expect(poll).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
  });
  it("polls the submitted code on a valid authenticated request", async () => { expect((await POST(request())).status).toBe(200); expect(poll).toHaveBeenCalledWith("device-once"); expect(connect).not.toHaveBeenCalled(); });
  it("binds GuangYa immediately when poll returns confirmed", async () => {
    poll.mockResolvedValueOnce({ status: "confirmed", accessToken: "acc-1", refreshToken: "ref-1" });
    connect.mockResolvedValueOnce({ providerUid: "gy_uid_42" });
    const res = await POST(request({}, { deviceCode: "device-once", expected: "target" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "confirmed" });
    expect(connect).toHaveBeenCalledWith("acc-1", "ref-1", "target");
  });
  it("rejects JSON null and malformed expected before polling and maps DriveLoginMismatch to 409", async () => {
    expect((await POST(request({}, null))).status).toBe(400);
    expect((await POST(request({}, []))).status).toBe(400);
    for (const expected of [null, 123, "   "]) {
      expect((await POST(request({}, { deviceCode: "device-once", expected }))).status).toBe(400);
    }
    expect(poll).not.toHaveBeenCalled();
    poll.mockResolvedValueOnce({ status: "confirmed", accessToken: "acc-1", refreshToken: "ref-1" });
    connect.mockRejectedValueOnce(new DriveLoginMismatch());
    expect((await POST(request({}, { deviceCode: "device-once", expected: "ref_target" }))).status).toBe(409);
  });
});
