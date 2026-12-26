import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  StorageOwnedByOtherAccountError,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
// Mock completePan115QrLogin so we can throw controlled errors. Keep the class
// symbol real (re-exported) so `instanceof` in the route still works.
vi.mock("../../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../../lib/workflow-runtime")>(
    "../../../../../lib/workflow-runtime",
  );
  return {
    ...actual,
    StorageOwnedByOtherAccountError: actual.StorageOwnedByOtherAccountError,
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
    completePan115QrLogin: vi.fn(),
  };
});

import { POST } from "./route";
import { DriveLoginMismatch } from "../../../../../lib/settings-drive";
import { completePan115QrLogin } from "../../../../../lib/workflow-runtime";
import { NextRequest } from "next/server";

function req(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/115/qrcode/confirm", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost",
      host: "localhost",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const validBody = { session: { uid: "u", time: 1, sign: "s" } };

describe("POST /api/115/qrcode/confirm — error mapping", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 409 + clean message when the drive is owned by another account", async () => {
    (completePan115QrLogin as ReturnType<typeof vi.fn>).mockRejectedValue(
      new StorageOwnedByOtherAccountError(),
    );
    const res = await POST(req(validBody));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe("该网盘账号已被本实例的其他用户连接，无法重复绑定。");
    expect(body.error).not.toMatch(/Error:|StorageOwned/);
  });

  it("returns a safe 502 message for other (infra) errors", async () => {
    (completePan115QrLogin as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("upstream 500 private-uid-9421"));
    const res = await POST(req(validBody));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).not.toContain("private-uid-9421");
    expect(body.error).toContain("登录失败");
    expect(body.error).not.toMatch(/^Error:/);
  });

  it("returns 400 when session params are missing", async () => {
    const res = await POST(req({ session: {} }));
    expect(res.status).toBe(400);
  });

  it("returns 400 (not 502) when the request body is invalid JSON", async () => {
    const res = await POST(req("{not json"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it("blocks cross-origin CSRF (403), text/plain (415), and maps UnauthenticatedAccountError to 401", async () => {
    const csrf = await POST(req(validBody, { origin: "https://evil.example" }));
    expect(csrf.status).toBe(403);
    expect(completePan115QrLogin).not.toHaveBeenCalled();

    const wrongCt = await POST(req(validBody, { "content-type": "text/plain" }));
    expect(wrongCt.status).toBe(415);
    expect(completePan115QrLogin).not.toHaveBeenCalled();

    (completePan115QrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new UnauthenticatedAccountError(),
    );
    const unauth = await POST(req(validBody));
    expect(unauth.status).toBe(401);
  });

  it("maps DriveLoginMismatch to 409 and rejects malformed expected with 400", async () => {
    for (const expected of [null, 123, "   "]) {
      const bad = await POST(req({ ...validBody, expected }));
      expect(bad.status).toBe(400);
      expect(completePan115QrLogin).not.toHaveBeenCalled();
    }
    (completePan115QrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new DriveLoginMismatch());
    const mismatch = await POST(req({ ...validBody, expected: "ref_target" }));
    expect(mismatch.status).toBe(409);
  });
});
