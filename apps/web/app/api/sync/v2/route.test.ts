import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { ManagedCinema } from "../../../../lib/sync/v2";
import { protectedFiles } from "../../../../lib/sync/v2-protection";
import { GET, POST } from "./route";

let repo: WorkflowRepository;
let owner = true;
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/workflow-runtime", () => ({ getWorkflowRepository: () => repo }));
vi.mock("../../../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => owner }));
afterEach(() => { owner = true; vi.unstubAllEnvs(); });
const origin = "http://127.0.0.1:3400";
const request = (body: object, source = origin) => new NextRequest(origin + "/api/sync/v2", {
  method: "POST", headers: { host: "127.0.0.1:3400", origin: source, "content-type": "application/json" }, body: JSON.stringify(body),
});

it("keeps standalone status local and checks owner, platform, origin and strictly delimited actions before any cloud request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mediary-s4-route-"));
  const local = createSqliteWorkflowRepository({ path: join(directory, "profile.sqlite") });
  const transport = vi.fn<typeof fetch>(() => Promise.reject(new Error("not authorized")));
  const service = new ManagedCinema({ local, profile: DEFAULT_ACCOUNT_ID, dataDir: directory, surface: "nas",
    keys: protectedFiles(join(directory, "keys")), audience: "sync-test", publicKeys: { test: "test" },
    transport, clock: () => ({ elapsed: 1, boot: "test", includesSleep: true, clock: "fixture" }) });
  repo = service.repository;
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  try {
    for (let n = 0; n < 4; n++) {
      const response = await GET();
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toMatchObject({ ok: true, status: { role: "standalone", enabled: false,
        access: { view: "solo", scope: "local" }, mayBill: false, mayRunCinemaJobs: false } });
    }
    owner = false;
    expect((await GET()).status).toBe(401);
    const send = { op: "send", email: "test@example.org" };
    expect((await POST(request(send))).status).toBe(401);
    owner = true;
    expect((await POST(request(send, "https://example.net"))).status).toBe(403);
    for (const unsafe of [{ ...send, role: "host" }, { ...send, serverUrl: "https://example.test" },
      { ...send, masterKey: "x" }, { op: "drive", storageId: "s", mode: "local_override", origin: "local" }]) {
      expect((await POST(request(unsafe))).status).toBe(400);
    }
    for (const platform of ["portal", "mobile"]) {
      vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", platform);
      expect((await POST(request(send))).status).toBe(403);
    }
    vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "server");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    expect((await POST(request(send))).status).toBe(403);
    expect(transport).not.toHaveBeenCalled();
  } finally {
    await service.close();
    local.close();
    await rm(directory, { recursive: true, force: true });
  }
});
