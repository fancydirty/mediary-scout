import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityCompletedItem } from "../lib/activity-view";

let demoState = {
  isDemo: false,
  acquisitions: [] as Array<{
    tmdbId: number;
    title: string;
    year: number;
    type: "movie" | "tv" | "anime";
    posterPath: string | null;
    acquiredAt: number;
  }>,
  inProgress: [] as Array<{
    id: string;
    tmdbId: number;
    title: string;
    posterPath: string | null;
    startedAt: number;
  }>,
};

vi.mock("../lib/demo-mode", () => ({
  isDemoModeClient: () => demoState.isDemo,
}));

vi.mock("../lib/use-demo-session", () => ({
  useDemoAcquisitions: () => demoState.acquisitions,
  useDemoInProgress: () => demoState.inProgress,
}));

let completedOverride: ActivityCompletedItem[] | undefined;
vi.mock("../lib/demo-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/demo-session")>();
  return {
    ...actual,
    demoCompletedItems: (entries: Parameters<typeof actual.demoCompletedItems>[0]) => completedOverride ?? actual.demoCompletedItems(entries),
  };
});

// Render the popover body on the server without its client-only portal.
vi.mock("./ui/popover", async original => {
  const body = ({ children }: { children: ReactNode }) => children;
  return { ...await original<typeof import("./ui/popover")>(), Popover: body, PopoverTrigger: body, PopoverContent: body };
});

import { ActivityFeed, cancelCopy, retryRefusalCopy } from "./activity-feed";
import { ActivityIsland } from "./activity-island";
import { ActivityContext } from "./use-activity";
import { createActivityObserver } from "../lib/activity-observation";
import { CinemaOverlayProvider } from "./cinema-overlay-context";

afterEach(() => {
  demoState = { isDemo: false, acquisitions: [], inProgress: [] };
  completedOverride = undefined;
});

const landed: ActivityCompletedItem = {
  workflowRunId: "r_landed", title: "追更剧", seasonLabel: "第 1 季", posterPath: null,
  status: "airing", addedRanges: ["E28–E29"], missingRanges: [], driveLabels: ["光鸭"],
  sizeText: "每集 约 4.2 GB", createdAt: "2026-12-08T08:00:00Z",
};
const noCoverage: ActivityCompletedItem = {
  ...landed, workflowRunId: "r_missing", title: "待补剧", status: "no_coverage", trigger: "user",
  addedRanges: [], missingRanges: ["E05"], driveLabels: [], sizeText: null,
};

function renderCompleted(surface: typeof ActivityFeed | typeof ActivityIsland, items: ActivityCompletedItem[]) {
  demoState.isDemo = true;
  completedOverride = items;
  return renderToStaticMarkup(createElement(CinemaOverlayProvider, { children: createElement(surface, {}) }));
}

it("shows the peer's retry status before generic refusal copy", () => {
  const message = "设备「客厅」正在处理中，无需重复提交。";
  expect(retryRefusalCopy("电影", { reason: "not_failed", message })).toBe(message);
  expect(retryRefusalCopy("电影", { reason: "not_failed", message: "  " })).toContain("无法重试");
  expect(retryRefusalCopy("电影", { reason: "kind_not_retriable" })).toContain("是巡检任务");
});

describe("cancelCopy — what cancelling a queued run says it does", () => {
  it("an acquisition goes with its title: 取消并移出", () => {
    expect(cancelCopy("type2_init")).toEqual({ action: "取消获取", confirm: "取消并移出", note: null });
    expect(cancelCopy("movie_init", true)).toEqual({ action: "取消补齐", confirm: "取消这次补齐", note: "保留片库和观看进度" });
    expect(cancelCopy("movie_init")).toEqual({ action: "取消获取", confirm: "取消并移出", note: null });
  });

  it("a replace run only drops this attempt: the library stays and the swap waits for the next patrol", () => {
    // A patrol-queued replace run may carry only 待换 episodes and no message at all,
    // so the note speaks of the swap, not of a message.
    expect(cancelCopy("replace_request")).toEqual({
      action: "取消这次换源",
      confirm: "取消这次换源",
      note: "等下次巡检再换",
    });
  });
});

describe("ActivityFeed surface & /feed route links", () => {
  it("links history to /feed (preserving ?w=) and never /notifications", () => {
    demoState = { isDemo: false, acquisitions: [], inProgress: [] };
    const defaultHtml = renderToStaticMarkup(createElement(ActivityFeed, {}));
    expect(defaultHtml).toContain('href="/feed"');
    expect(defaultHtml).not.toContain("/notifications");

    const scopedHtml = renderToStaticMarkup(createElement(ActivityFeed, { storageId: "sto_1" }));
    expect(scopedHtml).toContain('href="/feed?w=sto_1"');
    expect(scopedHtml).not.toContain("/notifications");
  });

  it("renders active & completed rows on a single clean surface with divide-y instead of nested bordered cards", () => {
    demoState = {
      isDemo: true,
      acquisitions: [
        {
          tmdbId: 101,
          title: "花样年华",
          year: 2000,
          type: "movie",
          posterPath: null,
          acquiredAt: 1_700_000_000_000,
        },
      ],
      inProgress: [
        {
          id: "demo-1",
          tmdbId: 202,
          title: "重庆森林",
          posterPath: null,
          startedAt: Date.now() - 2_000,
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(ActivityFeed, {}));
    expect(html).toContain("重庆森林");
    expect(html).toContain("花样年华");
    expect(html).toContain("divide-y divide-[var(--m2-rule-subtle)]");
    expect(html).not.toContain("m2-card-subtle");
    expect(html).not.toContain("rounded-2xl border");
  });

  it("renders the landing, actual status, range pills, and drive and size in completed rows", () => {
    const html = renderCompleted(ActivityFeed, [landed, noCoverage]);
    expect(html).toContain("已入库");
    expect(html).toContain("本次新增");
    expect(html).toContain("E28–E29");
    expect(html).toContain("bg-[var(--m2-ok-soft)]");
    expect(html).toContain("光鸭 · 每集 约 4.2 GB");
    expect(html).toContain("暂无资源");
    expect(html).toContain("仍缺集");
    expect(html).toContain("E05");
    expect(html).toContain("bg-[var(--m2-warn-soft)]");
  });

  it("offers a range expansion control above four ranges", () => {
    const html = renderCompleted(ActivityFeed, [{ ...landed, addedRanges: ["E01", "E03", "E06", "E08", "E10", "E12"] }]);
    expect(html).toContain("E08");
    expect(html).not.toContain("E10");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("+2 段");
  });

  it("keeps viewer jobs read-only and never claims that a processed order is playable", () => {
    const observe = createActivityObserver();
    observe({ active: [], recentCompleted: [] });
    const snapshot = observe({
      active: [{ runId: "remote:queued", remote: true, tmdbId: 1, title: "异星", type: "movie", year: 2025, kind: "movie_init",
        posterPath: null, seasonNumber: null, seasonNumbers: [], status: "queued", queuePosition: null,
        missingCount: 0, progress: null, queueLabel: "等待主设备上线" }],
      recentCompleted: [{ ...landed, remote: true, status: "failed" },
        { ...noCoverage, remote: true, status: "processed" }],
    });
    const html = renderToStaticMarkup(createElement(CinemaOverlayProvider, {
      children: createElement(ActivityContext.Provider, { value: { snapshot } },
        createElement(ActivityFeed, {}), createElement(ActivityIsland, { snapshot })),
    }));
    expect(html.match(/等待主设备上线/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).toContain("已处理");
    expect(html).not.toMatch(/重试获取|移出|取消获取|就绪/);
  });

  it("shows completed metadata and warnings under the bell with paths to the feed and the full queue", () => {
    const html = renderCompleted(ActivityIsland, [landed, noCoverage]);
    expect(html).toContain("最近完成");
    expect(html).toContain("新增 E28–E29 · 光鸭 · 每集 约 4.2 GB");
    expect(html).toContain("缺 E05");
    expect(html).toContain("m2-badge-warn\">暂无资源");
    expect(html.match(/就绪/g)).toHaveLength(1);
    expect(html).toContain('href="/activity"');
    expect(html).toContain('href="/feed"');
    expect(html).toContain("通知与获取队列");
    expect(html).not.toContain("有任务时自动出现，空闲自动隐藏");
  });

  it("keeps scheduled misses in quiet history on both surfaces, even from a remote host", () => {
    for (const component of [ActivityIsland, ActivityFeed]) {
      const html = renderCompleted(component, [{ ...noCoverage, trigger: "scheduled", remote: true }]);
      expect(html).toContain("E05");
      expect(html).not.toMatch(/需要处理|条未读|m2-badge-warn|--m2-warn/);
    }
  });

  it("keeps all recentCompleted rows and retry button on an older unresolved failure shadowed by no_coverage", () => {
    const failedOlder: ActivityCompletedItem = {
      ...noCoverage, workflowRunId: "r_failed_old", status: "failed", trigger: "user",
      missingRanges: [], createdAt: "2026-12-08T07:00:00Z",
    };
    const newerMiss: ActivityCompletedItem = {
      ...noCoverage, workflowRunId: "r_miss_new", status: "no_coverage", trigger: "user",
      missingRanges: ["E05"], createdAt: "2026-12-08T09:00:00Z",
    };
    const html = renderCompleted(ActivityFeed, [failedOlder, newerMiss]);
    expect(html).toContain("重试获取 待补剧");
    expect(html).toContain("暂无资源");
    expect(html).toContain("获取失败");
  });

  it("bounds long range lists in the capsule so one completion cannot crowd out the queue", () => {
    const html = renderCompleted(ActivityIsland, [{
      ...noCoverage, missingRanges: ["E05", "E09", "E15–E16", "E33", "E50"],
    }]);
    expect(html).toContain("缺 E05、E09、E15–E16 +2 段");
    expect(html).not.toContain("E50");
  });
});
