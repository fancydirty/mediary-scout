import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  SESSION_COOKIE_NAME: "mt_session",
  isCookieSecure: vi.fn(() => false),
  hasLoginPassword: vi.fn(async () => true),
  lanAuthRequired: vi.fn(async () => true),
  loginAccount: vi.fn(async () => ({ ok: true, signedCookie: "signed-token" })),
}));

import { POST } from "./route";
import * as runtime from "../../../../lib/workflow-runtime";

function post(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost:3000/api/auth/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      host: "localhost:3000",
      ...headers,
    },
    body: JSON.stringify({ username: "owner", password: "correct horse" }),
  });
}

describe("POST /api/auth/login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks cross-origin CSRF with 403 and text/plain requests with 415", async () => {
    const crossOrigin = await POST(post({ origin: "https://evil.example" }));
    expect(crossOrigin.status).toBe(403);
    expect(runtime.loginAccount).not.toHaveBeenCalled();

    const textPlain = await POST(post({ "content-type": "text/plain" }));
    expect(textPlain.status).toBe(415);
    expect(runtime.loginAccount).not.toHaveBeenCalled();
  });

  it("bounds the login payload even without Content-Length", async () => {
    const req = new NextRequest("http://localhost:3000/api/auth/login", {
      method: "POST", headers: post().headers,
      body: JSON.stringify({ password: "x".repeat(100_000) }),
    });
    expect((await POST(req)).status).toBe(413);
    expect(runtime.loginAccount).not.toHaveBeenCalled();
  });

  it("sets session cookie on valid same-origin JSON login", async () => {
    const res = await POST(post());
    expect(res.status).toBe(200);
    expect(runtime.loginAccount).toHaveBeenCalledTimes(1);
    expect(res.headers.get("set-cookie")).toContain("mt_session=signed-token");
  });
  it("does not issue a session when password state is unknown or when a duration is malformed", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValueOnce("unknown");
    expect((await POST(post())).status).toBe(503);
    const malformed = new NextRequest("http://localhost:3000/api/auth/login", {
      method:"POST", headers:post().headers, body:JSON.stringify({password:"sample", remember:"true"}),
    });
    expect((await POST(malformed)).status).toBe(400);
    expect(runtime.loginAccount).not.toHaveBeenCalled();
  });

  it("returns no-store JSON 503 when session issuance throws", async () => {
    vi.mocked(runtime.loginAccount).mockRejectedValueOnce(new Error("DB down"));
    const res = await POST(post());
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ error: "暂时无法创建登录会话，请重试。" });
  });

  it("shares one direct-listener throttle key across rotated X-Forwarded-For and forged CF-Connecting-IP headers", async () => {
    await POST(post({ "x-forwarded-for": "192.168.3.1" }));
    await POST(post({ "x-forwarded-for": "192.168.3.2" }));
    const forgedCfA = new NextRequest("https://localhost:3000/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://localhost:3000",
        host: "localhost:3000",
        "x-forwarded-proto": "https",
        "cf-connecting-ip": "203.0.113.10",
      },
      body: JSON.stringify({ password: "correct horse" }),
    });
    const forgedCfB = new NextRequest("https://localhost:3000/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://localhost:3000",
        host: "localhost:3000",
        "x-forwarded-proto": "https",
        "cf-connecting-ip": "203.0.113.11",
      },
      body: JSON.stringify({ password: "correct horse" }),
    });
    await POST(forgedCfA);
    await POST(forgedCfB);
    expect(runtime.loginAccount).toHaveBeenNthCalledWith(
      1,
      "",
      "correct horse",
      "|direct",
      expect.objectContaining({ remoteEntry: "lan" }),
    );
    expect(runtime.loginAccount).toHaveBeenNthCalledWith(
      2,
      "",
      "correct horse",
      "|direct",
      expect.objectContaining({ remoteEntry: "lan" }),
    );
    expect(runtime.loginAccount).toHaveBeenNthCalledWith(
      3,
      "",
      "correct horse",
      "|direct",
      expect.objectContaining({ remoteEntry: "proxy" }),
    );
    expect(runtime.loginAccount).toHaveBeenNthCalledWith(
      4,
      "",
      "correct horse",
      "|direct",
      expect.objectContaining({ remoteEntry: "proxy" }),
    );
  });
});
