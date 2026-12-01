import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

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

  it("accepts same-origin empty POST without Content-Type (matching account-identity.tsx) and clears cookie", async () => {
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
    expect(runtime.logoutSession).toHaveBeenCalledWith("session-abc");
    expect(res.cookies.get("mt_session")?.value).toBe("");
  });
});
