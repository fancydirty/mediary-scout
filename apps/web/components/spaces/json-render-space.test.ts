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
const queueSpaceFillMock = vi.fn();
const saveQualityPreferenceMock = vi.fn();
const toggleAutoChaseMock = vi.fn();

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
  queueSpaceFillAction: (...args: unknown[]) => queueSpaceFillMock(...args),
  requestRemainingAction: (...args: unknown[]) => requestRemainingMock(...args),
  runPatrolNowAction: vi.fn(async () => ({ success: true, message: "已启动巡检" })),
  saveQualityPreferenceAction: (...args: unknown[]) => saveQualityPreferenceMock(...args),
  testStorageConnectionAction: vi.fn(async () => ({ ok: true, message: "连接正常" })),
  toggleAutoChaseAction: (...args: unknown[]) => toggleAutoChaseMock(...args),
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
    queueSpaceFillMock.mockReset();
    saveQualityPreferenceMock.mockReset();
    toggleAutoChaseMock.mockReset();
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

    // 4. Empty match renders ONLY the single CalloutCard empty state (no duplicate ScreeningSpotlight/PosterShelf empty boxes!)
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
    expect(emptyHtml).toContain("当前筛选条件下片库暂时空空如也");
    expect(emptyHtml).toContain("清除筛选");
    expect(emptyHtml).toContain("让影伴挑几部新片");
    expect(emptyHtml).not.toContain("当前条件下暂无现片，点下方按钮让影伴从全网补几部。");
    expect(emptyHtml).not.toContain("让影伴挑几部</button>");

    // 5. Shelf layout empty state also suppresses redundant PosterShelf empty box & uses flex-wrap FilterDial + 3-col MetricStrip
    const emptyShelfRecipe = {
      layout: "shelf" as const,
      headline: "空海报墙测试",
      note: "",
      filters: { keywords: ["根本不存在的片名XYZ"] },
    };
    const emptyShelfHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "empty-shelf",
        doc: { version: 2, query: emptyShelfRecipe, spec: buildTonightSpaceSpec(emptyShelfRecipe) },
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
    expect(emptyShelfHtml).toContain("当前筛选条件下片库暂时空空如也");
    expect(emptyShelfHtml).not.toContain("让影伴推荐");
    expect(emptyShelfHtml).not.toContain("片单海报墙");
    expect(emptyShelfHtml).not.toContain("overflow-x-auto");

    // 6. Custom spec WITHOUT CalloutCard that contains BOTH ScreeningSpotlight + PosterShelf renders only 1 empty card with reset CTA
    const dualEmptyDoc: SpaceDocumentV2 = {
      version: 2,
      query: emptyRecipe,
      spec: {
        root: "root",
        elements: {
          root: {
            type: "SpaceStack",
            props: { direction: "vertical", gap: "lg" },
            children: ["spotlight", "shelf"],
          },
          spotlight: {
            type: "ScreeningSpotlight",
            props: { dataset: "matched", showQueue: true, emptyHint: "唯一主空态说明" },
            children: [],
          },
          shelf: {
            type: "PosterShelf",
            props: { title: "重复海报墙", dataset: "matched", columns: 4, limit: 12, emptyHint: "不该出现的重复空态" },
            children: [],
          },
        },
      },
    };
    const dualEmptyHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "dual-empty",
        doc: dualEmptyDoc,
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
    expect(dualEmptyHtml).toContain("唯一主空态说明");
    expect(dualEmptyHtml).toContain("清除筛选");
    expect(dualEmptyHtml).not.toContain("不该出现的重复空态");
    expect(dualEmptyHtml).not.toContain("重复海报墙");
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

      // `fillMissing` falls back to `replace_source` via Server Action when `requestRemainingAction` says `already_tracked`
      requestRemainingMock.mockResolvedValueOnce({ status: "already_tracked", message: "所有季都已在追踪。" });
      queueSpaceFillMock.mockResolvedValueOnce({ ok: true, status: "queued", message: "已发起缺集补齐任务" });

      await handlers.fillMissing({ tmdbId: 209867, mediaType: "anime", title: "葬送的芙莉莲" });
      expect(queueSpaceFillMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "replace_source",
          tmdbId: 209867,
          mediaType: "anime",
          storageId: "drive_2",
        }),
      );
      expect(showToastMock).toHaveBeenCalledWith("已发起缺集补齐任务");

      // `resetFilters({ mode: "preset" })` restores multi-select preset (`mediaType: "preset"`)!
      await handlers.resetFilters({ mode: "preset" });
      expect((store.get("/filters") as { mediaType?: string }).mediaType).toBe("preset");

      // `openMedia` forwards `autoPlay: true` cleanly
      await handlers.openMedia({ tmdbId: 157336, mediaType: "movie", autoPlay: true });
      expect(openMediaSheetMock).toHaveBeenCalledWith({
        tmdbId: 157336,
        mediaType: "movie",
        autoPlay: true,
      });

      // `setQualityPreference` persists via Server Action & rolls back on error
      saveQualityPreferenceMock.mockResolvedValueOnce({ success: true });
      await handlers.setQualityPreference({ quality: "high" });
      expect(saveQualityPreferenceMock).toHaveBeenCalledWith("high");
      expect((store.get("/scheduleSettings") as { qualityPreference?: string }).qualityPreference).toBe("high");

      saveQualityPreferenceMock.mockResolvedValueOnce({ success: false, message: "写库失败" });
      await handlers.setQualityPreference({ quality: "medium" });
      expect((store.get("/scheduleSettings") as { qualityPreference?: string }).qualityPreference).toBe("high");

      // `toggleAutoChase` calls non-destructive `toggleAutoChaseAction` (NEVER deletes tracked_seasons!) and rolls back on failure
      toggleAutoChaseMock.mockResolvedValueOnce({ ok: true, paused: true });
      await handlers.toggleAutoChase({ tmdbId: 209867, mediaType: "anime", title: "葬送的芙莉莲", enabled: false });
      expect(toggleAutoChaseMock).toHaveBeenCalledWith({
        tmdbId: 209867,
        enabled: false,
      });
      expect(store.get("/pausedChaseKeys")).toEqual(["tv:209867"]);

      toggleAutoChaseMock.mockResolvedValueOnce({ ok: true, paused: false });
      await handlers.toggleAutoChase({ tmdbId: 209867, mediaType: "anime", title: "葬送的芙莉莲", enabled: true });
      expect(toggleAutoChaseMock).toHaveBeenCalledWith({
        tmdbId: 209867,
        enabled: true,
      });
      expect(store.get("/pausedChaseKeys")).toEqual([]);

      // Rollback on failure
      toggleAutoChaseMock.mockResolvedValueOnce({ ok: false, paused: true, message: "写库失败" });
      await handlers.toggleAutoChase({ tmdbId: 209867, mediaType: "anime", title: "葬送的芙莉莲", enabled: false });
      expect(store.get("/pausedChaseKeys")).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders calm single-row FilterDial trigger + active mood/runtime removable chips on 今晚片单 and real 高清守候 + 自动追更开关 on 追更日历", () => {
    const tonightRecipe = {
      layout: "screening" as const,
      headline: "今晚片单",
      note: "",
      filters: { mood: "scifi" as const, maxRuntimeMinutes: 130 },
    };
    const tonightHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "tonight",
        doc: { version: 2, query: tonightRecipe, spec: buildTonightSpaceSpec(tonightRecipe) },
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
    // Calm single-row toolbar: collapsed Popover trigger (`筛选`) + active count badge + active removable chips (no 3-row pill clutter)
    expect(tonightHtml).toContain('data-testid="space-filter-trigger"');
    expect(tonightHtml).toContain("筛选");
    expect(tonightHtml).toContain("硬核科幻");
    expect(tonightHtml).toContain("2 小时内");
    expect(tonightHtml).not.toContain("符合当前条件");
    expect(tonightHtml).not.toContain("优先片库现片");

    const scheduleHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "schedule",
        doc: {
          version: 2,
          query: { layout: "screening", headline: "追更日历", note: "", filters: {} },
          spec: buildScheduleSpaceSpec(),
        },
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [sampleEntries[1]!],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        scheduleSettings: { qualityPreference: "high", dailySweepTimes: ["06:00", "21:00"] },
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(scheduleHtml).toContain("高清守候");
    expect(scheduleHtml).toContain("4K 优先");
    expect(scheduleHtml).toContain("4K 高清守候");
    expect(scheduleHtml).toContain("每日 06:00 / 21:00 自动追更");
    expect(scheduleHtml).toContain('role="switch"');
    expect(scheduleHtml).toContain("自动追更");
  });

  it("ranks playable entries ahead of unacquired ones, shows honest unacquired Spotlight CTA, and links HD Watch override to /muse", () => {
    const unacquiredMovie: CinemaPosterEntry = {
      tmdbId: 990001,
      title: "待获取新片",
      year: 2026,
      type: "movie",
      posterPath: null,
      backdropPath: null,
      overview: "",
      state: "partial",
      airing: false,
      seasonCount: 1,
      obtainedEpisodes: 0,
      totalAiredEpisodes: 1,
      totalEpisodes: 1,
      releaseDate: "2026-06-01",
    };
    const playableOlderMovie: CinemaPosterEntry = {
      ...sampleEntries[0]!,
      year: 2014,
      obtainedEpisodes: 1,
    };

    // Even though unacquiredMovie is newer (2026 > 2014), playableOlderMovie MUST take Spotlight lead!
    const tonightRecipe = {
      layout: "screening" as const,
      headline: "今晚片单",
      note: "",
      filters: {},
    };
    const mixedHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "tonight",
        doc: { version: 2, query: tonightRecipe, spec: buildTonightSpaceSpec(tonightRecipe) },
        isDemo: false,
        libraryEntries: [unacquiredMovie, playableOlderMovie],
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
    expect(mixedHtml).toContain("片库现片 · 随时可播");
    expect(mixedHtml).toContain("待获取");

    // When ONLY unacquired entries match, Spotlight must NEVER lie "片库现片 · 随时可播" or "立即播放"!
    const unacquiredOnlyHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "tonight",
        doc: { version: 2, query: tonightRecipe, spec: buildTonightSpaceSpec(tonightRecipe) },
        isDemo: false,
        libraryEntries: [unacquiredMovie],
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
    expect(unacquiredOnlyHtml).toContain("片源待获取");
    expect(unacquiredOnlyHtml).toContain("查看片源 / 补齐");
    expect(unacquiredOnlyHtml).not.toContain("片库现片 · 随时可播");
    expect(unacquiredOnlyHtml).not.toContain("立即播放");

    // HD Watch override notice links to /muse ("去和影伴调整 →") and NEVER to /settings?tab=preferences
    const overrideHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "schedule",
        doc: {
          version: 2,
          query: { layout: "screening", headline: "追更日历", note: "", filters: {} },
          spec: buildScheduleSpaceSpec(),
        },
        isDemo: false,
        libraryEntries: sampleEntries,
        playedKeys: [],
        inProgressKeys: [],
        airingShows: [sampleEntries[1]!],
        partialTitles: [],
        reservedMovies: [],
        scheduleDays: [],
        scheduleSettings: {
          qualityPreference: "high",
          dailySweepTimes: ["06:00"],
          hasCustomSelectionPreference: true,
          customSelectionPreview: "电影优先 4K HDR",
        },
        drives: [],
        actionableNotices: [],
        recentNotices: [],
      }),
    );
    expect(overrideHtml).toContain("当前由影伴选源规则接管（电影优先 4K HDR）");
    expect(overrideHtml).toContain("去和影伴调整 →");
    expect(overrideHtml).not.toContain("/settings?tab=preferences");

    // ScreeningSpotlight renders an expand toggle when remainingEntries.length > 6 (e.g. 9 entries => 1 lead + 8 remaining)
    const manyEntries: CinemaPosterEntry[] = Array.from({ length: 9 }, (_, i) => ({
      ...sampleEntries[0]!,
      tmdbId: 800000 + i,
      title: `备选片 ${i + 1}`,
    }));
    const manyHtml = renderToStaticMarkup(
      React.createElement(JsonRenderSpace, {
        slug: "tonight",
        doc: { version: 2, query: tonightRecipe, spec: buildTonightSpaceSpec(tonightRecipe) },
        isDemo: false,
        libraryEntries: manyEntries,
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
    expect(manyHtml).toContain("展开全部 (9 部)");
  });
});
