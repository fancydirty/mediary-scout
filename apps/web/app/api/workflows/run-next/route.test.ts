import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../../lib/workflow-runtime", () => ({
  runNextQueuedWorkflow: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { GET, POST } from "./route";
import { runNextQueuedWorkflow } from "../../../../lib/workflow-runtime";

function request(method: "GET" | "POST", secret?: string) {
  return new NextRequest("http://localhost/api/workflows/run-next", {
    method,
    ...(secret ? { headers: { "x-media-track-worker-secret": secret } } : {}),
  });
}

describe("/api/workflows/run-next", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "");
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("rejects demo-mode requests without running the worker", async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");

    const response = await GET(request("GET"));

    expect(response.status).toBe(403);
    expect(runNextQueuedWorkflow).not.toHaveBeenCalled();
  });

  it("rejects a mismatched configured worker secret", async () => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "expected");

    const response = await POST(request("POST", "wrong"));

    expect(response.status).toBe(401);
    expect(runNextQueuedWorkflow).not.toHaveBeenCalled();
  });

  it("accepts the configured worker secret", async () => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", "expected");

    const response = await POST(request("POST", "expected"));

    expect(response.status).toBe(200);
    expect(runNextQueuedWorkflow).toHaveBeenCalledOnce();
  });

  it.each([undefined, "", "   "])("fails closed without a usable secret (%s)", async secret => {
    vi.stubEnv("MEDIA_TRACK_WORKER_SECRET", secret);
    expect((await GET(request("GET"))).status).toBe(401);
    expect((await POST(request("POST", "guess"))).status).toBe(401);
    expect(runNextQueuedWorkflow).not.toHaveBeenCalled();
  });
});
