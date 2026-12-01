import { describe, expect, it } from "vitest";
import type { WorkflowRunProgress } from "../src/index.js";
import { interpretTool, interpretToolEnd } from "../src/acquisition-v2/activity.js";
import { makeProgressSink } from "../src/acquisition-v2/progress-sink.js";

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function createDeferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("C1-2 live banner — silent meta, parallel in-flight stack, ordered latest-wins writes", () => {
  it("① readSkill events are silent and trigger zero repository writes", async () => {
    const writes: WorkflowRunProgress[] = [];
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          writes.push(progress);
        },
      },
      workflowRunId: "run_silent",
    });

    sink({
      toolName: "readSkill",
      args: { section: "protocol" },
      stage: "start",
      ...interpretTool("readSkill", { section: "protocol" }),
    });
    await flushMicrotasks();

    expect(writes).toHaveLength(0);
  });

  it("② parallel start(moveToSeason) + start(readSkill) keeps the organize banner intact", async () => {
    const writes: WorkflowRunProgress[] = [];
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          writes.push(progress);
        },
      },
      workflowRunId: "run_parallel_skill",
    });

    const moveArgs = { moves: [{ season: 1, fileIds: ["f1", "f2"] }] };
    sink({
      toolName: "moveToSeason",
      args: moveArgs,
      stage: "start",
      ...interpretTool("moveToSeason", moveArgs),
    });
    sink({
      toolName: "readSkill",
      args: { section: "dedup" },
      stage: "start",
      ...interpretTool("readSkill", { section: "dedup" }),
    });
    await flushMicrotasks();

    expect(writes).toHaveLength(1);
    expect(writes.at(-1)?.activity).toBe("正在把 2 个文件整理到第 1 季…");
    expect(writes.at(-1)?.phase).toBe("organize");
  });

  it("③ parallel start(transfer) + start(inspectStaging): end(inspectStaging) re-asserts transfer banner instead of leaving verify/end text", async () => {
    const writes: WorkflowRunProgress[] = [];
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          writes.push(progress);
        },
      },
      workflowRunId: "run_parallel_transfer",
    });

    sink({
      toolName: "transferCandidate",
      args: {},
      stage: "start",
      ...interpretTool("transferCandidate", {}),
    });
    await flushMicrotasks();
    sink({
      toolName: "inspectStaging",
      args: {},
      stage: "start",
      ...interpretTool("inspectStaging", {}),
    });
    await flushMicrotasks();
    sink({
      toolName: "inspectStaging",
      args: {},
      stage: "end",
      ok: true,
      activity: "",
      phase: "verify",
      silent: true,
    });
    await flushMicrotasks();

    expect(writes.at(-1)?.activity).toBe("正在转存资源到网盘…（大资源包可能需要几分钟）");
    expect(writes.at(-1)?.phase).toBe("transfer");

    // Once transfer itself finishes, its end deliberation message lands cleanly.
    const endTransfer = interpretToolEnd("transferCandidate", {}, { ok: true })!;
    sink({
      toolName: "transferCandidate",
      args: {},
      stage: "end",
      ok: true,
      ...endTransfer,
    });
    await flushMicrotasks();
    expect(writes.at(-1)?.activity).toBe("已转存，正在判断下一步…");
  });

  it("④ slow DB writes under 5 rapid events: strictly serialized, monotonic percent, last write equals last event", async () => {
    const gates: Array<ReturnType<typeof createDeferred>> = [];
    const persisted: WorkflowRunProgress[] = [];
    let concurrentInFlight = 0;
    let maxConcurrent = 0;

    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          concurrentInFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrentInFlight);
          const gate = createDeferred();
          gates.push(gate);
          await gate.promise;
          persisted.push(progress);
          concurrentInFlight -= 1;
        },
      },
      workflowRunId: "run_slow_db",
      now: () => "2026-12-02T00:00:00.000Z",
    });

    const events = [
      { toolName: "__start", args: {}, ...interpretTool("__start") },
      { toolName: "viewResourceSnapshot", args: {}, ...interpretTool("viewResourceSnapshot", {}) },
      { toolName: "transferCandidate", args: {}, ...interpretTool("transferCandidate", {}) },
      { toolName: "inspectStaging", args: {}, ...interpretTool("inspectStaging", {}) },
      {
        toolName: "moveToSeason",
        args: { moves: [{ season: 1, fileIds: ["f1", "f2", "f3"] }] },
        ...interpretTool("moveToSeason", { moves: [{ season: 1, fileIds: ["f1", "f2", "f3"] }] }),
      },
    ];

    for (const ev of events) {
      sink({ ...ev, stage: "start" });
    }

    // First write started synchronously; events 2..5 coalesced behind it.
    expect(gates).toHaveLength(1);
    expect(persisted).toHaveLength(0);

    gates[0]!.resolve();
    await flushMicrotasks();

    // Now the coalesced latest write (#5) dispatches sequentially.
    expect(gates).toHaveLength(2);
    gates[1]!.resolve();
    await flushMicrotasks();

    expect(maxConcurrent).toBe(1);
    expect(persisted.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < persisted.length; i += 1) {
      expect(persisted[i]!.percent).toBeGreaterThanOrEqual(persisted[i - 1]!.percent);
    }
    expect(persisted.at(-1)?.activity).toBe("正在把 3 个文件整理到第 1 季…");
    expect(persisted.at(-1)?.phase).toBe("organize");
  });

  it("⑤ end(transfer, ok) writes '已转存，正在判断下一步…' and never rewinds percent", async () => {
    const writes: WorkflowRunProgress[] = [];
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async (_id, progress) => {
          writes.push(progress);
        },
      },
      workflowRunId: "run_end_transfer",
    });

    sink({
      toolName: "transferCandidate",
      args: {},
      stage: "start",
      ...interpretTool("transferCandidate", {}),
    });
    await flushMicrotasks();
    const startPercent = writes.at(-1)!.percent;

    const endTransfer = interpretToolEnd("transferCandidate", {}, { ok: true })!;
    sink({
      toolName: "transferCandidate",
      args: {},
      stage: "end",
      ok: true,
      ...endTransfer,
    });
    await flushMicrotasks();

    expect(writes.at(-1)?.activity).toBe("已转存，正在判断下一步…");
    expect(writes.at(-1)!.percent).toBeGreaterThanOrEqual(startPercent);
  });

  it("⑥ repository write errors (sync throw or rejected promise) do not break subsequent events", async () => {
    const writes: WorkflowRunProgress[] = [];
    let callCount = 0;
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: (_id, progress) => {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("sync_db_error");
          }
          if (callCount === 2) {
            return Promise.reject(new Error("async_db_error"));
          }
          writes.push(progress);
          return Promise.resolve();
        },
      },
      workflowRunId: "run_resilient",
    });

    expect(() =>
      sink({ toolName: "__start", args: {}, stage: "start", ...interpretTool("__start") }),
    ).not.toThrow();
    await flushMicrotasks();

    expect(() =>
      sink({
        toolName: "transferCandidate",
        args: {},
        stage: "start",
        ...interpretTool("transferCandidate", {}),
      }),
    ).not.toThrow();
    await flushMicrotasks();

    sink({
      toolName: "finish",
      args: {},
      stage: "start",
      ...interpretTool("finish", {}),
    });
    await flushMicrotasks();

    expect(writes).toHaveLength(1);
    expect(writes[0]?.activity).toBe("正在收尾…");
  });
});
