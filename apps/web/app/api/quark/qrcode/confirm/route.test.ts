import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  StorageOwnedByOtherAccountError,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../../lib/workflow-runtime")>(
    "../../../../../lib/workflow-runtime",
  );
  return {
    ...actual,
    StorageOwnedByOtherAccountError: actual.StorageOwnedByOtherAccountError,
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
    completeQuarkQrLogin: vi.fn(),
  };
});

import { POST } from "./route";
import { completeQuarkQrLogin } from "../../../../../lib/workflow-runtime";
import { NextRequest } from "next/server";

function req(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/quark/qrcode/confirm", {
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

describe("POST /api/quark/qrcode/confirm — error mapping", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 409 + clean message when the drive is owned by another account", async () => {
    (completeQuarkQrLogin as ReturnType<typeof vi.fn>).mockRejectedValue(
      new StorageOwnedByOtherAccountError(),
    );
    const res = await POST(req({ serviceTicket: "st" }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe("该网盘账号已被本实例的其他用户连接，无法重复绑定。");
    expect(body.error).not.toMatch(/Error:|Quark/);
  });

  it("returns 502 + bare message for other errors", async () => {
    (completeQuarkQrLogin as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("exchange failed"));
    const res = await POST(req({ serviceTicket: "st" }));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toBe("exchange failed");
    expect(body.error).not.toMatch(/^Error:/);
  });

  it("returns 400 when serviceTicket is missing", async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
  });

  // `request.json()` is `any`, so a truthiness test alone lets non-strings
  // through to blow up inside string handling as a 502.
  it.each<[unknown, string]>([
    [{ serviceTicket: 123 }, "number"],
    [{ serviceTicket: {} }, "object"],
    [{ serviceTicket: [] }, "array"],
    [{ serviceTicket: true }, "boolean"],
    [{ serviceTicket: "   " }, "blank string"],
  ])("returns 400 for a non-string serviceTicket (%#: %s)", async (body) => {
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    expect((completeQuarkQrLogin as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("returns 400 (not 502) when the request body is invalid JSON", async () => {
    const res = await POST(req("{not json"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it("blocks cross-origin CSRF (403), text/plain (415), and maps UnauthenticatedAccountError to 401", async () => {
    const csrf = await POST(req({ serviceTicket: "st" }, { origin: "https://evil.example" }));
    expect(csrf.status).toBe(403);
    expect(completeQuarkQrLogin).not.toHaveBeenCalled();

    const wrongCt = await POST(req({ serviceTicket: "st" }, { "content-type": "text/plain" }));
    expect(wrongCt.status).toBe(415);
    expect(completeQuarkQrLogin).not.toHaveBeenCalled();

    (completeQuarkQrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new UnauthenticatedAccountError(),
    );
    const unauth = await POST(req({ serviceTicket: "st" }));
    expect(unauth.status).toBe(401);
  });
});
