import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    isRemoteRequest: actual.isRemoteRequest,
    hasLoginPassword: vi.fn(async () => false),
    lanAuthRequired: vi.fn(async () => false),
    currentBrowser: vi.fn(async () => null),
  };
});

import { GET } from "./route";
import * as runtime from "../../../../lib/workflow-runtime";

const TUNNEL = { "cf-ray": "8f3-abc", "cf-connecting-ip": "203.0.113.7" };
const get = (headers: Record<string, string> = {}) =>
  GET(new NextRequest("http://localhost:3000/api/auth/bootstrap", { headers: {host:"localhost:3000",...headers} }));

describe("GET /api/auth/bootstrap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("tells the login page whether the visitor came through the tunnel (single user)", async () => {
    expect(await (await get(TUNNEL)).json()).toMatchObject({ passwordSet: false, remote: true });
    expect(await (await get()).json()).toMatchObject({ passwordSet: false, remote: false });
    const opentunnelRes = await GET(new NextRequest("https://cinema.example/api/auth/bootstrap", {
      headers: {
        host: "cinema.example:443",
        "x-forwarded-proto": "https",
        "x-mediary-remote": "opentunnel",
      },
    }));
    expect(await opentunnelRes.json()).toEqual({ passwordSet: false, remote: true, entry: "opentunnel" });
  });

  it("fails closed when the password state cannot be read", async () => {
    vi.mocked(runtime.hasLoginPassword).mockResolvedValueOnce("unknown");
    const response = await get({ "x-mediary-remote": "opentunnel" });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ passwordSet: "unknown", remote: true });
  });
});
