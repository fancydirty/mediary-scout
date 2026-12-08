import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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

import { ActivityFeed, cancelCopy, retryRefusalCopy } from "./activity-feed";

it("shows the peer's retry status before generic refusal copy", () => {
  const message = "设备「客厅」正在处理中，无需重复提交。";
  expect(retryRefusalCopy("电影", { reason: "not_failed", message })).toBe(message);
  expect(retryRefusalCopy("电影", { reason: "not_failed", message: "  " })).toContain("无法重试");
  expect(retryRefusalCopy("电影", { reason: "kind_not_retriable" })).toContain("是巡检任务");
});

describe("cancelCopy — what cancelling a queued run says it does", () => {
  it("an acquisition goes with its title: 取消并移出", () => {
    expect(cancelCopy("type2_init")).toEqual({ action: "取消获取", confirm: "取消并移出", note: null });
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
});
