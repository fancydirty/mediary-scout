import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CinemaContinueItem, CinemaLibraryData, CinemaPosterEntry } from "../lib/cinema-library";

let mockPathname = "/";
const openMediaSheetSpy = vi.fn();
const openSearchSpy = vi.fn();

vi.mock("next/link", () => ({
  default: ({ children, ...props }: Record<string, unknown>) =>
    createElement("a", props, children as never),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => mockPathname,
}));

vi.mock("./activity-island", () => ({
  ActivityIsland: () => null,
}));
vi.mock("./dual-search-modal", () => ({
  DualSearchModal: () => null,
}));
vi.mock("./media-detail-sheet", () => ({
  MediaDetailSheet: () => null,
}));
vi.mock("./theme-switcher", () => ({
  ThemeSwitcher: () => createElement("span", null, "主题切换"),
}));

vi.mock("./cinema-overlay-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cinema-overlay-context")>();
  return {
    ...actual,
    useCinemaOverlay: () => ({
      mediaTarget: null,
      openMediaSheet: openMediaSheetSpy,
      closeMediaSheet: vi.fn(),
      searchOpen: false,
      searchInitialQuery: "",
      openSearch: openSearchSpy,
      closeSearch: vi.fn(),
      refreshActivity: vi.fn(),
      showToast: vi.fn(),
    }),
  };
});

import {
  buildUrlWithMediaSheet,
  computeCloseSheetHistoryTransition,
  computeOpenSheetHistoryTransition,
  parseOpenMediaFromSearch,
} from "./cinema-overlay-context";
import {
  CinemaPersistentShell,
  CinemaShell,
  deriveCinemaNavTab,
} from "./cinema-shell";
import {
  CinemaLibraryClient,
  ContinueWatchingCard,
} from "./cinema-library-client";
import {
  buildWallQueryUrl,
  filterAndSortLibraryPosters,
  isPosterEntryMissing,
  parseWallQueryState,
} from "../lib/library-wall";

function makePoster(overrides: Partial<CinemaPosterEntry> & { tmdbId: number; title: string }): CinemaPosterEntry {
  return {
    tmdbId: overrides.tmdbId,
    title: overrides.title,
    year: overrides.year ?? 2024,
    type: overrides.type ?? "movie",
    posterPath: overrides.posterPath ?? `/p-${overrides.tmdbId}.jpg`,
    backdropPath: overrides.backdropPath ?? null,
    overview: overrides.overview ?? "",
    seasonCount: overrides.seasonCount ?? 1,
    obtainedEpisodes: overrides.obtainedEpisodes ?? 1,
    totalAiredEpisodes: overrides.totalAiredEpisodes ?? 1,
    totalEpisodes: overrides.totalEpisodes ?? 1,
    releaseDate: overrides.releaseDate ?? "2024-05-01",
    state: overrides.state ?? "complete",
    airing: overrides.airing ?? false,
    addedAt: overrides.addedAt ?? null,
    lastPlayedAt: overrides.lastPlayedAt ?? null,
  };
}

function findElementByTestId(node: ReactNode, testId: string): ReactElement<Record<string, unknown>> | null {
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (props["data-testid"] === testId) {
    return node as ReactElement<Record<string, unknown>>;
  }
  const children = props.children as ReactNode;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElementByTestId(child, testId);
      if (found) return found;
    }
  } else if (children) {
    return findElementByTestId(children, testId);
  }
  return null;
}

describe("CinemaLibraryClient streaming rails, wall filters, and URL helpers", () => {
  beforeEach(() => {
    mockPathname = "/";
    openMediaSheetSpy.mockReset();
    openSearchSpy.mockReset();
  });

  it("renders 继续观看 rail with direct autoPlay:true on card click, autoPlay:false on ⓘ info button, 接着看 badge for Up Next, and zero nested <button> tags", () => {
    const upNextItem: CinemaContinueItem = {
      tmdbId: 95396,
      title: "人生切割术",
      subtitle: "人生切割术 · 第 1 季第 6 集",
      type: "tv",
      backdropPath: "/sev-bd.jpg",
      posterPath: "/sev.jpg",
      progressPercent: 0,
      remainingLabel: "接着看第 6 集",
      isUpNext: true,
      seasonNumber: 1,
      episodeNumber: 6,
    };
    const resumableItem: CinemaContinueItem = {
      tmdbId: 693134,
      title: "沙丘 2",
      subtitle: "沙丘 2",
      type: "movie",
      backdropPath: "/dune-bd.jpg",
      posterPath: "/dune.jpg",
      progressPercent: 46,
      remainingLabel: "还剩 1 小时 18 分",
      isUpNext: false,
    };

    const posters = [
      makePoster({ tmdbId: 95396, title: "人生切割术", type: "tv", obtainedEpisodes: 6, totalAiredEpisodes: 6 }),
      makePoster({ tmdbId: 693134, title: "沙丘 2", type: "movie", addedAt: "2026-12-02T10:00:00Z" }),
      makePoster({ tmdbId: 209867, title: "葬送的芙莉莲", type: "anime", obtainedEpisodes: 12, totalAiredEpisodes: 12 }),
    ];

    const data: CinemaLibraryData = {
      continueWatching: [upNextItem, resumableItem],
      recentlyAdded: [posters[1]!, posters[0]!],
      posterEntries: posters,
      inProgress: [],
      libraryCount: posters.length,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: [],
      rawNotifications: [],
      rawTrackedStates: [],
    };

    const html = renderToStaticMarkup(createElement(CinemaLibraryClient, { data }));

    const tinyLibrary = renderToStaticMarkup(createElement(CinemaLibraryClient, {
      data: { ...data, recentlyAdded: posters, inProgress: [
        { tmdbId: 41, title: "海街日记", type: "movie", year: 2015, posterPath: null, status: "queued" },
        { tmdbId: 42, title: "小森林", type: "movie", year: 2014, posterPath: null, status: "running" },
      ] },
    }));
    expect(tinyLibrary.match(/class="m2-wall-card/g)).toHaveLength(3);
    expect(tinyLibrary).not.toContain("知道片名直接搜");
    expect(tinyLibrary).toContain("海街日记 排队中");
    expect(tinyLibrary).toContain("小森林 获取中");

    // Recent additions are a dedicated view in the same wall. Each poster occurs only once.
    expect(html).toContain('aria-label="继续观看"');
    expect(html).toContain(">最近入库<");
    expect(html.match(/class="m2-wall-card/g)).toHaveLength(3);
    expect(html).toContain("m2-rail-track");
    expect(html).toContain("接着看");
    expect(html).toContain("接着看第 6 集");
    expect(html).toContain("width:46%");
    expect(html).toContain('aria-label="查看《人生切割术》详情与选集"');
    expect(html).toContain('aria-label="查看《沙丘 2》详情与选集"');

    // Split type + status filters + sort selector
    expect(html).toContain(">全部<");
    expect(html).toContain(">电影<");
    expect(html).toContain(">剧集<");
    expect(html).toContain(">动漫<");
    expect(html).not.toContain("剧集与动画");
    expect(html).toContain(">全部状态<");
    expect(html).toContain(">追更中<");
    expect(html).toContain(">有缺集<");
    expect(html).toContain(">已收齐<");
    expect(html).toContain("共 3 部");
    expect(html).toContain("m2-wall-card");

    // HTML5 validity: ZERO nested <button> inside <button>
    expect(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<button\b/.test(html)).toBe(false);

    // Behavioral assertion: clicking card body fires autoPlay:true, clicking ⓘ fires stopPropagation + autoPlay:false
    const cardSpy = vi.fn();
    const cardTree = ContinueWatchingCard({ item: upNextItem, onOpenSheet: cardSpy });
    const playBtn = findElementByTestId(cardTree, "continue-play-tv-95396");
    const infoBtn = findElementByTestId(cardTree, "continue-info-tv-95396");
    expect(playBtn).not.toBeNull();
    expect(infoBtn).not.toBeNull();

    (playBtn!.props.onClick as () => void)();
    expect(cardSpy).toHaveBeenCalledWith({
      tmdbId: 95396,
      mediaType: "tv",
      seasonNumber: 1,
      episodeNumber: 6,
      autoPlay: true,
    });

    cardSpy.mockClear();
    const stopPropagation = vi.fn();
    (infoBtn!.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(cardSpy).toHaveBeenCalledWith({
      tmdbId: 95396,
      mediaType: "tv",
      seasonNumber: 1,
      autoPlay: false,
    });
  });

  it("gives the first screen to playback, keeps one wall, and filters real arrivals independently of movie reservations", () => {
    const series = makePoster({ tmdbId: 1, title: "追更剧", type: "tv", state: "partial", airing: true, totalAiredEpisodes: 5 });
    const reserved = makePoster({ tmdbId: 1, title: "同号预定电影", state: "reserved", obtainedEpisodes: 0 });
    const data = {
      continueWatching: [], recentlyAdded: [series], posterEntries: [series, reserved], inProgress: [],
    };
    const render = (initialWallFilters: Parameters<typeof CinemaLibraryClient>[0]["initialWallFilters"] = {}) =>
      renderToStaticMarkup(createElement(CinemaLibraryClient, { data, initialWallFilters }));
    const all = render();
    expect(all).not.toContain("精选影片");
    expect(all).toContain("追更剧");
    expect(all).toContain("缺 4 集");
    expect(all).toContain("同号预定电影");
    expect(all).toContain("已预定");
    expect(all).not.toContain("播放《同号预定电影》");
    expect(all).toContain("播放《追更剧》");
    expect(render({ state: "recent" })).not.toContain("同号预定电影");
    expect(render({ state: "recent" })).toContain("追更剧");
    expect(render({ state: "recent", type: "movie" })).toContain("重置筛选");
    expect(parseWallQueryState("?state=recent").state).toBe("recent");
  });

  it("filters accurately across 电影 / 剧集 / 动画 + 有缺集 / 追更中 / 已收齐 and sorts by added / watched / year / title", () => {
    const movieComplete = makePoster({
      tmdbId: 1,
      title: "阿凡达",
      type: "movie",
      year: 2009,
      state: "complete",
      obtainedEpisodes: 1,
      addedAt: "2026-11-01T00:00:00Z",
      lastPlayedAt: "2026-12-01T00:00:00Z",
    });
    const movieReserved = makePoster({
      tmdbId: 2,
      title: "未上映大片",
      type: "movie",
      year: 2027,
      state: "reserved",
      obtainedEpisodes: 0,
    });
    const movieMissing = makePoster({
      tmdbId: 3,
      title: "待补源老电影",
      type: "movie",
      year: 2021,
      state: "partial",
      obtainedEpisodes: 0,
      addedAt: "2026-11-10T00:00:00Z",
    });
    const tvMissing = makePoster({
      tmdbId: 4,
      title: "迷雾剧集",
      type: "tv",
      year: 2025,
      state: "partial",
      airing: true,
      obtainedEpisodes: 4,
      totalAiredEpisodes: 6,
      addedAt: "2026-12-02T00:00:00Z",
      lastPlayedAt: "2026-12-03T05:00:00Z",
    });
    const animeAiringCaughtUp = makePoster({
      tmdbId: 5,
      title: "胆大党",
      type: "anime",
      year: 2024,
      state: "partial",
      airing: true,
      obtainedEpisodes: 9,
      totalAiredEpisodes: 9,
      totalEpisodes: 12,
      addedAt: "2026-12-03T00:00:00Z",
      lastPlayedAt: "2026-11-28T00:00:00Z",
    });

    const entries = [movieComplete, movieReserved, movieMissing, tvMissing, animeAiringCaughtUp];

    expect(isPosterEntryMissing(movieComplete)).toBe(false);
    expect(isPosterEntryMissing(movieReserved)).toBe(false);
    expect(isPosterEntryMissing(movieMissing)).toBe(true);
    expect(isPosterEntryMissing(tvMissing)).toBe(true);
    expect(isPosterEntryMissing(animeAiringCaughtUp)).toBe(false);

    // Split TV vs Anime cleanly
    expect(
      filterAndSortLibraryPosters(entries, { type: "tv", state: "all", sort: "added" }).map((e) => e.tmdbId),
    ).toEqual([4]);
    expect(
      filterAndSortLibraryPosters(entries, { type: "anime", state: "all", sort: "added" }).map((e) => e.tmdbId),
    ).toEqual([5]);

    // Missing filter finds aired gaps + unobtained released movies, excluding reserved & caught-up airing anime
    expect(
      filterAndSortLibraryPosters(entries, { type: "all", state: "missing", sort: "added" }).map((e) => e.tmdbId),
    ).toEqual([4, 3]);

    // Sort modes
    expect(
      filterAndSortLibraryPosters(entries, { type: "all", state: "all", sort: "added" }).map((e) => e.tmdbId),
    ).toEqual([5, 4, 3, 1, 2]);
    expect(
      filterAndSortLibraryPosters(entries, { type: "all", state: "all", sort: "watched" }).map((e) => e.tmdbId),
    ).toEqual([4, 1, 5, 3, 2]);
    expect(
      filterAndSortLibraryPosters(entries, { type: "all", state: "all", sort: "year" }).map((e) => e.tmdbId),
    ).toEqual([2, 4, 5, 3, 1]);
    expect(
      filterAndSortLibraryPosters(entries, { type: "all", state: "all", sort: "title" }).map((e) => e.title),
    ).toEqual(["阿凡达", "待补源老电影", "胆大党", "迷雾剧集", "未上映大片"]);

    // 0-result filter combination renders 1-click 重置筛选 button
    const emptyFilterHtml = renderToStaticMarkup(
      createElement(CinemaLibraryClient, {
        data: {
          continueWatching: [],
          recentlyAdded: [],
          posterEntries: [animeAiringCaughtUp],
          inProgress: [],
        },
        initialWallFilters: { type: "anime", state: "missing", sort: "added" },
      }),
    );
    expect(emptyFilterHtml).toContain("共 0 部");
    expect(emptyFilterHtml).toContain("重置筛选");
  });

  it("renders the selected local genre on the initial wall without changing the movie shelf", () => {
    const html = renderToStaticMarkup(createElement(CinemaLibraryClient, {
      data: { posterEntries: [
        { ...makePoster({ tmdbId: 1, title: "千与千寻" }), genreIds: [16] },
        { ...makePoster({ tmdbId: 2, title: "其他电影" }), genreIds: [35, 999999] },
      ], continueWatching: [], recentlyAdded: [], inProgress: [] },
      initialWallFilters: parseWallQueryState("?type=movie&genre=16"),
    }));
    expect(html).toContain("筛选和排序，动画");
    expect(html).toContain("清除题材");
    expect(html).toContain("千与千寻");
    expect(html).not.toContain("其他电影");
  });

  it("parses and builds ?open=&t= and wall query params cleanly while preserving sibling params", () => {
    expect(parseOpenMediaFromSearch("?open=335790&t=tv")).toEqual({ tmdbId: 335790, mediaType: "tv" });
    expect(parseOpenMediaFromSearch("?open=693134")).toEqual({ tmdbId: 693134 });
    expect(parseOpenMediaFromSearch("?open=0")).toBeNull();
    expect(parseOpenMediaFromSearch("?open=abc")).toBeNull();

    const openedUrl = buildUrlWithMediaSheet("http://localhost/?type=anime&sort=year", {
      tmdbId: 209867,
      mediaType: "anime",
    });
    expect(openedUrl).toBe("/?type=anime&sort=year&open=209867&t=anime");
    expect(buildUrlWithMediaSheet(`http://localhost${openedUrl}`, null)).toBe("/?type=anime&sort=year");

    expect(parseWallQueryState("?type=anime&state=missing&sort=watched")).toEqual({
      type: "anime",
      state: "missing",
      sort: "watched",
    });
    expect(parseWallQueryState("?type=invalid&sort=bogus")).toEqual({
      type: "all",
      state: "all",
      sort: "added",
    });
    expect(
      buildWallQueryUrl("http://localhost/?open=95396&t=tv", {
        type: "tv",
        state: "missing",
        sort: "added",
      }),
    ).toBe("/?open=95396&t=tv&type=tv&state=missing");

    // History state transitions:
    // 1) Opening from closed pushes history WITHOUT leaking autoPlay into URL
    expect(
      computeOpenSheetHistoryTransition(
        "http://localhost/feed?type=tv",
        { tmdbId: 335790, mediaType: "tv", autoPlay: true },
        false,
      ),
    ).toEqual({
      kind: "push",
      url: "/feed?type=tv&open=335790&t=tv",
      nextPushed: true,
    });
    // 2) Landing directly on /?open=335790&t=tv is idempotent (zero double pushState!)
    expect(
      computeOpenSheetHistoryTransition(
        "http://localhost/?open=335790&t=tv",
        { tmdbId: 335790, mediaType: "tv" },
        false,
      ),
    ).toEqual({
      kind: "noop",
      url: "/?open=335790&t=tv",
      nextPushed: false,
    });
    // 3) Switching from one open title to another replaces state while preserving pushedInSession
    expect(
      computeOpenSheetHistoryTransition(
        "http://localhost/?open=335790&t=tv",
        { tmdbId: 693134, mediaType: "movie" },
        true,
      ),
    ).toEqual({
      kind: "replace",
      url: "/?open=693134&t=movie",
      nextPushed: true,
    });
    // 4) Closing a pushed sheet pops history via back(), while closing an external deep-link uses replaceState
    expect(
      computeCloseSheetHistoryTransition("http://localhost/?type=tv&open=335790&t=tv", true),
    ).toEqual({ kind: "back", nextPushed: false });
    expect(
      computeCloseSheetHistoryTransition("http://localhost/?type=tv&open=335790&t=tv", false),
    ).toEqual({ kind: "replace", url: "/?type=tv", nextPushed: false });
  });

  it("renders CinemaPersistentShell once across routes, skips shell on /login, and prevents duplicate topbars when CinemaShell nests inside it", () => {
    expect(deriveCinemaNavTab("/")).toBe("library");
    expect(deriveCinemaNavTab("/w/sto_1")).toBe("library");
    expect(deriveCinemaNavTab("/feed")).toBe("feed");
    expect(deriveCinemaNavTab("/cue")).toBe("cue");
    expect(deriveCinemaNavTab("/foreign-work/run_1")).toBe("feed");
    expect(deriveCinemaNavTab("/settings")).toBe("settings");
    expect(deriveCinemaNavTab("/activity")).toBe("none");

    // Normal app route: CinemaShell nested inside CinemaPersistentShell renders ONE topbar and clean ?w-free nav hrefs
    mockPathname = "/feed";
    const nestedHtml = renderToStaticMarkup(
      createElement(CinemaPersistentShell, {
        children: createElement(CinemaShell, {
          active: "feed",
          storageId: "sto_legacy",
          hasSpaceAttention: true,
          children: createElement("div", null, "nested-feed-content"),
        }),
      }),
    );
    expect(nestedHtml.match(/<header class="m2-topbar/g)).toHaveLength(1);
    expect(nestedHtml).toContain('href="/feed"');
    expect(nestedHtml).toContain('href="/cue"');
    expect(nestedHtml).not.toContain("?w=");
    expect(nestedHtml).toContain("nested-feed-content");

    // /login route: standalone login page without cinema topbar/footer/mobile-bar
    mockPathname = "/login";
    const loginHtml = renderToStaticMarkup(
      createElement(CinemaPersistentShell, {
        children: createElement("div", null, "standalone-login"),
      }),
    );
    expect(loginHtml).toBe("<div>standalone-login</div>");
  });
});
