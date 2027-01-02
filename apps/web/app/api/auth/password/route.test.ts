import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { bindTestMembership } from "../../../../lib/sync/test-membership";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    isRemoteRequest: actual.isRemoteRequest,
    getWorkflowRepository: vi.fn(),
    hasLoginPassword: vi.fn(),
    lanAuthRequired: vi.fn(async () => false),
    isCookieSecure: actual.isCookieSecure,
    verifyLoginPassword: vi.fn(async () => ({ ok: true, hash: "verified", key: "local" })),
    setSingleUserPassword: vi.fn(async () => ({ ok: true })),
    clearSingleUserPassword: vi.fn(async () => true),
    requireAuthenticatedAccountId: vi.fn(async () => "acct_default"),
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
  };
});

import { POST } from "./route";
import * as runtime from "../../../../lib/workflow-runtime";

// A request that came in through the Cloudflare tunnel (<slug>.mediaryconnect.app or
// the owner's own tunnel) carries Cloudflare headers; a LAN request has none.
const TUNNEL = { "cf-ray": "8f3-abc", "cf-connecting-ip": "203.0.113.7" };

function post(headers: Record<string, string> = {}, body: object | string = { password: "correct horse", currentPassword: "original" }): NextRequest {
  return new NextRequest("http://localhost:3000/api/auth/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      host: "localhost:3000",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/auth/password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "");
    vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "0");
    vi.mocked(runtime.getWorkflowRepository).mockReturnValue(new InMemoryWorkflowRepository());
    // clearAllMocks keeps implementations and queued one-shot values: start every test signed in.
    vi.mocked(runtime.requireAuthenticatedAccountId).mockReset().mockResolvedValue("acct_default");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["viewer", "standby", "quarantined"] as const)("rejects stale %s password controls", async role => {
    bindTestMembership(runtime.getWorkflowRepository(), role);
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    expect((await POST(post())).status).toBe(403);
    expect((await POST(post({}, { clear: true }))).status).toBe(403);
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
    expect(runtime.clearSingleUserPassword).not.toHaveBeenCalled();
  });

  it("refuses to set the first password over the tunnel", async () => {
    // Until the owner sets one, anyone who finds the public hostname could set it
    // and sign in with the owner's drives and model keys.
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(false);
    const res = await POST(post(TUNNEL));
    expect(res.status).toBe(403);
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
  });

  it("sets the first password from the LAN", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(false);
    const res = await POST(post({}, { password: "correct horse" }));
    expect(res.status).toBe(200);
    expect(runtime.setSingleUserPassword).toHaveBeenCalledWith("correct horse", "", undefined);
  });

  it("rejects mixed or malformed operations before checking credentials", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    for (const body of [
      { requireLanAuth: true, password: null }, { requireLanAuth: "false" }, { clear: true, password: 123 },
      { clear: true, requireLanAuth: false }, { password: "valid-pass", currentPassword: [] },
    ]) {
      expect((await POST(post({}, body))).status).toBe(400);
    }
    expect(runtime.verifyLoginPassword).not.toHaveBeenCalled();
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
    expect(runtime.clearSingleUserPassword).not.toHaveBeenCalled();
  });

  it("lets a signed-in owner change an existing password over the tunnel", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    const res = await POST(post(TUNNEL));
    expect(res.status).toBe(200);
    expect(runtime.requireAuthenticatedAccountId).toHaveBeenCalled();
    expect(runtime.setSingleUserPassword).toHaveBeenCalledWith("correct horse", "verified", undefined);
  });

  it("answers 401, not 500, when an existing password is changed or cleared without signing in", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    vi.mocked(runtime.requireAuthenticatedAccountId)
      .mockRejectedValueOnce(new runtime.UnauthenticatedAccountError())
      .mockRejectedValueOnce(new runtime.UnauthenticatedAccountError());
    const change = await POST(post(TUNNEL));
    const clear = await POST(post(TUNNEL, { clear: true }));
    expect([change.status, clear.status]).toEqual([401, 401]);
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
    expect(runtime.clearSingleUserPassword).not.toHaveBeenCalled();
  });

  it("still fails loudly on an unexpected error from the session check", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    vi.mocked(runtime.requireAuthenticatedAccountId).mockRejectedValueOnce(new Error("db down"));
    await expect(POST(post(TUNNEL))).rejects.toThrow("db down");
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
  });

  it("returns retryable 503 when cinema permission lookup fails", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    const brokenRepo = new InMemoryWorkflowRepository();
    vi.spyOn(brokenRepo, "getAccountSetting").mockRejectedValueOnce(new Error("sync starting"));
    vi.mocked(runtime.getWorkflowRepository).mockReturnValue(brokenRepo);
    const res = await POST(post(TUNNEL));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "暂时无法确认管理权限，请稍后重试。" });
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
  });

  it("blocks cross-origin CSRF with 403 and text/plain simple requests with 415", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(false);

    const crossOrigin = await POST(post({ origin: "https://evil.example" }));
    expect(crossOrigin.status).toBe(403);
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();

    const textPlain = await POST(post({ "content-type": "text/plain" }, JSON.stringify({ password: "pwned" })));
    expect(textPlain.status).toBe(415);
    expect(runtime.setSingleUserPassword).not.toHaveBeenCalled();
  });

  it("refuses clearing the password with 409 when self-hosted reverse proxy is configured, while still allowing password rotation (R3.43)", async () => {
    vi.stubEnv("MEDIA_TRACK_PROXY_ORIGIN", "https://proxy.example");
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);

    const clear = await POST(post({}, { clear: true }));
    expect(clear.status).toBe(409);
    expect(await clear.json()).toEqual({
      error: "清除密码前请先关闭 OpenTunnel 或自建反代，并从本机、局域网或 Tailscale 操作。",
    });
    expect(runtime.clearSingleUserPassword).not.toHaveBeenCalled();

    const change = await POST(post({}, { password: "new correct horse", currentPassword: "original" }));
    expect(change.status).toBe(200);
    expect(runtime.setSingleUserPassword).toHaveBeenCalledWith("new correct horse", "verified", undefined);
  });

  it("refuses clearing the password with 409 from a remote/reverse-proxy session even when OpenTunnel and proxy env are unset (R3.43)", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);

    for (const remoteHeaders of [TUNNEL, { "x-mediary-remote": "proxy" }]) {
      const clear = await POST(post(remoteHeaders, { clear: true }));
      expect(clear.status).toBe(409);
      expect(runtime.clearSingleUserPassword).not.toHaveBeenCalled();
    }

    const change = await POST(post(TUNNEL, { password: "rotated password", currentPassword: "original" }));
    expect(change.status).toBe(200);
    expect(runtime.setSingleUserPassword).toHaveBeenCalledWith("rotated password", "verified", undefined);
  });

  it("still allows clearing the password from LAN when OpenTunnel and self-hosted reverse proxy are off", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    const clear = await POST(post({}, { clear: true, currentPassword: "original" }));
    expect(clear.status).toBe(200);
    expect(runtime.clearSingleUserPassword).toHaveBeenCalledTimes(1);
  });

  it("uses the shared direct-listener throttle key when verifying currentPassword regardless of rotated XFF or forged CF headers", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(true);
    await POST(post({ "x-forwarded-for": "192.168.3.10" }, { password: "new-password", currentPassword: "original" }));
    await POST(post({ "x-forwarded-for": "10.0.0.42" }, { password: "new-password", currentPassword: "original" }));
    await POST(post({ "cf-connecting-ip": "203.0.113.55", "cf-ray": "forged" }, { password: "new-password", currentPassword: "original" }));
    expect(runtime.verifyLoginPassword).toHaveBeenNthCalledWith(1, "original", "|direct");
    expect(runtime.verifyLoginPassword).toHaveBeenNthCalledWith(2, "original", "|direct");
    expect(runtime.verifyLoginPassword).toHaveBeenNthCalledWith(3, "original", "|direct");
  });
});
