import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  SESSION_COOKIE_NAME: "mt_session",
  isCookieSecure: vi.fn(() => false),
  logoutSession: vi.fn(async () => undefined),
}));

import { POST } from "./route";
import * as runtime from "../../../../lib/workflow-runtime";

describe("POST /api/auth/logout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks cross-origin logout CSRF with 403 before destroying session", async () => {
    const req = new NextRequest("http://localhost:3000/api/auth/logout", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        host: "localhost:3000",
      },
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(runtime.logoutSession).not.toHaveBeenCalled();
  });

  it("ends only the browser session for the exact tunnel host", async () => {
    const res = await POST(new NextRequest("https://private.example/api/auth/logout", {
      method: "POST",
      headers: {
        host: "private.example", origin: "https://private.example", "x-forwarded-proto": "https",
        "x-mediary-remote": "opentunnel", cookie: "mt_session=legacy; __Host-mt_session=remote",
      },
    }));
    expect(runtime.logoutSession).toHaveBeenCalledWith("remote", { remoteEntry: "opentunnel", remoteOrigin: "https://private.example" });
    expect(res.cookies.get("__Host-mt_session")?.value).toBe("");
    expect(res.cookies.get("mt_session")).toBeUndefined();
  });

  it("accepts same-origin empty POST without Content-Type and clears cookie", async () => {
    const req = new NextRequest("http://localhost:3000/api/auth/logout", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        host: "localhost:3000",
        cookie: "mt_session=session-abc",
      },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(runtime.logoutSession).toHaveBeenCalledWith("session-abc", { remoteEntry: "lan", remoteOrigin: "http://localhost:3000" });
    expect(res.cookies.get("mt_session")?.secure).toBeFalsy();
    expect(res.cookies.get("mt_session")?.value).toBe("");
  });
  it("does not clear the cookie or acknowledge a failed revocation", async () => {
    vi.mocked(runtime.logoutSession).mockRejectedValueOnce(new Error("unavailable"));
    const res = await POST(new NextRequest("https://private.example/api/auth/logout", { method:"POST", headers:{
      host:"private.example", origin:"https://private.example", "x-forwarded-proto":"https",
      "x-mediary-remote":"opentunnel", cookie:"__Host-mt_session=remote",
    }}));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ok:false});
    expect(res.headers.has("set-cookie")).toBe(false);
  });

  it("refuses to clear a replacement cookie when expected sessionKey does not match", async () => {
    vi.mocked(runtime.logoutSession).mockResolvedValueOnce("mismatch");
    const sessionKey = "a".repeat(43);
    const res = await POST(new NextRequest("https://private.example/api/auth/logout", {
      method: "POST",
      headers: {
        host: "private.example",
        origin: "https://private.example",
        "x-forwarded-proto": "https",
        "x-mediary-remote": "opentunnel",
        "content-type": "application/json; charset=utf-8",
        cookie: "__Host-mt_session=new-session",
      },
      body: JSON.stringify({ sessionKey }),
    }));
    expect(runtime.logoutSession).toHaveBeenCalledWith(
      "new-session",
      { remoteEntry: "opentunnel", remoteOrigin: "https://private.example" },
      sessionKey,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, mismatch: true });
    expect(res.headers.has("set-cookie")).toBe(false);
  });
});
