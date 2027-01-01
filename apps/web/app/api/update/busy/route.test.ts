import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn(async () => undefined) };
});

const isUpdaterToken = vi.fn();
vi.mock("../../../../lib/updater-client", () => ({
  isUpdaterToken: (...args: unknown[]) => isUpdaterToken(...args),
}));

vi.mock("../../../../lib/has-active-workflow-runs", { spy: true });

const repository = { listAccounts: vi.fn(), listActiveWorkflowRuns: vi.fn() };
vi.mock("../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => repository,
}));

import { hasActiveWorkflowRuns } from "../../../../lib/has-active-workflow-runs";
import { CinemaError } from "../../../../lib/sync/v2-access";
import { clearUpdateHold, setUpdateHold, whileInFlight } from "../../../../lib/update-hold";
import { POST } from "../hold/route";
import { GET } from "./route";

const probe = () => GET(new Request("http://localhost/api/update/busy", { headers: { authorization: "Bearer t" } }));

describe("GET /api/update/busy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", undefined);
    isUpdaterToken.mockResolvedValue(true);
    repository.listAccounts.mockResolvedValue([]);
    repository.listActiveWorkflowRuns.mockResolvedValue([]);
  });

  afterEach(() => {
    clearUpdateHold();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is 401 without the updater token and does not look at runs", async () => {
    isUpdaterToken.mockResolvedValue(false);
    const response = await GET(new Request("http://localhost/api/update/busy"));
    expect(response.status).toBe(401);
    expect(hasActiveWorkflowRuns).not.toHaveBeenCalled();
  });

  it("reports busy from every account, not the default account alone", async () => {
    isUpdaterToken.mockResolvedValue(true);
    repository.listAccounts.mockResolvedValue([{ id: "other" }]);
    repository.listActiveWorkflowRuns.mockResolvedValueOnce([{ workflowRun: { status: "running" } }]);
    const response = await GET(new Request("http://localhost/api/update/busy", { headers: { authorization: "Bearer t" } }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"busy":true}');
    expect(hasActiveWorkflowRuns).toHaveBeenCalledWith(repository, { holdStartedAt: null, now: expect.any(Number) });
  });

  it("is busy while a worker tick or patrol is in flight, without asking the database", async () => {
    isUpdaterToken.mockResolvedValue(true);
    let release!: () => void;
    const pending = whileInFlight(() => new Promise<void>((resolve) => (release = resolve)));
    try {
      const response = await GET(new Request("http://localhost/api/update/busy", { headers: { authorization: "Bearer t" } }));
      expect(await response.json()).toEqual({ busy: true });
      expect(hasActiveWorkflowRuns).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
  });

  it("passes the hold's start time once the updater has taken it", async () => {
    isUpdaterToken.mockResolvedValue(true);
    const takenAt = Date.now() - 20_000;
    setUpdateHold(takenAt, 60_000);
    try {
      const response = await GET(new Request("http://localhost/api/update/busy", { headers: { authorization: "Bearer t" } }));
      expect(await response.json()).toEqual({ busy: false });
      expect(hasActiveWorkflowRuns).toHaveBeenCalledWith(repository, { holdStartedAt: takenAt, now: expect.any(Number) });
    } finally {
      clearUpdateHold();
    }
  });

  it("answers an old updater's immediate post-hold probe with exact idle JSON", async () => {
    const response = await POST(new Request("http://localhost/api/update/hold", {
      method: "POST", headers: { authorization: "Bearer t" }, body: '{"hold":true}',
    }));
    expect(await response.text()).toBe('{"hold":true}');
    expect(await (await probe()).text()).toBe('{"busy":false}');
  });

  it.each(["recheck", "partition_changed"])("uses local execution state when sync reports %s", async code => {
    repository.listActiveWorkflowRuns.mockRejectedValue(new CinemaError(code, 403));
    const response = await probe();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"busy":false}');
    await whileInFlight(async () => {
      expect(await (await probe()).text()).toBe('{"busy":true}');
    });
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    const unknown = await probe();
    expect(unknown.status).toBe(503);
    expect(await unknown.text()).toBe('{"busy":true}');
  });

  it("fails closed on unexpected storage faults without returning their details", async () => {
    repository.listActiveWorkflowRuns.mockRejectedValue(new Error("private"));
    const response = await probe();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"busy":true}');
  });

  it("rechecks local work after asynchronous repository reads", async () => {
    let finish!: () => void;
    let task!: Promise<void>;
    repository.listActiveWorkflowRuns.mockImplementationOnce(async () => {
      task = whileInFlight(() => new Promise<void>(resolve => { finish = resolve; }));
      return [];
    });
    try {
      expect(await (await probe()).text()).toBe('{"busy":true}');
    } finally {
      finish();
      await task;
    }
  });

  it("throttles each busy reason and logs no credentials", async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    repository.listActiveWorkflowRuns.mockResolvedValue([{ workflowRun: { status: "running" } }]);
    await probe();
    await probe();
    await whileInFlight(probe);
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    setUpdateHold(Date.now());
    await probe();
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      "[update] busy: activeRun", "[update] busy: inFlight", "[update] busy: holdGrace",
    ]);
  });
});
