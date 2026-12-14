import { describe, expect, it } from "vitest";
import type { WorkflowRunProgress } from "../src/index.js";
import { makeProgressSink } from "../src/acquisition-v2/progress-sink.js";
import { interpretTool } from "../src/acquisition-v2/activity.js";

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeRepo() {
  const writes: Array<{ runId: string; progress: WorkflowRunProgress }> = [];
  return {
    writes,
    updateWorkflowRunProgress: async (runId: string, progress: WorkflowRunProgress) => {
      writes.push({ runId, progress });
    },
  };
}

describe("makeProgressSink", () => {
  it("writes phase-weighted progress per tool event", async () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r1", now: () => "t" });
    sink({ toolName: "searchResources", args: { keyword: "x" }, activity: "正在搜索资源:x", phase: "search" });
    sink({ toolName: "transferCandidate", args: {}, activity: "正在转存到网盘…", phase: "transfer" });
    await flushMicrotasks();
    expect(repo.writes.map((w) => w.progress.phase)).toEqual(["search", "transfer"]);
    expect(repo.writes[0]!.progress.percent).toBeLessThan(repo.writes[1]!.progress.percent);
    expect(repo.writes[0]!.runId).toBe("r1");
  });

  it("drives the mark band only after the sandbox verifies the video files", async () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r", neededHint: 4, now: () => "t" });
    const args = { episodes: [{ code: "S01E01", videoFileIds: ["v1"] }, { code: "S01E02", videoFileIds: ["v2"] }] };
    sink({ toolName: "markObtained", args, stage: "start", ...interpretTool("markObtained", args) });
    expect(repo.writes.at(-1)!.progress.obtained).toBe(0);
    sink({ toolName: "markObtained", args, stage: "end", ok: true, activity: "核对完成", phase: "mark" });
    await flushMicrotasks();
    const p = repo.writes.at(-1)!.progress;
    expect(p.obtained).toBe(2);
    expect(p.needed).toBe(4);
    expect(p.percent).toBe(90); // mark band [85,95], 2/4=0.5 → 90
  });

  it("never rewinds percent when a later event maps to a lower phase", async () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r", now: () => "t" });
    sink({ toolName: "transferCandidate", args: {}, activity: "转存", phase: "transfer" });
    sink({ toolName: "inspectTargetDir", args: {}, activity: "核对目录", phase: "search" });
    await flushMicrotasks();
    expect(repo.writes.at(-1)!.progress.percent).toBeGreaterThanOrEqual(repo.writes[0]!.progress.percent);
  });

  it("ignores the MOVIE sentinel in the obtained count", () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r", neededHint: 1, now: () => "t" });
    sink({ toolName: "markObtained", args: { episodes: [{code: "MOVIE", videoFileIds: ["v"]}] }, stage: "end", ok: true, activity: "核对完成", phase: "mark" });
    expect(repo.writes.at(-1)!.progress.obtained).toBe(0);
  });

  it("swallows repository write errors (progress must never fail the run)", () => {
    const sink = makeProgressSink({
      repository: {
        updateWorkflowRunProgress: async () => {
          throw new Error("db down");
        },
      },
      workflowRunId: "r",
      now: () => "t",
    });
    expect(() => sink({ toolName: "finish", args: {}, activity: "收尾", phase: "finalize" })).not.toThrow();
  });

  it("advances WITHIN a phase as the agent keeps working in it (a long phase must not sit flat at the midpoint)", async () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r", now: () => "t" });
    sink({ toolName: "searchResources", args: { keyword: "a" }, activity: "搜 a", phase: "search" });
    await flushMicrotasks();
    sink({ toolName: "searchResources", args: { keyword: "b" }, activity: "搜 b", phase: "search" });
    await flushMicrotasks();
    sink({ toolName: "searchResources", args: { keyword: "c" }, activity: "搜 c", phase: "search" });
    await flushMicrotasks();
    const p = repo.writes.map((w) => w.progress.percent);
    expect(p[1]!).toBeGreaterThan(p[0]!);
    expect(p[2]!).toBeGreaterThan(p[1]!);
    expect(p[2]!).toBeLessThan(25);
  });

  it("real tool order: confirming the target dir early must not jump the bar to ~66% before transfer", async () => {
    const repo = fakeRepo();
    const sink = makeProgressSink({ repository: repo, workflowRunId: "r", now: () => "t" });
    const sequence = [
      "readSkill", "readSkill", "inspectTargetDir", "searchResources",
      "transferCandidate", "transferCandidate", "transferCandidate",
      "inspectStaging", "moveToSeason", "inspectTargetDir",
      "markObtained", "discardStaging", "finish",
    ];
    for (const toolName of sequence) {
      const interpreted = interpretTool(toolName, {});
      sink({ toolName, args: {}, ...interpreted });
      await flushMicrotasks();
    }
    // Silent readSkill calls do not write banner progress; idx 0 is inspectTargetDir, idx 5 is inspectStaging.
    const percents = repo.writes.map((w) => w.progress.percent);
    const idxOfEarlyTargetDir = 0;
    const idxOfStaging = 5;
    expect(percents[idxOfEarlyTargetDir]!).toBeLessThan(25);
    expect(Math.max(...percents.slice(0, idxOfStaging))).toBeLessThan(60);
    expect(percents[2]!).toBeGreaterThan(percents[idxOfEarlyTargetDir]!);
    for (let i = 1; i < percents.length; i += 1) expect(percents[i]!).toBeGreaterThanOrEqual(percents[i - 1]!);
    expect(percents.at(-1)!).toBeGreaterThanOrEqual(95);
  });
});
