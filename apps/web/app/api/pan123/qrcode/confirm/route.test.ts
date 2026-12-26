import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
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
    completePan123QrLogin: vi.fn(),
  };
});

import { POST } from "./route";
import { DriveLoginMismatch } from "../../../../../lib/settings-drive";
import { completePan123QrLogin } from "../../../../../lib/workflow-runtime";

const VALID_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjF9.signature_123";

function req(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/pan123/qrcode/confirm", {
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

describe("POST /api/pan123/qrcode/confirm — CSRF, auth, and error mapping", () => {
  beforeEach(() => vi.clearAllMocks());

  it("blocks cross-origin CSRF (403) and text/plain (415) before calling completePan123QrLogin", async () => {
    const csrf = await POST(req({ token: VALID_JWT }, { origin: "https://evil.example" }));
    expect(csrf.status).toBe(403);
    expect(completePan123QrLogin).not.toHaveBeenCalled();

    const wrongCt = await POST(req({ token: VALID_JWT }, { "content-type": "text/plain" }));
    expect(wrongCt.status).toBe(415);
    expect(completePan123QrLogin).not.toHaveBeenCalled();
  });

  it("maps UnauthenticatedAccountError to 401 and StorageOwnedByOtherAccountError to 409", async () => {
    (completePan123QrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new UnauthenticatedAccountError(),
    );
    expect((await POST(req({ token: VALID_JWT }))).status).toBe(401);

    (completePan123QrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new StorageOwnedByOtherAccountError(),
    );
    expect((await POST(req({ token: VALID_JWT }))).status).toBe(409);
  });

  it("returns 400 for invalid token and 200 on valid confirm", async () => {
    expect((await POST(req({ token: "not-a-jwt" }))).status).toBe(400);

    (completePan123QrLogin as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      storageId: "cs_pan123_1",
      providerUid: "u1",
    });
    const ok = await POST(req({ token: VALID_JWT }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });

  it("maps DriveLoginMismatch to 409 and rejects malformed expected with 400", async () => {
    for (const expected of [null, 123, "   "]) {
      const bad = await POST(req({ token: VALID_JWT, expected }));
      expect(bad.status).toBe(400);
      expect(completePan123QrLogin).not.toHaveBeenCalled();
    }
    (completePan123QrLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new DriveLoginMismatch());
    const mismatch = await POST(req({ token: VALID_JWT, expected: "ref_target" }));
    expect(mismatch.status).toBe(409);
  });
});
