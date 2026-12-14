import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createActivityObserver, libraryActivityRuns } from "./activity-observation";
import type { ActivityActiveRun, ActivityCompletedItem } from "./activity-view";

function active(runId: string, tmdbId = 17, type: ActivityActiveRun["type"] = "movie"): ActivityActiveRun {
  return {
    runId, tmdbId, type, title: "同名电影", year: null, posterPath: null, kind: "movie_init", seasonNumber: null,
    seasonNumbers: [], missingCount: 0, status: "running", queuePosition: null, progress: null,
  };
}

function receipt(workflowRunId: string, tmdbId = 17, status: ActivityCompletedItem["status"] = "acquired") {
  return {
    workflowRunId, tmdbId, mediaType: "movie" as const, title: "同名电影", status, posterPath: null,
    seasonLabel: null, addedRanges: [], missingRanges: [], driveLabels: ["夸克"], sizeText: null, createdAt: "2026-12-10",
  };
}
const idle = { active: [], recentCompleted: [] };

describe("activity transitions", () => {
  it("refreshes once on departure even when a child, another drive or no notification owns the result", () => {
    fc.assert(fc.property(fc.uuid(), fc.integer({ min: 1, max: 999999 }), fc.constantFrom("_s2", "_drv_b922dd82", "", null),
      (id, tmdbId, suffix) => {
        const observe = createActivityObserver();
        const running = { active: [active(id, tmdbId)], recentCompleted: [] };
        const done = { active: [], recentCompleted: suffix == null ? [] : [receipt(id + suffix, tmdbId)] };
        expect(observe(running).completed).toBe(false);
        const update = observe(done);
        expect(update.completed).toBe(true);
        expect(update.changedKeys).toEqual([`movie:${tmdbId}`]);
        if (suffix != null) expect(update.sessionIds.has(id + suffix)).toBe(true);
        expect(observe(done).completed).toBe(false);
      }));
  });

  it("detects jobs that ran entirely between polls without replaying history or using wall clocks", () => {
    fc.assert(fc.property(fc.uuid(), fc.constantFrom("failed", "no_coverage", "acquired"), (id, status) => {
      const observe = createActivityObserver();
      const old = receipt("history");
      const incoming = receipt(id, 9, status);
      expect(observe({ ...idle, recentCompleted: [old] }).completed).toBe(false);
      const change = observe({ ...idle, recentCompleted: [old, incoming] });
      expect(change.completed).toBe(true);
      expect(change.changedKeys).toEqual(["movie:9"]);
      expect([...change.sessionIds]).toEqual([id]);
      expect(observe({ ...idle, recentCompleted: [incoming, old] }).completed).toBe(false);
      expect(observe(idle).completed).toBe(false);
      expect(observe({ ...idle, recentCompleted: [old] }).completed).toBe(false);
    }));
  });

  it("reconciles a local acknowledgement even if it outruns the first poll", () => {
    const observe = createActivityObserver();
    const first = { active: [active("elsewhere", 17, "anime")], recentCompleted: [receipt("quick"), receipt("history", 42)] };
    const update = observe(first, new Set(["movie:17"]));
    expect(update.completed).toBe(true);
    expect(update.changedKeys).toEqual(["movie:17"]);
    expect([...update.sessionIds]).toEqual(["quick"]);
    expect(observe(first).completed).toBe(false);
  });

  it("does not announce completion during active work, even when child evidence comes in early", () => {
    const observe = createActivityObserver();
    const run = active("parent");
    const recentCompleted = [receipt("parent_s1")];
    observe({ active: [run], recentCompleted: [] });
    expect(observe({ active: [run], recentCompleted }).completed).toBe(false);
    expect(observe({ active: [], recentCompleted }).completed).toBe(true);
    expect(observe({ active: [], recentCompleted }).completed).toBe(false);
  });

  it("a retry can reuse a run id, and queue length staying constant can hide a completed title", () => {
    const observe = createActivityObserver();
    const running = { active: [active("first")], recentCompleted: [] };
    const failed = receipt("first", 17, "failed");
    observe(running);
    expect(observe({ active: [active("other", 18)], recentCompleted: [failed] }).completed).toBe(true);
    observe({ active: running.active, recentCompleted: [failed] });
    expect(observe({ active: [], recentCompleted: [receipt("first")] }).completed).toBe(true);
  });
});

it("never marks earlier attempts as new for a title already active on the first response", () => {
  const observe = createActivityObserver();
  const first = observe({ active: [active("new")], recentCompleted: [receipt("old")] }, new Set(["movie:17"]));
  expect(first.completed).toBe(false);
  expect([...first.sessionIds]).toEqual([]);
});

it("scoped library rows follow the running attempt and never expose replacements or sibling drives", () => {
  const queued = { ...active("queued"), status: "queued" as const, connectedStorageId: "a" };
  const running = { ...active("running"), connectedStorageId: "a" };
  const replace = { ...active("replace", 19), kind: "replace_request" as const, connectedStorageId: "a" };
  const other = { ...active("other", 23), connectedStorageId: "b" };
  const items = [queued, running, replace, other];
  expect(libraryActivityRuns(items, "a")).toEqual([running]);
  expect(libraryActivityRuns(items.reverse())).toEqual([other, running]);
});
