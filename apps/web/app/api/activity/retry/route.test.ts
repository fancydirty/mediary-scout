import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});

vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: vi.fn(() => false) }));

const retryFailedWorkflowRun = vi.fn();
const getWorkflowRunSnapshot = vi.fn();
const getCurrentAccountId = vi.fn(async () => "acct_default");
const resolveQueueStorage = vi.fn();
const checkQueueDiscovery = vi.fn();

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: () => getCurrentAccountId(),
  getWorkflowRepository: vi.fn(() => ({ retryFailedWorkflowRun, getWorkflowRunSnapshot, getAccountSetting: async () => null })),
  resolveQueueStorage: (...args: unknown[]) => resolveQueueStorage(...args),
  checkQueueDiscovery: (...args: unknown[]) => checkQueueDiscovery(...args),
}));

vi.mock("../../../../lib/sync", { spy: true });

import { isDemoMode } from "../../../../lib/demo-mode";
import { routeMediarySyncAcquisition } from "../../../../lib/sync";
import { POST } from "./route";

function post(body: unknown, headers?: Record<string, string>) {
  return POST(
    new NextRequest("http://localhost/api/activity/retry", {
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

describe("POST /api/activity/retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(routeMediarySyncAcquisition).mockReset();
    vi.mocked(isDemoMode).mockReturnValue(false);
    getCurrentAccountId.mockResolvedValue("acct_default");
    resolveQueueStorage.mockResolvedValue({ id: "drive", provider: "quark", frozen: false, unknown: false });
    checkQueueDiscovery.mockResolvedValue(null);
  });

  it("never submits a read-only viewer reference to the local workflow", async () => {
    expect((await post({ runId: "remote:1234567890abcdef12345678" })).status).toBe(403);
    expect(getWorkflowRunSnapshot).not.toHaveBeenCalled();
  });

  it("returns the retried result after checking the failed run's workspace", async () => {
    retryFailedWorkflowRun.mockResolvedValue({ status: "retried" });
    getWorkflowRunSnapshot.mockResolvedValue({ connectedStorageId: "drive", workflowRun: { kind: "type2_init", status: "failed" } });
    expect(await (await post({ runId: "r1" })).json()).toEqual({ status: "retried" });
    expect(getWorkflowRunSnapshot).toHaveBeenCalledWith("r1", "acct_default");
    expect(resolveQueueStorage).toHaveBeenCalledWith("acct_default", "drive", expect.anything());
    expect(checkQueueDiscovery).toHaveBeenCalledBefore(retryFailedWorkflowRun);
  });

  it("does not requeue a claimable failed run when discovery is unavailable", async () => {
    getWorkflowRunSnapshot.mockResolvedValue({ connectedStorageId: "drive", workflowRun: { kind: "type2_init", status: "failed" } });
    checkQueueDiscovery.mockResolvedValue({ status: "unsupported", message: "Configure a connector" });
    expect(await (await post({ runId: "r1" })).json()).toEqual({ status: "not_retriable", reason: "discovery_unavailable", message: "Configure a connector" });
    expect(checkQueueDiscovery).toHaveBeenCalledWith(expect.anything(), "acct_default", expect.objectContaining({ id: "drive" }), "drive");
    expect(retryFailedWorkflowRun).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "already_running_on_peer", peer: { deviceId: "peer", label: "客厅" }, since: 1 }, 200, "设备「客厅」正在处理中，无需重复提交。"],
    [{ status: "already_queued", ticketKey: "key" }, 200, "这项任务已在同步组队列中，无需重复提交。"],
    [{ status: "dispatched_to_peer", peer: { deviceId: "peer", label: "客厅" }, ticketKey: "key" }, 202, "已交给主处理设备「客厅」处理。"],
    [{ status: "queued_waiting_for_peer", waitingFor: [], ticketKey: "key" }, 202, "主处理设备当前离线，已排入同步组队列，上线后自动接手。"],
  ] as const)("reports remote receipt %j with the correct admission result", async (receipt, status, message) => {
    getWorkflowRunSnapshot.mockResolvedValue({ connectedStorageId: "drive", workflowRun: { kind: "type2_init", status: "failed" } });
    vi.mocked(routeMediarySyncAcquisition).mockResolvedValueOnce(receipt.status === "queued_waiting_for_peer" ? { ...receipt, waitingFor: [] } : receipt);
    const response = await post({ runId: "r1" });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(status === 200 ? { status: "not_retriable", reason: "not_failed", message }
      : { status: "retried", message, ...(receipt.status === "dispatched_to_peer" ? { delegatedToLabel: receipt.peer.label } : {}) });
    expect(retryFailedWorkflowRun).not.toHaveBeenCalled();
  });

  it("reports kind_not_retriable for a patrol run so the UI can explain the real remedy", async () => {
    // type3_monitor has no queue claimer: requeueing it would strand the run in
    // `queued` forever and re-block the season. The user's remedy is to trigger a
    // patrol, NOT to retry — so the UI must not say "可能已在处理".
    retryFailedWorkflowRun.mockResolvedValue({ status: "not_retriable" });
    getWorkflowRunSnapshot.mockResolvedValue({
      workflowRun: { id: "r2", kind: "type3_monitor", status: "failed" },
    });

    const body = (await (await post({ runId: "r2" })).json()) as Record<string, unknown>;

    expect(body).toEqual({ status: "not_retriable", reason: "kind_not_retriable" });
  });

  it("reports not_failed for a RUNNING patrol — refused for status, not kind", async () => {
    // Status is checked before kind: a running patrol was refused because it is
    // not failed, so telling the user "巡检任务不能重试" would explain the wrong
    // thing. Without the status-first ordering this returns kind_not_retriable.
    retryFailedWorkflowRun.mockResolvedValue({ status: "not_retriable" });
    getWorkflowRunSnapshot.mockResolvedValue({
      workflowRun: { id: "r4", kind: "type3_monitor", status: "running" },
    });

    const body = (await (await post({ runId: "r4" })).json()) as Record<string, unknown>;

    expect(body).toEqual({ status: "not_retriable", reason: "not_failed" });
  });

  it("reports not_failed when a claimable run is refused for its status", async () => {
    retryFailedWorkflowRun.mockResolvedValue({ status: "not_retriable" });
    getWorkflowRunSnapshot.mockResolvedValue({
      workflowRun: { id: "r3", kind: "type2_init", status: "running" },
    });

    const body = (await (await post({ runId: "r3" })).json()) as Record<string, unknown>;

    expect(body).toEqual({ status: "not_retriable", reason: "not_failed" });
  });

  it("falls back to not_failed when the run cannot be read back", async () => {
    retryFailedWorkflowRun.mockResolvedValue({ status: "not_retriable" });
    getWorkflowRunSnapshot.mockResolvedValue(null);

    const body = (await (await post({ runId: "missing" })).json()) as Record<string, unknown>;

    expect(body).toEqual({ status: "not_retriable", reason: "not_failed" });
  });

  it("rejects a request without a runId", async () => {
    const res = await post({});

    expect(res.status).toBe(400);
    expect(retryFailedWorkflowRun).not.toHaveBeenCalled();
  });

  it("refuses to mutate anything in demo mode", async () => {
    vi.mocked(isDemoMode).mockReturnValue(true);

    const res = await post({ runId: "r1" });

    expect(res.status).toBe(403);
    expect(retryFailedWorkflowRun).not.toHaveBeenCalled();
  });

  it("rejects cross-origin requests with 403, non-JSON content-type with 415, and unauthenticated callers with 401", async () => {
    const csrfRes = await post(
      { runId: "r1" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    );
    expect(csrfRes.status).toBe(403);

    const badTypeRes = await post({ runId: "r1" }, { "content-type": "text/plain" });
    expect(badTypeRes.status).toBe(415);

    getCurrentAccountId.mockResolvedValue("acct_unauthenticated");
    const unauthRes = await post({ runId: "r1" });
    expect(unauthRes.status).toBe(401);

    expect(retryFailedWorkflowRun).not.toHaveBeenCalled();
  });
});
