import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InMemoryWorkflowRepository, setVirtualEmbyEnabled } from "@media-track/workflow";
import { GET, HEAD } from "./route";
import { GET as serverGet } from "../../../../emby/[[...path]]/route";

let repo: InMemoryWorkflowRepository;
vi.mock("next/server", async importActual => ({
  ...await importActual<typeof import("next/server")>(), connection: async () => undefined,
}));
vi.mock("../../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => repo,
  isRemoteRequest: (headers: Headers) => headers.has("cf-ray"),
  getVirtualEmbyTmdbImageBaseUrl: () => "https://example.org",
  ensureVirtualEmbyTmdbEnrichment: async () => {},
}));
vi.mock("../../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));

const host = "127.0.0.1:35365";
const input = { params: Promise.resolve({ itemId: "mov_123" }) };
const request = (headers: Record<string, string> = { host }) => new NextRequest("http://" + host + "/api/playback/local/mov_123", { headers });
function handshake() {
  return serverGet(new NextRequest("http://" + host + "/emby/System/Info/Public", { headers: { host } }),
    { params: Promise.resolve({ path: ["System", "Info", "Public"] }) });
}

describe("desktop player and Docker media server are distinct surfaces", () => {
  beforeEach(() => { repo = new InMemoryWorkflowRepository(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([false, true])("keeps the container's existing Emby switch (%s)", async enabled => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    await setVirtualEmbyEnabled(repo, enabled);
    expect((await handshake()).status).toBe(enabled ? 200 : 404);
    expect((await GET(request(), input)).status).toBe(404);
    expect((await HEAD(request(), input)).status).toBe(404);
  });

  it.each([false, true])("never publishes Emby on desktop, including an upgraded profile (%s)", async enabled => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
    await setVirtualEmbyEnabled(repo, enabled);
    expect((await handshake()).status).toBe(404);
    expect((await GET(request(), input)).status).toBe(401);
    expect((await HEAD(request(), input)).status).toBe(401);
    expect((await GET(request({ host: "cinema.example" }), input)).status).toBe(404);
    expect((await GET(request({ host, "cf-ray": "fixture" }), input)).status).toBe(404);
    expect(await repo.getSetting("virtual_emby_server_id")).toBeNull();
    expect(await repo.getSetting("virtual_emby_enabled")).toBe(enabled ? "1" : "0");
  });
});
