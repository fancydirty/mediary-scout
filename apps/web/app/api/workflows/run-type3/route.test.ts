import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../../lib/workflow-runtime", () => ({
  runScheduledType3: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { GET, POST } from "./route";
import { runScheduledType3 } from "../../../../lib/workflow-runtime";

function request(method: "GET" | "POST", options?: { secret?: string; force?: boolean }) {
  const url = new URL("http://localhost/api/workflows/run-type3");
  if (options?.force) url.searchParams.set("force", "1");
  return new NextRequest(url, {
    method,
    ...(options?.secret ? { headers: { "x-media-track-worker-secret": options.secret } } : {}),
  });
}

describe("/api/workflows/run-type3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "");
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("rejects forced demo-mode sweeps without running patrol", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");

    const response = await GET(request("GET", { force: true }));

    expect(response.status).toBe(403);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("rejects a mismatched configured worker secret", async () => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "expected");

    const response = await POST(request("POST", { secret: "wrong" }));

    expect(response.status).toBe(401);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("accepts a configured worker secret and preserves the force flag", async () => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "expected");

    const response = await GET(request("GET", { secret: "expected", force: true }));

    expect(response.status).toBe(200);
    expect(runScheduledType3).toHaveBeenCalledWith({ force: true });
  });

  it.each([undefined, "", "   "])("fails closed without a usable secret (%s)", async secret => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", secret);
    expect((await GET(request("GET", { force: true }))).status).toBe(401);
    expect((await POST(request("POST"))).status).toBe(401);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });

  it("rejects cross-site forced sweeps even with the worker header", async () => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "expected");
    const req = request("GET", { secret: "expected", force: true });
    req.headers.set("sec-fetch-site", "cross-site");
    expect((await GET(req)).status).toBe(403);
    expect(runScheduledType3).not.toHaveBeenCalled();
  });
});
