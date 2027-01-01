import { readFileSync } from "node:fs";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PLAYBACK_TICKS_PER_SECOND } from "@media-track/workflow/playback-thresholds";
import type { MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import { requestSeriesAction } from "../../app/actions";
import type { TitleHubEpisode, TitleHubSeason, TitleHubView } from "../../lib/library-catalog";

let mockMediaTarget: { tmdbId: number; mediaType?: "movie" | "tv" | "anime"; autoPlay?: boolean } | null = {
  tmdbId: 99001,
  mediaType: "anime",
};
const capturedDialogSizes: Array<string | undefined> = [];
const capturedActions = new Map<string, () => void>();
const dismissForNavigation = vi.fn();
const closeMediaSheet = vi.fn();
const routerPush = vi.fn();

vi.mock("../ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/button")>();
  return {
    ...actual,
    Button: (props: React.ComponentProps<typeof actual.Button>) => {
      if (props.onClick) {
        const handleClick = props.onClick;
        const text = props["aria-label"] ?? (isValidElement<{ children: ReactNode }>(props.children) ? props.children.props.children : props.children);
        if (typeof text === "string") {
          capturedActions.set(text, () => handleClick({} as React.MouseEvent<HTMLButtonElement>));
        }
      }
      return createElement(actual.Button, props);
    },
  };
});

vi.mock("../cinema-overlay-context", () => ({
  useCinemaOverlay: () => ({
    mediaTarget: mockMediaTarget,
    openMediaSheet: vi.fn(),
    closeMediaSheet,
    dismissMediaSheetForNavigation: dismissForNavigation,
    searchOpen: false,
    searchInitialQuery: "",
    openSearch: vi.fn(),
    closeSearch: vi.fn(),
    refreshActivity: vi.fn(),
    showToast: vi.fn(),
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, refresh: vi.fn() }),
}));

vi.mock("../../app/actions", () => ({
  requestSeasonAction: vi.fn(),
  requestSeriesAction: vi.fn(),
  requestTrackingAction: vi.fn(),
  untrackTitleAction: vi.fn(),
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  DialogContent: ({
    children,
    size,
    className,
    ...rest
  }: {
    children?: ReactNode;
    size?: string;
    className?: string;
  }) => {
    capturedDialogSizes.push(size);
    return createElement("div", { "data-dialog-size": size ?? "default", className, ...rest }, children);
  },
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));

import { MediaDetailSheet } from "../media-detail-sheet";
import { EpisodeGuide } from "./episode-guide";
import { Credits } from "./title-artwork";
import { ArtworkLruCache, artworkSnapshot } from "./artwork-snapshot";
import {
  currentShanghaiYear,
  formatMonthDayLabel,
  handleSourceMenuNavigation,
  pickPlaybackSource,
  playableMediaSources,
  resolveNextConsecutivePlayableEpisode,
  resolvePrimaryPlaybackTarget,
} from "./playback-target";

function makeDarkSummonerFixture(): MediaSheetResponse {
  const episodes: TitleHubEpisode[] = [];
  for (let n = 1; n <= 12; n++) {
    const code = `S01E${String(n).padStart(2, "0")}`;
    const isUnindexedFront = n >= 1 && n <= 5;
    const isIndexedReady = n >= 6 && n <= 9;
    const isMissingAired = n === 10;
    const obtained = isUnindexedFront || isIndexedReady;
    const embyItemId = isIndexedReady ? `ep_an_99001_1_${n}` : undefined;
    episodes.push({
      episodeCode: code,
      title: code,
      airDate: n > 10 ? null : `2007-10-${String(n * 2).padStart(2, "0")}`,
      airStatus: n <= 10 ? "aired" : "unaired",
      obtained,
      metadataStatus: "confirmed",
      verifiedFileCount: isIndexedReady ? 1 : 0,
      displayState: obtained ? "obtained" : isMissingAired ? "missing_aired" : "unaired",
      ...(obtained
        ? {
            driveBadges: [
              {
                storageId: "cs_115_test",
                brandLabel: "115",
                label: "115隔离测试 (mediary-scout-test)",
                sizeBytes: 1_400_000_000,
                quality: "1080p",
              },
            ],
          }
        : {}),
      ...(embyItemId ? { embyItemId } : {}),
      realTitle: n === 1 ? "地下迷宫的邂逅" : null,
      stillPath: n <= 9 ? `/still_${n}.jpg` : null,
      overview: n === 1 ? "黑暗召唤师在迷宫偶遇勇者小队。" : null,
      runtimeMinutes: 24,
      sheetState: isUnindexedFront
        ? "preparing"
        : isIndexedReady
          ? "playable"
          : isMissingAired
            ? "missing_aired"
            : "unaired",
    });
  }

  const playbackTokens: Record<string, string> = {};
  for (let n = 6; n <= 9; n++) {
    playbackTokens[`ep_an_99001_1_${n}`] = `tok_${n}`;
  }

  const view: TitleHubView = {
    kind: "tv",
    mediaType: "anime",
    tmdbId: 99001,
    title: "黑暗召唤师在地下恋爱中",
    originalTitle: "Dark Summoner",
    year: 2026,
    overview: "召唤师与勇者的地下迷宫恋爱物语。",
    posterPath: "/poster.jpg",
    backdropPath: "/backdrop.jpg",
    genres: ["动画", "奇幻", "喜剧"],
    runtimeMinutes: 24,
    aggregate: "partial",
    airing: true,
    untrackedSeasonNumbers: [],
    acquiring: false,
    seasons: [
      {
        seasonNumber: 1,
        totalEpisodes: 12,
        latestAiredEpisode: 10,
        tracked: true,
        status: "active",
        obtainedCount: 9,
        missingAiredCount: 1,
        trackedSeasonId: "tmdb_anime_99001_s1",
        episodes,
      },
    ],
  };

  return {
    view,
    genres: ["动画", "奇幻", "喜剧"],
    runtimeMinutes: 24,
    playbackTokens,
    subtitleCount: 2,
    subtitles: [
      {
        id: "lsub_1",
        displayTitle: "简体中文 (ASS)",
        language: "chi",
        ext: "ass",
        seasonNumber: 1,
        episodeCode: "S01E01",
        isDefault: true,
        source: "local",
        deletable: true,
      },
      {
        id: "dsub_2",
        displayTitle: "繁体中文 (ASS) · 网盘",
        language: "zho",
        ext: "ass",
        seasonNumber: 1,
        episodeCode: "S01E06",
        isDefault: true,
        source: "drive",
        deletable: false,
      },
    ],
    progressByEpisode: {},
    isDemo: false,
    virtualEmbyEnabled: true,
    playbackIndex: {
      obtainedEpisodes: 9,
      indexedEpisodes: 4,
      unindexedEpisodes: 5,
      repairable: true,
    },
  };
}

describe("resolvePrimaryPlaybackTarget & resolveNextConsecutivePlayableEpisode (Grill 1 — Never Skip)", () => {
  it("NEVER skips unindexed E01–E05 to jump to indexed E06 on an unwatched show, and transitions to E01 playable once indexed", () => {
    const fixture = makeDarkSummonerFixture();
    const targetBeforeHeal = resolvePrimaryPlaybackTarget(fixture);

    expect(targetBeforeHeal).toEqual({
      status: "preparing",
      kind: "tv",
      preparingLabel: "正在准备第 1 季第 1 集…",
      title: "黑暗召唤师在地下恋爱中 S1E1",
      seasonNumber: 1,
      episodeNumber: 1,
      startSeconds: 0,
    });

    // Simulate silent index heal completing for E01
    const view = fixture.view as TitleHubView;
    view.seasons[0]!.episodes[0]!.embyItemId = "ep_an_99001_1_1";
    fixture.playbackTokens["ep_an_99001_1_1"] = "tok_1";

    const targetAfterHeal = resolvePrimaryPlaybackTarget(fixture);
    expect(targetAfterHeal).toEqual({
      status: "playable",
      kind: "tv",
      embyItemId: "ep_an_99001_1_1",
      token: "tok_1",
      label: "播放 · 第 1 季第 1 集",
      title: "黑暗召唤师在地下恋爱中 S1E1",
      seasonNumber: 1,
      episodeNumber: 1,
      startSeconds: 0,
    });
  });

  it("prioritizes (1) half-watched resume, then (2) next obtained after played (even if unindexed!), then (3) S01E01 rewatch", () => {
    const fixture = makeDarkSummonerFixture();

    // Case (2): S01E01 is watched (`played: true`), S01E02 is obtained but unindexed -> targets S01E02 (never E06!)
    fixture.progressByEpisode = {
      "1:1": {
        seasonNumber: 1,
        episodeNumber: 1,
        positionTicks: 0,
        durationTicks: 1440 * PLAYBACK_TICKS_PER_SECOND,
        played: true,
        progressPercent: 100,
        remainingMinutes: 0,
        lastPlayedAt: "2026-12-03T08:00:00.000Z",
      },
    };
    expect(resolvePrimaryPlaybackTarget(fixture)).toMatchObject({
      status: "preparing",
      seasonNumber: 1,
      episodeNumber: 2,
      preparingLabel: "正在准备第 1 季第 2 集…",
    });

    // Case (1): S01E07 is half-watched (600s / 1440s) -> resume wins over S01E02
    fixture.progressByEpisode["1:7"] = {
      seasonNumber: 1,
      episodeNumber: 7,
      positionTicks: 600 * PLAYBACK_TICKS_PER_SECOND,
      durationTicks: 1440 * PLAYBACK_TICKS_PER_SECOND,
      played: false,
      progressPercent: 42,
      remainingMinutes: 14,
      lastPlayedAt: "2026-12-03T09:00:00.000Z",
    };
    expect(resolvePrimaryPlaybackTarget(fixture)).toEqual({
      status: "playable",
      kind: "tv",
      embyItemId: "ep_an_99001_1_7",
      token: "tok_7",
      label: "继续播放 · 第 1 季第 7 集",
      title: "黑暗召唤师在地下恋爱中 S1E7",
      seasonNumber: 1,
      episodeNumber: 7,
      startSeconds: 600,
    });

    // Case (3): All obtained episodes (1..9) are watched and E01 is indexed -> falls back to rewatch S01E01
    const view = fixture.view as TitleHubView;
    view.seasons[0]!.episodes[0]!.embyItemId = "ep_an_99001_1_1";
    fixture.playbackTokens["ep_an_99001_1_1"] = "tok_1";
    fixture.progressByEpisode = {};
    for (let n = 1; n <= 9; n++) {
      fixture.progressByEpisode[`1:${n}`] = {
        seasonNumber: 1,
        episodeNumber: n,
        positionTicks: 0,
        durationTicks: 1440 * PLAYBACK_TICKS_PER_SECOND,
        played: true,
        progressPercent: 100,
        remainingMinutes: 0,
      };
    }
    expect(resolvePrimaryPlaybackTarget(fixture)).toMatchObject({
      status: "playable",
      seasonNumber: 1,
      episodeNumber: 1,
      label: "重播 · 第 1 季第 1 集",
    });
  });

  it("never jumps across an unindexed or missing episode during consecutive web auto-advance", () => {
    const fixture = makeDarkSummonerFixture();
    const view = fixture.view as TitleHubView;
    // Give E01 a token while E02 remains unindexed (no token), and E06 has a token
    view.seasons[0]!.episodes[0]!.embyItemId = "ep_an_99001_1_1";
    fixture.playbackTokens["ep_an_99001_1_1"] = "tok_1";

    expect(
      resolveNextConsecutivePlayableEpisode(view, fixture.playbackTokens, fixture.progressByEpisode, 1, 1),
    ).toBeNull();

    // Consecutive E06 -> E07 (both playable) advances cleanly to E07
    expect(
      resolveNextConsecutivePlayableEpisode(view, fixture.playbackTokens, fixture.progressByEpisode, 1, 6),
    ).toMatchObject({
      seasonNumber: 1,
      episodeNumber: 7,
      embyItemId: "ep_an_99001_1_7",
    });
  });
});

describe("EpisodeGuide dates, states and sources", () => {
  it("rejects stale provider ahead flags for dated and undated obtained episodes", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T16:00:00Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const fixture = makeDarkSummonerFixture();
    const season = (fixture.view as TitleHubView).seasons[0]!;
    season.latestAiredEpisode = 10;
    season.episodes = [8, 9, 10, 11, 12].map((n, i) => ({
      ...season.episodes[7]!, episodeCode: `S01E${String(n).padStart(2, "0")}`,
      airDate: [null, "2026-12-06", "2026-12-13", "2026-12-20", "2026-12-27"][i]!,
      airStatus: "unaired", metadataStatus: "provider_ahead", sheetState: "provider_ahead", displayState: "provider_ahead",
    }));
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(html).toContain("已播 11");
    expect(html.match(/超前入库/g)).toHaveLength(1);
    expect(html.match(/data-episode-state="playable"/g)).toHaveLength(4);
  });

  it("keeps partial missing counts and repair actions on the same Shanghai day as the rows", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const fixture = makeDarkSummonerFixture();
    const season = (fixture.view as TitleHubView).seasons[0]!;
    season.episodes = season.episodes.slice(7, 11);
    season.episodes[2]!.obtained = true;
    season.episodes[3]!.airDate = "2026-12-20";
    season.obtainedCount = 3;
    season.missingAiredCount = 0;
    const render = () => renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    vi.setSystemTime(new Date("2026-12-19T15:59:59Z"));
    expect(render()).toContain("缺 7 集待补");
    vi.setSystemTime(new Date("2026-12-19T16:00:00Z"));
    const html = render();
    expect(html).toContain("缺 8 集待补");
    expect(html).toContain("补齐缺集");
    expect(html).toContain("已播缺集");
  });

  it("shows progress instead of a final total for a caught-up ongoing season", () => {
    const fixture = makeDarkSummonerFixture();
    const season = (fixture.view as TitleHubView).seasons[0]!;
    season.episodes = season.episodes.slice(0, 2).map(ep => ({ ...ep, airDate: null }));
    season.totalEpisodes = season.obtainedCount = season.latestAiredEpisode = 2;
    season.broadcastStatus = "ongoing";
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(html).toContain("追更中");
    expect(html).toContain("已入库 2 · 已播 2");
    expect(html).not.toContain("共 2 集");
    expect(html).not.toContain("已收齐");
  });

  it("does not present a provisional count as final before tracking a series", () => {
    const fixture = makeDarkSummonerFixture();
    const view = fixture.view as TitleHubView;
    view.aggregate = "untracked";
    view.airing = false;
    view.untrackedSeasonNumbers = [1];
    view.seasons = [{ seasonNumber: 1, totalEpisodes: 5, latestAiredEpisode: 5, broadcastStatus: "ongoing",
      tracked: false, status: null, obtainedCount: 0, missingAiredCount: 0, trackedSeasonId: null, episodes: [] }];
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(html).toContain("已播 5 集");
    expect(html).not.toContain("共 5 集");
    expect(html).not.toContain("追更中");
  });

  it("keeps broadcast progress visible even when the future finale is already obtained", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-12-19T15:59:59Z"));
    const fixture = makeDarkSummonerFixture();
    const season = (fixture.view as TitleHubView).seasons[0]!;
    season.episodes = season.episodes.slice(0, 2);
    season.episodes[1]!.airDate = "2026-12-20";
    season.totalEpisodes = season.obtainedCount = season.latestAiredEpisode = 2;
    const render = () => renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(render()).toContain("已入库 2 · 已播 1 · 共 2 集");
    expect(render()).toContain("追更中");
    vi.setSystemTime(new Date("2026-12-19T16:00:00Z"));
    expect(render()).toContain("已收齐");
    expect(render()).not.toContain("追更中");
  });

  it("names title buttons by episode and reports removed files even on a different season", () => {
    const fixture = makeDarkSummonerFixture();
    const view = fixture.view as TitleHubView;
    const first = view.seasons[0]!;
    first.episodes = first.episodes.slice(5, 7).map(ep => ({ ...ep, realTitle: "未命名" }));
    const render = () => renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(render()).toContain('aria-label="播放第 6 集 未命名"');
    expect(render()).toContain('aria-label="播放第 7 集 未命名"');
    const second = { ...first, seasonNumber: 2, episodes: [{ ...first.episodes[0]!, episodeCode: "S02E01", allMissingOnDrive: true }] };
    first.episodes = [];
    first.obtainedCount = first.latestAiredEpisode = 0;
    second.obtainedCount = 0;
    second.totalEpisodes = second.latestAiredEpisode = 1;
    view.seasons.push(second);
    const html = render();
    expect(html.match(/盘内文件已移除/g)).toHaveLength(1);
    expect(html).not.toContain("全剧缺");
    first.episodes = [{ ...second.episodes[0]!, episodeCode: "S01E01", allMissingOnDrive: false }];
    first.latestAiredEpisode = first.obtainedCount = 1;
    expect(render()).toContain("其他季有盘内文件已移除");
    second.tracked = false;
    expect(render()).not.toContain("其他季有盘内文件已移除");
  });

  it("renders all 6 episode states, current-year air dates, and compact source labels without account suffixes", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const currentYear = currentShanghaiYear();
    const noisyDrive = [
      {
        storageId: "cs_115",
        brandLabel: "115",
        label: "115隔离测试 (mediary-scout-test)",
        sizeBytes: 1_500_000_000,
        quality: "4K",
        mediaSourceId: "ms_115",
        playable: true,
      },
    ];
    const season: TitleHubSeason = {
      seasonNumber: 1,
      totalEpisodes: 6,
      latestAiredEpisode: 4,
      tracked: true,
      status: "active",
      obtainedCount: 4,
      missingAiredCount: 1,
      trackedSeasonId: "s1",
      episodes: [
        {
          episodeCode: "S01E01",
          title: "S01E01",
          airDate: `${currentYear}-10-05`,
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileCount: 1,
          displayState: "obtained",
          driveBadges: noisyDrive,
          embyItemId: "ep_1",
          realTitle: "地下迷宫的邂逅",
          stillPath: "/still01.jpg",
          overview: "第一集真实分集剧情简介。",
          runtimeMinutes: 24,
          sheetState: "playable",
        },
        {
          episodeCode: "S01E02",
          title: "第2集",
          airDate: `${currentYear}-10-12`,
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileCount: 0,
          displayState: "obtained",
          driveBadges: noisyDrive,
          realTitle: null,
          stillPath: null,
          overview: null,
          runtimeMinutes: 24,
          sheetState: "preparing",
        },
        {
          episodeCode: "S01E03",
          title: "S01E03",
          airDate: `${currentYear}-10-19`,
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileCount: 0,
          displayState: "obtained",
          driveBadges: noisyDrive,
          allMissingOnDrive: true,
          realTitle: "迷失的契约",
          stillPath: "/still03.jpg",
          overview: null,
          runtimeMinutes: 24,
          sheetState: "missing_on_drive",
        },
        {
          episodeCode: "S01E04",
          title: "S01E04",
          airDate: `${currentYear}-10-26`,
          airStatus: "aired",
          obtained: false,
          metadataStatus: "confirmed",
          verifiedFileCount: 0,
          displayState: "missing_aired",
          realTitle: "暗夜审判",
          stillPath: "/still04.jpg",
          overview: null,
          runtimeMinutes: 24,
          sheetState: "missing_aired",
        },
        {
          episodeCode: "S01E05",
          title: "S01E05",
          airDate: `${currentYear}-12-10`,
          airStatus: "unaired",
          obtained: true,
          metadataStatus: "provider_ahead",
          verifiedFileCount: 1,
          displayState: "provider_ahead",
          driveBadges: [...noisyDrive, {
            storageId: "cs_quark", brandLabel: "夸克", label: "夸克 (private)",
            sizeBytes: 620 * 1024 * 1024, quality: null, mediaSourceId: "ms_quark", playable: true,
          }],
          embyItemId: "ep_5",
          realTitle: "超前终章序幕",
          stillPath: "/still05.jpg",
          overview: null,
          runtimeMinutes: 25,
          sheetState: "provider_ahead",
        },
        {
          episodeCode: "S01E06",
          title: "Episode 6",
          airDate: `${currentYear}-12-17`,
          airStatus: "unaired",
          obtained: false,
          metadataStatus: "confirmed",
          verifiedFileCount: 0,
          displayState: "unaired",
          realTitle: null,
          stillPath: null,
          overview: null,
          runtimeMinutes: null,
          sheetState: "unaired",
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(EpisodeGuide, {
        showTitle: "黑暗召唤师在地下恋爱中",
        preferredStorageId: "cs_quark",
        seasons: [season],
        currentSeason: season,
        acquiring: false,
        busyAction: null,
        playbackTokens: { ep_1: "tok_1", ep_5: "tok_5" },
        progressByEpisode: {
          "1:1": {
            seasonNumber: 1,
            episodeNumber: 1,
            positionTicks: 600 * PLAYBACK_TICKS_PER_SECOND,
            durationTicks: 1440 * PLAYBACK_TICKS_PER_SECOND,
            played: false,
            progressPercent: 42,
            remainingMinutes: 14,
          },
        },
        isDemo: false,
        playbackEnabled: true,
        playbackIndexRepairable: true,
        isIndexingPlayback: true,
        onSelectSeason: vi.fn(),
        onAcquireSeason: vi.fn(),
        onPlayEpisode: vi.fn(),
      }),
    );

    // All 6 episode states rendered accurately
    expect(html).toContain('data-episode-state="playable"');
    expect(html).toContain('data-episode-state="preparing"');
    expect(html).toContain('data-episode-state="missing_on_drive"');
    expect(html).toContain('data-episode-state="missing_aired"');
    expect(html).toContain('data-episode-state="provider_ahead"');
    expect(html).toContain('data-episode-state="unaired"');

    // Real TMDB stills, titles, runtime, airDates, and synopses
    expect(html).toContain('/api/tmdb-image/w342/still01.jpg');
    expect(html).toContain("地下迷宫的邂逅");
    expect(html).toContain("第一集真实分集剧情简介。");
    expect(html).toContain("24 分钟");
    expect(html).toContain(`dateTime="${currentYear}-10-05"`);
    expect(html).toContain("10月5日");
    expect(html).toContain("还剩 14 分钟");
    expect(html).toContain("继续播放");

    // Fallback clean title without redundant E02 + 第 2 集
    expect(html).not.toContain(">E01<");
    expect(html).not.toContain(">E02<");
    expect(html).toContain("第 2 集");

    // Honest badges & right actions for all 6 states
    expect(html).toContain("准备播放中…");
    expect(html).not.toContain("准备中…");
    expect(html).not.toContain(">待播<");
    expect(html).toContain("盘内文件已移除");
    expect(html).toContain("已播缺集");
    expect(html).toContain("超前入库");
    expect(html).toContain(">未播出<");
    expect(html).toContain(">12月17日<");
    expect(html).toContain("立即补齐");

    // The static source keeps its full specification even at compact widths.
    expect(html).toContain('class="m2-chapter-source" title="115 · 4K · 1.40 GB"');
    expect(html).toContain('class="m2-source-count" aria-hidden="true">2<span> 版</span>');
    expect(html).toContain('aria-label="选择第 5 集片源：夸克 · 620 MB"');
    expect(html).not.toContain("夸克 (private)");
    expect(html).not.toContain("115隔离测试");
    expect(html).not.toContain("mediary-scout-test");
    expect(html).not.toContain("补建播放索引");
  });
});

describe("Season date consistency", () => {
  const renderDates = (airDates: string[]) => {
    const fixture = makeDarkSummonerFixture();
    const original = (fixture.view as TitleHubView).seasons[0]!;
    const season: TitleHubSeason = {
      ...original,
      tracked: false,
      episodes: airDates.map((airDate, index) => ({
        ...original.episodes[index]!, airDate, obtained: false, driveBadges: [],
        sheetState: "missing_aired", displayState: "missing_aired", airStatus: "aired",
      })),
    };
    return renderToStaticMarkup(createElement(EpisodeGuide, {
      showTitle: "机动战士高达00", seasons: [season], currentSeason: season,
      acquiring: false, busyAction: null, playbackTokens: {}, progressByEpisode: {}, isDemo: false,
      playbackEnabled: false, playbackIndexRepairable: false, isIndexingPlayback: false,
      onSelectSeason: vi.fn(), onAcquireSeason: vi.fn(), onPlayEpisode: vi.fn(),
    }));
  };

  it("uses a full Chinese date throughout Gundam 00's 2007–08 season and shows the preview CTA", () => {
    const html = renderDates(["2007-10-06", "2008-02-16"]);
    expect(html).toContain(">2007年10月6日<");
    expect(html).toContain(">2008年2月16日<");
    expect(html).not.toContain(">2008-02-16<");
    expect(html).toContain("获取本季");
    expect(html).not.toContain("立即补齐");
  });

  it("uses Shanghai's year boundary and only omits the year if all valid dates are current", () => {
    const year = currentShanghaiYear();
    expect(currentShanghaiYear(new Date("2025-12-31T16:00:00Z"))).toBe(2026);
    expect(formatMonthDayLabel("2007-10-06", 2007)).toBe("10月6日");
    const html = renderDates([`${year}-10-05`, `${year - 1}-01-08`]);
    expect(html).toContain(`>${year}年10月5日<`);
    expect(html).toContain(`>${year - 1}年1月8日<`);
    expect(renderDates([`${year}-10-05`, "2007-02-30"])).toContain(">10月5日<");
  });
});

describe("Playback source preference", () => {
  it("keeps an exact episode override even after choosing a different preferred drive", () => {
    const sources = playableMediaSources([
      { storageId: "115", label: "115", sizeBytes: null, quality: null, mediaSourceId: "ms_1", playable: true },
      { storageId: "123", label: "123", sizeBytes: null, quality: null, mediaSourceId: "ms_2", playable: true },
      { storageId: "123", label: "123", sizeBytes: null, quality: null, mediaSourceId: "ms_3", playable: true },
      { storageId: "123", label: "123", sizeBytes: null, quality: null, mediaSourceId: "ms_4", playable: false },
    ]);
    expect(pickPlaybackSource(sources, "123", "ms_1")?.mediaSourceId).toBe("ms_1");
    expect(pickPlaybackSource(sources, "123", "ms_3")?.mediaSourceId).toBe("ms_3");
    expect(pickPlaybackSource(sources, "123", "ms_4")?.mediaSourceId).toBe("ms_2");
    expect(pickPlaybackSource(sources, "missing")?.mediaSourceId).toBe("ms_1");
  });
});

describe("Source menu keyboard navigation", () => {
  it("wraps focus and moves the tab stop without starting playback", () => {
    const options = [0, -1].map((tabIndex) => ({ tabIndex, focus: vi.fn(), click: vi.fn() }));
    const keyDown = (key: string, target: (typeof options)[number]) => {
      const preventDefault = vi.fn();
      handleSourceMenuNavigation({ key, target, preventDefault, stopPropagation: vi.fn(),
        currentTarget: { querySelectorAll: () => options } } as unknown as React.KeyboardEvent<HTMLDivElement>);
      expect(preventDefault).toHaveBeenCalledOnce();
    };
    keyDown("ArrowUp", options[0]!);
    expect(options.map((option) => option.tabIndex)).toEqual([-1, 0]);
    expect(options[1]!.focus).toHaveBeenCalledOnce();
    keyDown("Home", options[1]!);
    expect(options.map((option) => option.tabIndex)).toEqual([0, -1]);
    expect(options[0]!.focus).toHaveBeenCalledOnce();
    expect(options.every((option) => option.click.mock.calls.length === 0)).toBe(true);
  });
});

describe("MediaDetailSheet theater layout & acquisition", () => {
  it("uses the theater layout, keeps the first unindexed episode as the play target, and offers the cue handoff", () => {
    capturedDialogSizes.length = 0;
    mockMediaTarget = { tmdbId: 99001, mediaType: "anime" };
    const fixture = makeDarkSummonerFixture();

    const html = renderToStaticMarkup(
      createElement(MediaDetailSheet, { initialPayload: fixture }),
    );

    expect(capturedDialogSizes).toContain("theater");
    expect(html).toContain('data-dialog-size="theater"');

    // Primary CTA prepares E01 instead of jumping to E06!
    expect(html).toContain("正在准备第 1 季第 1 集…");
    expect(html.split('data-testid="sheet-episode-guide"')[0]).not.toContain("第 1 季第 6 集");

    // Zero "补建播放索引" button or banner anywhere in DOM!
    expect(html).not.toContain("补建播放索引");
    expect(html).not.toContain("缺少播放索引");

    // Zero 3-column "所属网盘" engineering table or leaked drive labels in normal view!
    expect(html).not.toContain("所属网盘");
    expect(html).not.toContain("115隔离测试");
    expect(html).not.toContain("mediary-scout-test");

    // Cinema metadata, missing-aired count and handoff, without the old details popover.
    expect(html).toContain("动画 · 奇幻 / 喜剧");
    expect(html).toContain("追更中");
    expect(html).toContain("已入库 9 · 已播 10 · 共 12 集");
    expect(html).toContain("缺 1 集待补");
    expect(html).toContain("聊聊这部");
    expect(html).toContain('aria-label="和 Cue 聊第 1 季第 1 集"');
    expect(html).not.toContain("@ 交给影伴");
    expect(html).toContain("m2-theater-scroll");
    expect(html).not.toContain("片源详情");

    // No persistent file manager or file count in the details, even with multiple tracks.
    expect(html).not.toContain("外挂字幕");
    expect(html).not.toContain("已挂 2 份");
    expect(html).not.toContain("展开管理");
    expect(html).not.toContain('data-testid="sheet-subtitles-section"');
    expect(html).not.toContain("上传本地字幕");
  });

  it("shows a movie's ranked sources and passes a structured cue handoff without closing history", () => {
    const fixture = makeDarkSummonerFixture();
    mockMediaTarget = { tmdbId: 157336, mediaType: "movie" };
    capturedActions.clear();
    dismissForNavigation.mockClear();
    closeMediaSheet.mockClear();
    routerPush.mockClear();
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, {
      storageId: "cs_115",
      initialPayload: {
        ...fixture,
        view: {
          kind: "movie", tmdbId: 157336, title: "星际穿越", originalTitle: "Interstellar", year: 2014,
          overview: "", posterPath: null, backdropPath: null, releaseDate: null,
          state: "acquired", acquiring: false, obtained: true,
          driveBadges: [
            { storageId: "cs_115", brandLabel: "115", label: "115 (private)", sizeBytes: 20 * 1024 ** 3, quality: "4K", mediaSourceId: "ms_115", playable: true },
            { storageId: "cs_gy", brandLabel: "光鸭", label: "光鸭 (private)", sizeBytes: 10 * 1024 ** 3, quality: "4K", mediaSourceId: "ms_gy", playable: true },
          ],
        },
      },
    }));
    expect(html).toContain('role="radiogroup" aria-label="选择播放片源"');
    expect(html).toContain('checked="" value="ms_115"');
    expect(html).toContain("光鸭 · 4K · 10.0 GB");
    expect(html).not.toContain("(private)");
    const chat = capturedActions.get("聊聊这部（问 Cue）");
    expect(chat).toBeTypeOf("function");
    chat!();
    expect(closeMediaSheet).not.toHaveBeenCalled();
    expect(dismissForNavigation).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("sends a season-qualified _s1 candidate ID for one-click series acquisition", async () => {
    const fixture = makeDarkSummonerFixture();
    const view = fixture.view as TitleHubView;
    mockMediaTarget = { tmdbId: view.tmdbId, mediaType: "anime" };
    capturedActions.clear();
    vi.mocked(requestSeriesAction).mockResolvedValueOnce({ status: "requested", message: "queued" });
    const fetchStub = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetchStub);
    try {
      renderToStaticMarkup(createElement(MediaDetailSheet, {
        initialPayload: {
          ...fixture, view: {
            ...view, aggregate: "untracked",
            seasons: [{ ...view.seasons[0]!, tracked: false, episodes: [] }],
          },
        },
      }));
      const acquireTitleClick = capturedActions.get("一键获取");
      expect(acquireTitleClick).toBeTypeOf("function");
      acquireTitleClick?.();
      await Promise.resolve();
      expect(requestSeriesAction).toHaveBeenCalledWith({ candidateId: "tmdb_tv_99001_s1", title: view.title, storageId: undefined });
      expect(fetchStub).toHaveBeenCalledWith("/api/media/99001?t=anime", expect.objectContaining({ cache: "no-store" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders 4-column still grid cards, independent stills, neutral missing-still placeholders, and clickable circular cast without demo UI", () => {
    const fixture = makeDarkSummonerFixture();
    fixture.credits = [
      { id: 101, name: "杉田智和", role: "佐佐木", type: "Actor", profilePath: "/a1.jpg" },
      { id: 102, name: "悠木碧", role: "小哔", type: "Actor", profilePath: "/a2.jpg" },
      { id: 103, name: "鬼头明里", role: "邻家女孩", type: "Actor", profilePath: null },
      { id: 104, name: "高桥李依", role: "星崎", type: "Actor", profilePath: "/a4.jpg" },
      { id: 201, name: "伊部勇志", role: "导演", type: "Director", profilePath: null },
    ];
    mockMediaTarget = { tmdbId: 99001, mediaType: "anime" };
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));

    // Hero places synopsis before launch buttons, and removes split caption-only button.
    const heroSlice = html.split('data-testid="sheet-episode-guide"')[0]!;
    expect(heroSlice).toContain("m2-detail-hero");
    expect(heroSlice.indexOf("m2-synopsis")).toBeGreaterThan(-1);
    expect(heroSlice.indexOf("m2-synopsis")).toBeLessThan(heroSlice.indexOf("m2-launch"));
    expect(heroSlice).not.toContain("rounded-l-none");
    expect(heroSlice).not.toMatch(/追更中|集待补/);
    expect(html.split('data-testid="sheet-episode-guide"')[1]).toContain("追更中");
    expect(html).not.toMatch(/m2-chapter-meta|m2-chapter-actions|m2-chapter-state-pill/);
    const playable = html.split('data-episode-code="S01E06"')[1]!.split("</article>")[0]!;
    const footer = playable.split('class="m2-chapter-footer')[1]!;
    expect(footer).toContain("m2-chapter-source");
    expect(footer).toContain("第 1 季第 6 集更多字幕");
    expect(footer).toContain("和 Cue 聊第 1 季第 6 集");
    expect(footer).not.toMatch(/<time|<div/);

    // 4-column still grid replaces old single-column rows.
    expect(html).toContain("m2-episode-grid");
    expect(html).toContain("m2-chapter-thumb");
    expect(html).not.toContain("m2-episode-row");
    expect(html).toContain("/api/tmdb-image/w342/still_1.jpg");
    expect(html).toContain("/api/tmdb-image/w342/still_2.jpg");
    expect(html).toContain('class="m2-chapter-placeholder m2-tabular"');

    // 4-column clickable circular cast buttons replace static portrait list.
    expect(html).toContain("m2-cast-row");
    expect(html).toContain('data-act="cast-0"');
    expect(html).toContain('data-person-id="101"');
    expect(html).toContain('data-act="cast-3"');
    expect(html).toContain("导演　伊部勇志");
    expect(html).not.toMatch(/本机影视资料|本机已缓存|本机命中|已保存到本机|本片演职资料|用在哪儿|试用示例文件|预演条件/);
  });

  it("keeps all five episode tracks aligned and both secondary actions visible at narrow widths", () => {
    const css = readFileSync(new URL("../../app/theater.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.m2-chapter\s*\{[^}]*grid-template-rows:\s*subgrid;[^}]*grid-row:\s*span 5/);
    expect(css).toMatch(/\.m2-chapter-footer\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto auto/);
    expect(css).not.toMatch(/\.m2-chapter-(?:cue|icon-btn|source)\s*\{[^}]*(?:opacity:\s*0|display:\s*none)/);
    expect(css).not.toMatch(/\.m2-chapter-source-btn\s*\{[^}]*(?:border-radius:\s*999|background:)/);
    expect(css).toMatch(/\.m2-chapter-icon-btn\s*\{[^}]*height: 44px;[^}]*width: 44px/);
  });

  it("separates series-wide missing episodes from the selected season's counts", () => {
    const fixture = makeDarkSummonerFixture();
    const view = fixture.view as TitleHubView;
    view.seasons.push({ ...view.seasons[0]!, seasonNumber: 2, latestAiredEpisode: 3, missingAiredCount: 3, episodes: [] });
    mockMediaTarget = { tmdbId: view.tmdbId, mediaType: "anime" };
    const html = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(html).toContain("全剧缺 4 集");
    view.seasons[1]!.tracked = false;
    const mixed = renderToStaticMarkup(createElement(MediaDetailSheet, { initialPayload: fixture }));
    expect(mixed).toContain("已追踪季缺 1 集");
    expect(mixed).not.toContain("全剧缺");
    expect(html).toContain("已入库 9 · 已播 10 · 共 12 集");
  });

  it("keeps bounded L1 artwork LRU strictly public, separates S0 from title, and purges on scope change", () => {
    const cache = new ArtworkLruCache(2, 2);
    const makeItem = (tmdbId: number, kind: "movie" | "tv" = "tv") => {
      const f = makeDarkSummonerFixture();
      f.view.tmdbId = tmdbId;
      if (f.view.kind === "tv" && kind === "tv") {
        f.view.seasons.unshift({
          ...f.view.seasons[0]!,
          seasonNumber: 0,
          episodes: [{ ...f.view.seasons[0]!.episodes[0]!, episodeCode: "S00E01", stillPath: "/special0.jpg" }],
        });
      }
      f.playbackTokens = { secret_tok: "never-cache" };
      f.subtitles = [{ ...f.subtitles[0]!, id: "never-cache-sub" }];
      return f;
    };

    const s1 = artworkSnapshot(makeItem(1), "scope-A");
    const s2 = artworkSnapshot(makeItem(2), "scope-A");
    const s3 = artworkSnapshot(makeItem(3), "scope-A");
    expect("playbackTokens" in s1).toBe(false);
    expect("subtitles" in s1).toBe(false);
    expect(s1.episodes.get("0:S00E01")?.stillPath).toBe("/special0.jpg");
    expect(s1.episodes.get("1:S01E01")?.stillPath).toBe("/still_1.jpg");

    cache.setTitle(s1);
    cache.setTitle(s2);
    // Touch s1 so s2 is LRU evicted when s3 is added.
    expect(cache.getTitle({ tmdbId: 1, mediaType: "tv" }, "scope-A")?.tmdbId).toBe(1);
    cache.setTitle(s3);
    expect(cache.size.titles).toBe(2);
    expect(cache.getTitle({ tmdbId: 2, mediaType: "tv" }, "scope-A")).toBeNull();
    expect(cache.getTitle({ tmdbId: 1, mediaType: "tv" }, "scope-A")?.tmdbId).toBe(1);

    // Changing scope wipes all old-scope entries immediately.
    cache.syncScope("scope-B");
    expect(cache.size.titles).toBe(0);
    expect(cache.getTitle({ tmdbId: 1, mediaType: "tv" }, "scope-A")).toBeNull();
  });

  it("renders Credits standalone with clickable cast buttons and special season S00 label", () => {
    const html = renderToStaticMarkup(
      createElement(Credits, {
        tmdbId: 42,
        mediaType: "anime",
        title: "佐佐木与文鸟小哔",
        people: [
          { id: 1, name: "杉田智和", role: "佐佐木", type: "Actor", profilePath: "/s.jpg" },
          { id: 2, name: "悠木碧", role: "小哔", type: "Actor", profilePath: "/y.jpg" },
        ],
      }),
    );
    expect(html).toContain('data-act="cast-0"');
    expect(html).toContain('data-act="cast-1"');
    expect(html).toContain("配音 · 佐佐木");

    const baseSeason = (makeDarkSummonerFixture().view as TitleHubView).seasons[0]!;
    const specialSeason: TitleHubSeason = { ...baseSeason, seasonNumber: 0, tracked: false, episodes: [] };
    const s0Html = renderToStaticMarkup(
      createElement(EpisodeGuide, {
        showTitle: "测试剧集",
        seasons: [specialSeason, baseSeason],
        currentSeason: specialSeason,
        acquiring: false,
        busyAction: null,
        playbackTokens: {},
        progressByEpisode: {},
        isDemo: false,
        playbackEnabled: true,
        playbackIndexRepairable: false,
        isIndexingPlayback: false,
        onSelectSeason: vi.fn(),
        onAcquireSeason: vi.fn(),
        onPlayEpisode: vi.fn(),
      }),
    );
    expect(s0Html).toContain("特别篇");
    expect(s0Html).toContain("获取特别篇");
  });

  it("peekTitle reads without mutating LRU order or clearing cache across scopes", () => {
    const cache = new ArtworkLruCache(2, 2);
    const makeSnap = (tmdbId: number) => {
      const f = makeDarkSummonerFixture();
      f.view.tmdbId = tmdbId;
      return artworkSnapshot(f, "scope-A");
    };
    cache.setTitle(makeSnap(1));
    cache.setTitle(makeSnap(2));
    // Peeking id=1 must NOT promote id=1 above id=2.
    expect(cache.peekTitle("scope-A", { tmdbId: 1, mediaType: "tv" })?.tmdbId).toBe(1);
    // Peeking wrong scope must NOT clear scope-A entries.
    expect(cache.peekTitle("scope-B", { tmdbId: 1, mediaType: "tv" })).toBeNull();
    expect(cache.size.titles).toBe(2);
    // Inserting id=3 must evict id=1 (the true LRU entry), NOT id=2.
    cache.setTitle(makeSnap(3));
    expect(cache.peekTitle("scope-A", { tmdbId: 1, mediaType: "tv" })).toBeNull();
    expect(cache.peekTitle("scope-A", { tmdbId: 2, mediaType: "tv" })?.tmdbId).toBe(2);
  });

  it("projects only allowlisted public credit fields into ArtworkSnapshot and omits unused revision key segment (M3)", async () => {
    const { titleArtworkKey, personArtworkKey } = await import("./artwork-snapshot");
    const fixture = makeDarkSummonerFixture();
    fixture.credits = [
      { id: 7, name: "Actor A", role: "Lead", type: "Actor", profilePath: "/a.jpg", privateNote: "leak" } as never,
    ];
    const snap = artworkSnapshot(fixture, "scope-A");
    expect(Object.keys(snap.credits[0]!).sort()).toEqual(["id", "name", "profilePath", "role", "type"]);
    expect("privateNote" in snap.credits[0]!).toBe(false);
    expect(titleArtworkKey({ scope: "scope-A", kind: "tv", tmdbId: 42 }).split("\0")).toEqual([
      "scope-A", "zh-CN", "tv", "42", "title",
    ]);
    expect(personArtworkKey({ scope: "scope-A", kind: "tv", tmdbId: 42, personId: 7 }).split("\0")).toEqual([
      "scope-A", "zh-CN", "tv", "42", "person:7",
    ]);
  });

  it("removes aria-pressed from episode play buttons and sets aria-current only for explicit currentEpisodeNumber", () => {
    const baseSeason = (makeDarkSummonerFixture().view as TitleHubView).seasons[0]!;
    const season: TitleHubSeason = {
      ...baseSeason,
      episodes: [
        { ...baseSeason.episodes[5]!, episodeCode: "S01E01", embyItemId: "ep_1" },
        { ...baseSeason.episodes[6]!, episodeCode: "S01E02", embyItemId: "ep_2" },
      ],
    };
    const withoutCurrent = renderToStaticMarkup(
      createElement(EpisodeGuide, {
        showTitle: "测试剧集",
        seasons: [season],
        currentSeason: season,
        selectedEpisodeNumber: 1,
        acquiring: false,
        busyAction: null,
        playbackTokens: { ep_1: "t1", ep_2: "t2" },
        progressByEpisode: {},
        isDemo: false,
        playbackEnabled: true,
        playbackIndexRepairable: false,
        isIndexingPlayback: false,
        onSelectSeason: vi.fn(),
        onAcquireSeason: vi.fn(),
        onPlayEpisode: vi.fn(),
      }),
    );
    expect(withoutCurrent).not.toContain('aria-pressed="true" aria-label="播放');
    expect(withoutCurrent).not.toContain('aria-current="true"');

    const withCurrent = renderToStaticMarkup(
      createElement(EpisodeGuide, {
        showTitle: "测试剧集",
        seasons: [season],
        currentSeason: season,
        selectedEpisodeNumber: 1,
        currentEpisodeNumber: 2,
        acquiring: false,
        busyAction: null,
        playbackTokens: { ep_1: "t1", ep_2: "t2" },
        progressByEpisode: {},
        isDemo: false,
        playbackEnabled: true,
        playbackIndexRepairable: false,
        isIndexingPlayback: false,
        onSelectSeason: vi.fn(),
        onAcquireSeason: vi.fn(),
        onPlayEpisode: vi.fn(),
      }),
    );
    expect(withCurrent).toContain('aria-current="true" aria-label="播放 02');
    expect(withCurrent).not.toContain('aria-current="true" aria-label="播放 01');
  });

  it("renders hero quality pill from the preferred/selected playback source rather than activeSources[0]", () => {
    const fixture = makeDarkSummonerFixture();
    mockMediaTarget = { tmdbId: 157336, mediaType: "movie" };
    const html = renderToStaticMarkup(
      createElement(MediaDetailSheet, {
        initialPayload: {
          ...fixture,
          view: {
            kind: "movie",
            tmdbId: 157336,
            title: "星际穿越",
            originalTitle: "Interstellar",
            year: 2014,
            overview: "",
            posterPath: null,
            backdropPath: null,
            releaseDate: null,
            state: "acquired",
            acquiring: false,
            obtained: true,
            embyItemId: "mov_157336",
            driveBadges: [
              { storageId: "cs_115", brandLabel: "115", label: "115", sizeBytes: 1024, quality: "1080p", mediaSourceId: "ms_1", playable: false },
              { storageId: "cs_gy", brandLabel: "光鸭", label: "光鸭", sizeBytes: 2048, quality: "4K", mediaSourceId: "ms_2", playable: true },
            ],
          },
          playbackTokens: { mov_157336: "tok_mov" },
        },
      }),
    );
    expect(html).toContain('<span class="m2-format-pill">4K</span>');
    expect(html).not.toContain('<span class="m2-format-pill">HD</span>');
  });
});
