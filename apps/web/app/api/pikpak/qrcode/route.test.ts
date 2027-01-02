import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriveLoginMismatch } from "../../../../lib/settings-drive";
import { POST as start } from "./route";
import { POST as status } from "./status/route";
import { GET as callback } from "../../auth/pikpak/callback/route";

const { auth, connect, demo, wait } = vi.hoisted(() => ({
  auth: vi.fn(), connect: vi.fn(), demo: { enabled: false }, wait: vi.fn(async () => {}),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: wait }));
vi.mock("next/server", async actual => ({ ...await actual<typeof import("next/server")>(), connection: vi.fn() }));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => demo.enabled }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  requireAuthenticatedAccountId: auth, connectPikPak: connect,
  UnauthenticatedAccountError: class UnauthenticatedAccountError extends Error {},
  StorageOwnedByOtherAccountError: class StorageOwnedByOtherAccountError extends Error {},
}));

const host = "127.0.0.1:3300";
const request = (body: unknown = {}, headers: Record<string, string> = {}) => new NextRequest("http://" + host + "/api/pikpak/qrcode", {
  method: "POST", body: JSON.stringify(body), headers: { host, origin: "http://" + host, "content-type": "application/json", ...headers },
});
const issued = { device_code: "device-private", user_code: "user-visible", interval: 2, expires_in: 300,
  verification_uri_complete: "https://user.mypikpak.com/verify?user_code=user-visible" };
const denied = { error: "permission_denied", error_description: "client is not allowed to use this grant type" };
const grant = { access_token: "access-private", refresh_token: "refresh-private", id_token: "identity-private" };
const transport = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => Response.json(body, { status });
const preflight = (pkce = false) => transport.mockResolvedValueOnce(json(issued))
  .mockResolvedValueOnce(pkce ? json(denied, 403) : json({ error: "authorization_pending" }, 400));
const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
beforeEach(() => {
  vi.clearAllMocks();
  demo.enabled = false;
  auth.mockResolvedValue("account");
  vi.stubGlobal("fetch", transport.mockReset());
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("PikPak authorization", () => {
  it.each([start, status])("blocks foreign, unauthenticated, demo, non-JSON and oversized calls before OAuth", async post => {
    expect((await post(request({}, { origin: "https://outside.invalid" }))).status).toBe(403);
    expect((await post(request({}, { "content-type": "text/plain" }))).status).toBe(415);
    demo.enabled = true;
    expect((await post(request())).status).toBe(403);
    demo.enabled = false;
    const { UnauthenticatedAccountError } = await import("../../../../lib/workflow-runtime");
    auth.mockRejectedValueOnce(new UnauthenticatedAccountError());
    expect((await post(request())).status).toBe(401);
    expect((await post(request(null))).status).toBe(400);
    expect((await post(request({ x: "x".repeat(20_000) }))).status).toBe(413);
    expect(transport).not.toHaveBeenCalled();
  });

  it("keeps the device grant on the server and honors user, target, slow_down and single redemption", async () => {
    expect((await start(request({ expected: null }))).status).toBe(400);
    preflight();
    const response = await start(request({ expected: "target" }));
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = await response.json();
    expect(data).toMatchObject({ mode: "device", verificationUrl: issued.verification_uri_complete, userCode: issued.user_code, interval: 2 });
    expect(data.image).toMatch(/^data:image\/png;base64,/);
    expect(JSON.stringify(data)).not.toContain("device-private");
    expect(wait).toHaveBeenCalledWith(2000, undefined, expect.anything());
    const payload = { sessionId: data.sessionId };
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "pending" });
    auth.mockResolvedValueOnce("intruder");
    advance(3);
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "expired" });
    expect(transport).toHaveBeenCalledTimes(2);
    transport.mockResolvedValueOnce(json({ error: "slow_down" }, 400)).mockResolvedValueOnce(json(grant));
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "pending", interval: 7 });
    advance(3);
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "pending" });
    expect(transport).toHaveBeenCalledTimes(3);
    advance(5);
    const replies = await Promise.all([status(request(payload)), status(request(payload))]);
    const messages = await Promise.all(replies.map(r => r.json()));
    expect(messages).toContainEqual({ ok: true, status: "confirmed" });
    expect(JSON.stringify(messages)).not.toContain("private");
    expect(connect).toHaveBeenCalledExactlyOnceWith({ accessToken: grant.access_token, refreshToken: grant.refresh_token }, "target");
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "expired" });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("binds a loopback PKCE callback only on the authenticated status call, with the exact S256 verifier", async () => {
    preflight(true);
    const data = await (await start(request())).json();
    expect(data).toMatchObject({ ok: true, mode: "pkce", automatic: true });
    const authorize = new URL(data.verificationUrl);
    expect(authorize.origin + authorize.pathname).toBe("https://mypikpak.com/drive/auth-center");
    const p = authorize.searchParams;
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")).not.toMatch(/\bshare\b/);
    expect(p.get("redirect_uri")).toBe("http://" + host + "/api/auth/pikpak/callback");
    expect(JSON.stringify(data)).not.toMatch(/code_verifier|device-private/);
    const redirect = new URL(p.get("redirect_uri")!);
    redirect.searchParams.set("code", "one-use");
    redirect.searchParams.set("state", p.get("state")!);
    const send = () => callback(new NextRequest(redirect, { headers: { host } }));
    expect((await send()).ok).toBe(true);
    expect((await send()).ok).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(2);
    transport.mockResolvedValueOnce(json(grant));
    const result = await status(request({ sessionId: data.sessionId }));
    expect(await result.json()).toEqual({ ok: true, status: "confirmed" });
    expect(connect).toHaveBeenCalledTimes(1);
    const token = new URLSearchParams(String(transport.mock.calls[2]![1]?.body));
    expect(token.get("grant_type")).toBe("authorization_code");
    expect(token.get("code")).toBe("one-use");
    expect(token.get("redirect_uri")).toBe(p.get("redirect_uri"));
    const verifier = token.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(p.get("code_challenge"));
    expect(JSON.stringify(data)).not.toContain(verifier);
    expect(token.has("client_secret")).toBe(false);
  });

  it("on a NAS verifies the registered redirect and state before consuming a pasted callback, preserving rebind conflicts", async () => {
    preflight(true);
    const data = await (await start(request({ expected: "existing" }, { host: "nas.lan", origin: "http://nas.lan" }))).json();
    const auth = new URL(data.verificationUrl).searchParams;
    expect(data.automatic).toBe(false);
    const target = auth.get("redirect_uri")!;
    expect(target).toBe("https://mediaryscout.app/oauth/pikpak/callback");
    const payload = { sessionId: data.sessionId };
    const returned = target + "?code=one-use&state=" + auth.get("state");
    for (const url of [returned + "X", returned + "&code=two", returned.replace("mediaryscout.app", "invalid.example"), "one-use"]) {
      expect((await status(request({ ...payload, callbackUrl: url }))).status).toBe(400);
    }
    expect(transport).toHaveBeenCalledTimes(2);
    transport.mockResolvedValueOnce(json(grant));
    connect.mockRejectedValueOnce(new DriveLoginMismatch());
    expect((await status(request({ ...payload, callbackUrl: returned }))).status).toBe(409);
    expect(connect).toHaveBeenCalledWith(expect.anything(), "existing");
    expect(await (await status(request(payload))).json()).toMatchObject({ status: "expired" });
  });

  it("expires unused codes without sending a late poll", async () => {
    preflight();
    const { sessionId } = await (await start(request())).json();
    advance(301);
    expect(await (await status(request({ sessionId }))).json()).toMatchObject({ status: "expired" });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
