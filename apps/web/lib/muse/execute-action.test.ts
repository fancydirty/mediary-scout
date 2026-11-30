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

import {
  buildMuseActionToolCallKey,
  clearMuseActionIdempotencyCacheForTests,
  executeMuseAction,
} from "./execute-action";

const SAMPLE_INPUT = {
  action: "acquire_movie" as const,
  tmdbId: 693134,
  mediaType: "movie" as const,
  title: "沙丘2",
};

describe("executeMuseAction single-key durable CAS lock", () => {
  beforeEach(() => {
    clearMuseActionIdempotencyCacheForTests();
    queueCandidateTrackingMock.mockReset();
    state.repo = new InMemoryWorkflowRepository();
  });

  it("blocks a racing retry across worker settlement of aborted_uncertain via single-key CAS", async () => {
    const baseRepo = state.repo!;
    const accountId = "acct_race";
    const toolCallId = "tc_aborted_race";
    const key = `muse:tool_call:${buildMuseActionToolCallKey(toolCallId, SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`;

    const ac1 = new AbortController();
    let releaseSideEffect1!: () => void;
    const sideEffect1Started = new Promise<void>((resolve) => {
      queueCandidateTrackingMock.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseSideEffect1 = r;
        });
        return { status: "unsupported", message: "aborted" };
      });
    });

    const worker1Promise = executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
      signal: ac1.signal,
    });

    await sideEffect1Started;

    // Simulate a second worker racing while Worker 1 is still active -> 409 already_in_progress
    clearMuseActionIdempotencyCacheForTests();
    const midFlight = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(midFlight.ok).toBe(false);
    expect(midFlight.status).toBe("already_in_progress");
    expect(midFlight.httpStatus).toBe(409);

    // Worker 1 aborts in flight -> permanently locks the single key as `aborted_uncertain`
    ac1.abort(new Error("lease_lost"));
    releaseSideEffect1();
    const res1 = await worker1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.status).toBe("aborted_in_flight");
    expect(res1.httpStatus).toBe(503);

    // Subsequent retry on another worker permanently observes `aborted_uncertain` (never expires!)
    clearMuseActionIdempotencyCacheForTests();
    const res2 = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("aborted_in_flight");
    expect(res2.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);

    const stored = await baseRepo.getAccountSetting(accountId, key);
    expect(stored).toContain('"state":"aborted_uncertain"');
  });

  it("fails closed on empty string and malformed persisted lock records", async () => {
    const repo = state.repo!;
    const accountId = "acct_malformed";

    // Empty string "" is a present malformed lock (not absent null!)
    await repo.setAccountSetting(
      accountId,
      `muse:tool_call:${buildMuseActionToolCallKey("tc_empty", SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`,
      "",
    );
    const resEmpty = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: "tc_empty",
    });
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.status).toBe("aborted_in_flight");
    expect(resEmpty.httpStatus).toBe(503);

    // Malformed JSON missing ok/httpStatus also fails closed
    await repo.setAccountSetting(
      accountId,
      `muse:tool_call:${buildMuseActionToolCallKey("tc_bad_json", SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`,
      JSON.stringify({ state: "aborted_uncertain", result: { status: "wrong" } }),
    );
    const resBad = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: "tc_bad_json",
    });
    expect(resBad.ok).toBe(false);
    expect(resBad.status).toBe("aborted_in_flight");
    expect(resBad.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).not.toHaveBeenCalled();
  });

  it("binds idempotency to (toolCallId, action, tmdbId) so reused toolCallIds never suppress a different title", async () => {
    const accountId = "acct_reused_id";
    const reusedToolCallId = "call_reused_1";

    queueCandidateTrackingMock.mockResolvedValue({ status: "queued" });

    // 1. Movie A executes
    const rA1 = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 693134, mediaType: "movie", title: "沙丘2" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rA1.ok).toBe(true);
    expect(rA1.deduplicated).toBeUndefined();

    // 2. Same (toolCallId, action, tmdbId) -> deduplicated
    const rA2 = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 693134, mediaType: "movie", title: "沙丘2" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rA2.ok).toBe(true);
    expect(rA2.deduplicated).toBe(true);
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);

    // 3. Same toolCallId & action, DIFFERENT movie (tmdbId 157336) -> MUST NOT be suppressed!
    const rB = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 157336, mediaType: "movie", title: "星际穿越" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rB.ok).toBe(true);
    expect(rB.deduplicated).toBeUndefined();
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(2);
  });

  it("allows clean retry after pre-side-effect failure releases lock to `released` state", async () => {
    const accountId = "acct_release";
    const toolCallId = "tc_retry_ok";

    // First attempt fails BEFORE any side effect (invalid storageId)
    const first = await executeMuseAction({
      input: { ...SAMPLE_INPUT, storageId: "nonexistent_drive" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(first.ok).toBe(false);
    expect(first.status).toBe("invalid_storage");

    // Second attempt succeeds cleanly because lock transitioned to `released`
    clearMuseActionIdempotencyCacheForTests();
    queueCandidateTrackingMock.mockResolvedValueOnce({ status: "queued" });
    const second = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(second.ok).toBe(true);
    expect(second.status).toBe("queued");
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);
  });
});
