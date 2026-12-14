import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});

vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: vi.fn(() => false) }));

const cancelQueuedWorkflowRun = vi.fn();
const getCurrentAccountId = vi.fn(async () => "acct_default");

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: () => getCurrentAccountId(),
  getWorkflowRepository: vi.fn(() => ({ cancelQueuedWorkflowRun })),
}));

import { isDemoMode } from "../../../../lib/demo-mode";
import { POST } from "./route";

function post(body: unknown, headers?: Record<string, string>) {
  return POST(
    new NextRequest("http://localhost/api/activity/cancel", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/activity/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isDemoMode).mockReturnValue(false);
    getCurrentAccountId.mockResolvedValue("acct_default");
  });

  it("never submits a read-only viewer reference to the local workflow", async () => {
    expect((await post({ runId: "remote:1234567890abcdef12345678" })).status).toBe(403);
    expect(cancelQueuedWorkflowRun).not.toHaveBeenCalled();
  });

  it("cancels a queued run on a valid same-origin JSON request", async () => {
    cancelQueuedWorkflowRun.mockResolvedValue({ status: "cancelled" });

    const res = await post({ runId: "run_queued_1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "cancelled" });
    expect(cancelQueuedWorkflowRun).toHaveBeenCalledWith("run_queued_1", "acct_default");
  });

  it("rejects missing runId with 400 and demo mode with 403", async () => {
    const missingRes = await post({});
    expect(missingRes.status).toBe(400);

    vi.mocked(isDemoMode).mockReturnValue(true);
    const demoRes = await post({ runId: "run_queued_1" });
    expect(demoRes.status).toBe(403);
    expect(cancelQueuedWorkflowRun).not.toHaveBeenCalled();
  });

  it("enforces same-origin CSRF (403), application/json content-type (415), and authentication (401)", async () => {
    const csrfRes = await post(
      { runId: "run_queued_1" },
      { origin: "https://attacker.example", "sec-fetch-site": "cross-site" },
    );
    expect(csrfRes.status).toBe(403);

    const badTypeRes = await post(
      { runId: "run_queued_1" },
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(badTypeRes.status).toBe(415);

    getCurrentAccountId.mockResolvedValue("acct_unauthenticated");
    const unauthRes = await post({ runId: "run_queued_1" });
    expect(unauthRes.status).toBe(401);

    expect(cancelQueuedWorkflowRun).not.toHaveBeenCalled();
  });
});
