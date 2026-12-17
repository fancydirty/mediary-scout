import { createHmac, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { GET } from "../../app/api/agent/source-setup/route";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
afterEach(() => vi.unstubAllEnvs());

it("proves desktop identity only on loopback, independently for every challenge, without disclosing credentials", async () => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", undefined);
  const token = randomBytes(32).toString("hex");
  vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", token);
  const url = "http://127.0.0.1:4001/api/agent/source-setup";
  const request = (nonce: string, extra?: Record<string, string>) => GET(new NextRequest(url + "?challenge=" + nonce, {
    headers: { host: "127.0.0.1:4001", ...extra },
  }));
  for (const nonce of ["X".repeat(43), "A".repeat(43)]) {
    const res = await request(nonce);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ proof: createHmac("sha256", token).update("mediary-desktop-source-v1:" + nonce).digest("base64url") });
  }
  expect((await request("wrong")).status).toBe(404);
  expect((await request("A".repeat(43), { host: "10.0.1.1:4001" })).status).toBe(404);
  expect((await request("A".repeat(43), { "x-mediary-remote": "opentunnel" })).status).toBe(404);
  vi.stubEnv("MEDIA_TRACK_DESKTOP", undefined);
  expect((await request("A".repeat(43))).status).toBe(404);
});
