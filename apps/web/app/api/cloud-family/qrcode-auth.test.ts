import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { POST as pan115 } from "../115/qrcode/route";
import { POST as guangya } from "../guangya/qrcode/route";
import { POST as pan123 } from "../pan123/qrcode/route";
import { POST as quark } from "../quark/qrcode/route";
import { POST as tianyi } from "../tianyi/qrcode/route";
import { POST as uc } from "../uc/qrcode/route";

vi.mock("../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_unauthenticated",
  UNAUTHENTICATED_ACCOUNT_ID: "acct_unauthenticated",
}));
afterEach(() => vi.unstubAllGlobals());

it.each(Object.entries({ pan115, guangya, pan123, quark, tianyi, uc }))(
  "%s rejects cross-site and unsigned QR creation before contacting the drive", async (_, post) => {
    const network = vi.fn(() => { throw Error("unexpected QR request"); });
    vi.stubGlobal("fetch", network);
    const req = (origin: string) => new NextRequest("http://localhost/api/drive/qrcode", {
      method: "POST", headers: { host: "localhost", origin },
    });
    expect((await post(req("https://foreign.example"))).status).toBe(403);
    expect((await post(req("http://localhost"))).status).toBe(401);
    expect(network).not.toHaveBeenCalled();
  },
);
