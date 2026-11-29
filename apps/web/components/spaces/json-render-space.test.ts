import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStateStore } from "@json-render/core";
import type { CinemaPosterEntry } from "../../lib/cinema-library";
import {
  buildHealthSpaceSpec,
  buildScheduleSpaceSpec,
  buildTonightSpaceSpec,
  type SpaceDocumentV2,
} from "../../lib/spaces/catalog";

const routerPushMock = vi.fn();
const routerRefreshMock = vi.fn();
const openMediaSheetMock = vi.fn();
const showToastMock = vi.fn();
const refreshActivityMock = vi.fn();
const requestRemainingMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: routerPushMock,
    refresh: routerRefreshMock,
  }),
}));

vi.mock("../cinema-overlay-context", () => ({
  useCinemaOverlay: () => ({
    openMediaSheet: openMediaSheetMock,
    showToast: showToastMock,
    refreshActivity: refreshActivityMock,
  }),
}));

vi.mock("../../app/actions", () => ({
  requestRemainingAction: (...args: unknown[]) => requestRemainingMock(...args),
  runPatrolNowAction: vi.fn(async () => ({ success: true, message: "已启动巡检" })),
  testStorageConnectionAction: vi.fn(async () => ({ ok: true, message: "连接正常" })),
}));

import {
  JsonRenderSpace,
  appendWorkspaceQuery,
  createSpaceActionHandlers,
} from "./json-render-space";

const sampleEntries: CinemaPosterEntry[] = [
  {
    tmdbId: 157336,
    title: "星际穿越",
    year: 2014,
    type: "movie",
    posterPath: "/poster1.jpg",
    backdropPath: "/bg1.jpg",
    overview: "硬科幻史诗",
    state: "complete",
    airing: false,
    seasonCount: 1,
    obtainedEpisodes: 1,
    totalAiredEpisodes: 1,
    totalEpisodes: 1,
    releaseDate: "2014-11-07",
  },
  {
    tmdbId: 209867,
    title: "葬送的芙莉莲",
    year: 2023,
    type: "anime",
    posterPath: "/poster2.jpg",
    backdropPath: null,
    overview: "奇幻治愈动画",
    state: "partial",
    airing: true,
    seasonCount: 2,
    obtainedEpisodes: 28,
    totalAiredEpisodes: 30,
    totalEpisodes: 30,
    releaseDate: "2023-09-29",
  },
  {
    tmdbId: 1396,
    title: "绝命毒师",
    year: 2008,
    type: "tv",
    posterPath: "/poster3.jpg",
    backdropPath: null,
    overview: "经典犯罪美剧",
    state: "complete",
    airing: false,
    seasonCount: 5,
    obtainedEpisodes: 62,
    totalAiredEpisodes: 62,
    totalEpisodes: 62,
    releaseDate: "2008-01-20",
  },
];

describe("M3 <JsonRenderSpace> (slots.actions SSR, real PosterShelf styles, multi-select mediaTypes, ref-backed actions, rollback)", () => {
  beforeEach(() => {
    routerPushMock.mockReset();
    routerRefreshMock.mockReset();
    openMediaSheetMock.mockReset();
    showToastMock.mockReset();
    refreshActivityMock.mockReset();
    requestRemainingMock.mockReset();
  });

  it("renders named slots.actions buttons on SpaceHeader & CalloutCard, preserves multi-select mediaTypes, and emits ZERO ghost PosterShelf classes", () => {
    // 1. Schedule preset uses `slots: { actions: ["btnPatrolNow"] }` on SpaceHeader
    const scheduleDoc: SpaceDocumentV2 = {
      version: 2,
      query: { layout: "screening", headline: "追更日历", note: "", filters: {} },
      spec: buildScheduleSpaceSpec(),
    };
    const scheduleHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "schedule",
        doc: scheduleDoc,
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [sampleEntries[1]!],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(scheduleHtml).toContain("立即巡检追更");

    // 2. Health preset uses `slots: { actions: ["btnRunPatrol", "btnDriveSettings"] }`
    const healthDoc: SpaceDocumentV2 = {
      version: 2,
      query: { layout: "screening", headline: "片源巡检", note: "", filters: {} },
      spec: buildHealthSpaceSpec(),
    };
    const healthHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "health",
        doc: healthDoc,
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(healthHtml).toContain("立即巡检");
    expect(healthHtml).toContain("管理网盘");

    // 3. Multi-select `mediaTypes: ["movie", "anime"]` on PosterShelf preserves movie + anime, excludes TV,
    //    and uses real Tailwind aspect-[2/3] frames (ZERO ghost m2-poster-frame/m2-poster-img classes!)
    const shelfRecipe = {
      layout: "shelf" as const,
      headline: "电影与动画墙",
      note: "",
      filters: { mediaTypes: ["movie", "anime"] as Array<"movie" | "tv" | "anime"> },
    };
    const shelfDoc: SpaceDocumentV2 = {
      version: 2,
      query: shelfRecipe,
      spec: buildTonightSpaceSpec(shelfRecipe),
    };
    const shelfHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "custom-mix",
        doc: shelfDoc,
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(shelfHtml).toContain("星际穿越");
    expect(shelfHtml).toContain("葬送的芙莉莲");
    expect(shelfHtml).not.toContain("绝命毒师");
    expect(shelfHtml).toContain("aspect-[2/3]");
    expect(shelfHtml).not.toContain("m2-poster-frame");
    expect(shelfHtml).not.toContain("m2-poster-img");

    // 4. Empty match shows CalloutCard `slots.actions` buttons ("清除筛选" & "让影伴挑几部新片")
    const emptyRecipe = {
      layout: "screening" as const,
      headline: "空结果测试",
      note: "",
      filters: { keywords: ["根本不存在的片名XYZ"] },
    };
    const emptyHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "empty",
        doc: { version: 2, query: emptyRecipe, spec: buildTonightSpaceSpec(emptyRecipe) },
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(emptyHtml).toContain("清除筛选");
    expect(emptyHtml).toContain("让影伴挑几部新片");
  });

  it("handles appendWorkspaceQuery edge cases (?show=1 and #hash), ref-backed storageId updates, markWatched rollback, and fillMissing intra-season fallback", async () => {
    expect(appendWorkspaceQuery("/settings?show=1", "drive_99")).toBe("/settings?show=1&w=drive_99");
    expect(appendWorkspaceQuery("/settings?tab=drives#top", "drive_99")).toBe("/settings?tab=drives&w=drive_99#top");
    expect(appendWorkspaceQuery("/settings?w=already", "drive_99")).toBe("/settings?w=already");

    const toggled: Array<{ key: string; played: boolean }> = [];
    const store = createStateStore({
      filters: { mediaType: "all", onlyUnwatched: false, sortBy: "default", clearedKeys: [] },
      playedKeys: [],
    });
    const depsRef = {
      current: {
        openMediaSheet: openMediaSheetMock,
        router: { push: routerPushMock, refresh: routerRefreshMock } as never,
        showToast: showToastMock,
        refreshActivity: refreshActivityMock,
        storageId: "drive_1" as string | undefined,
        isDemo: false,
        onPlayedKeyToggle: (key: string, played: boolean) => toggled.push({ key, played }),
      },
    };
    const liveDataRef = {
      current: {
        libraryEntries: sampleEntries,
        playedSet: new Set<string>(),
        inProgressSet: new Set<string>(),
        baseFilters: { mediaTypes: ["movie", "anime"] as Array<"movie" | "tv" | "anime"> },
        airingShows: [],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      },
    };
    const handlers = createSpaceActionHandlers({
      depsRef,
      liveDataRef,
      storeRef: { current: store },
    });

    // Mutate storageId ref AFTER handler creation (simulating React re-render while ActionProvider keeps initial handlers!)
    depsRef.current.storageId = "drive_2";
    await handlers.navigate({ path: "/settings?show=1#drives" });
    expect(routerPushMock).toHaveBeenCalledWith("/settings?show=1&w=drive_2#drives");

    // `markWatched` rollback when server returns HTTP 500
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("Internal Error", { status: 500 })) as unknown as typeof fetch;
    try {
      await handlers.markWatched({ tmdbId: 157336, mediaType: "movie", played: true });
      expect(liveDataRef.current.playedSet.has("movie:157336")).toBe(false);
      expect(store.get("/playedKeys")).toEqual([]);
      expect(toggled).toEqual([
        { key: "movie:157336", played: true },
        { key: "movie:157336", played: false },
      ]);

      // `fillMissing` falls back to `replace_source` when `requestRemainingAction` says `already_tracked`
      requestRemainingMock.mockResolvedValueOnce({ status: "already_tracked", message: "所有季都已在追踪。" });
      let confirmBody: Record<string, unknown> | null = null;
      globalThis.fetch = vi.fn(async (_url, init) => {
        confirmBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true, message: "已发起缺集补齐任务" }), { status: 200 });
      }) as unknown as typeof fetch;

      await handlers.fillMissing({ tmdbId: 209867, mediaType: "anime", title: "葬送的芙莉莲" });
      expect(confirmBody).toMatchObject({
        action: "replace_source",
        tmdbId: 209867,
        mediaType: "anime",
        storageId: "drive_2",
      });
      expect(showToastMock).toHaveBeenCalledWith("已发起缺集补齐任务");

      // `resetFilters({ mode: "preset" })` restores multi-select preset (`mediaType: "preset"`)!
      await handlers.resetFilters({ mode: "preset" });
      expect((store.get("/filters") as { mediaType?: string }).mediaType).toBe("preset");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
