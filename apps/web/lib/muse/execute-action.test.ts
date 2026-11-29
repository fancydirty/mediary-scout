import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

const queueCandidateTrackingMock = vi.fn();
const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));

vi.mock("../workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
  return {
    ...actual,
    getWorkflowRepository: () => state.repo!,
    queueCandidateTracking: (...args: unknown[]) => queueCandidateTrackingMock(...args),
  };
});

import { clearMuseActionIdempotencyCacheForTests, executeMuseAction } from "./execute-action";

describe("executeMuseAction durable uncertain lock linearizability", () => {
  beforeEach(() => {
    clearMuseActionIdempotencyCacheForTests();
    queueCandidateTrackingMock.mockReset();
    state.repo = new InMemoryWorkflowRepository();
  });

  it("blocks a racing retry that paused between pre-check and CAS when owner settles aborted_uncertain", async () => {
    const baseRepo = state.repo!;
    const accountId = "acct_race";
    const toolCallId = "tc_aborted_race";
    const uncertainKey = `muse:uncertain_tool_call:${toolCallId}`;

    // Pause Worker 2 right after its first read of `uncertainKey` (= null) and before it reads the dict.
    let releaseWorker2!: () => void;
    let worker2Paused!: () => void;
    const worker2Gate = new Promise<void>((r) => {
      releaseWorker2 = r;
    });
    const worker2AtPause = new Promise<void>((r) => {
      worker2Paused = r;
    });

    let uncertainReadCount = 0;
    const wrappedRepo = Object.create(baseRepo) as InMemoryWorkflowRepository;
    wrappedRepo.getAccountSetting = async (acct: string, key: string) => {
      const val = await baseRepo.getAccountSetting(acct, key);
      if (key === uncertainKey) {
        uncertainReadCount += 1;
        // 1st read = Worker 1 pre-check; 2nd read = Worker 1 post-CAS recheck; 3rd read = Worker 2 pre-check!
        if (uncertainReadCount === 3) {
          worker2Paused();
          await worker2Gate;
        }
      }
      return val;
    };
    state.repo = wrappedRepo;

    const ac1 = new AbortController();
    let releaseSideEffect1!: () => void;
    const sideEffect1Started = new Promise<void>((resolve) => {
      queueCandidateTrackingMock.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseSideEffect1 = r;
        });
        // Simulate non-ok return after abort fired while side effect was in flight
        return { status: "unsupported", message: "aborted" };
      });
    });

    const input = {
      action: "acquire_movie" as const,
      tmdbId: 693134,
      mediaType: "movie" as const,
      title: "沙丘2",
    };

    const worker1Promise = executeMuseAction({
      input,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
      signal: ac1.signal,
    });

    await sideEffect1Started;

    // Clear in-process inFlight map to simulate a SECOND worker process racing with Worker 1!
    clearMuseActionIdempotencyCacheForTests();

    const worker2Promise = executeMuseAction({
      input,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });

    // Wait until Worker 2 has read `uncertainKey === null` and paused right before reading dict!
    await worker2AtPause;

    // Now Worker 1's lease aborts and completes its in-flight call -> atomically locks `uncertainKey` & removes dict entry!
    ac1.abort(new Error("lease_lost"));
    releaseSideEffect1();
    const res1 = await worker1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.status).toBe("aborted_in_flight");
    expect(res1.httpStatus).toBe(503);

    // Resume Worker 2: it now reads the post-settlement dict (empty!) and wins CAS,
    // then MUST observe `uncertainKey` in its post-CAS recheck, release its token, and NOT run the side effect!
    releaseWorker2();
    const res2 = await worker2Promise;
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("aborted_in_flight");
    expect(res2.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to canonical abortedInFlightResult when stored uncertain JSON is malformed", async () => {
    const repo = state.repo!;
    const accountId = "acct_malformed";
    const toolCallId = "tc_bad_json";
    await repo.setAccountSetting(
      accountId,
      `muse:uncertain_tool_call:${toolCallId}`,
      JSON.stringify({ status: "wrong", message: "missing ok and httpStatus" }),
    );
    const res = await executeMuseAction({
      input: {
        action: "acquire_movie",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
      },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("aborted_in_flight");
    expect(res.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).not.toHaveBeenCalled();
  });
});
