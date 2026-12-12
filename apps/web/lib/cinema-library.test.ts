import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockWall: Array<Record<string, unknown>> = [];
const mockInProgress: Array<Record<string, unknown>> = [];
const mockStates: Array<Record<string, unknown>> = [];
const mockProgressRows: Array<Record<string, unknown>> = [];
const mockEnrichments: Array<Record<string, unknown>> = [];
const mockEpisodeCopies: Array<Record<string, unknown>> = [];
const mockNotifications: Array<Record<string, unknown>> = [];

vi.mock("./library-catalog", () => ({
  getLibraryWall: vi.fn(async () => mockWall),
  getInProgressTitles: vi.fn(async () => mockInProgress),
}));

vi.mock("./workflow-runtime", () => ({
  ensureDemoSeeded: vi.fn(async () => undefined),
  ensureVirtualEmbyTmdbEnrichment: vi.fn(async () => undefined),
  getActiveWorkspaceScope: vi.fn(async () => ({ accountId: "acct_default", connectedStorageId: null })),
  getCurrentAccountId: vi.fn(async () => "acct_default"),
  notificationWindowSince: () => "2026-11-23T00:00:00.000Z",
  getWorkflowRepository: () => ({
    listTrackedSeasonStates: async () => mockStates,
    listPlaybackProgress: async () => mockProgressRows,
    listConnectedStorages: async () => [],
    listNotifications: async () => mockNotifications,
    listTmdbEnrichments: async () => mockEnrichments,
    listEpisodeCopiesForSeasons: async (seasonIds: readonly string[]) =>
      mockEpisodeCopies.filter((c) => seasonIds.includes(String(c.trackedSeasonId))),
  }),
}));

import {
  computeHasSpaceAttention,
  formatCinemaHeroStateLabel,
  getCinemaLibraryData,
  isCinemaEntryPlayable,
  isSpaceAttentionNotice,
  selectCinemaHeroEntries,
  type CinemaPosterEntry,
} from "./cinema-library";

function makeEntry(overrides: Partial<CinemaPosterEntry> & { tmdbId: number; title: string }): CinemaPosterEntry {
  return {
    tmdbId: overrides.tmdbId,
    title: overrides.title,
    year: overrides.year ?? 2025,
    type: overrides.type ?? "movie",
    posterPath: overrides.posterPath ?? "/poster.jpg",
    backdropPath: overrides.backdropPath ?? null,
    overview: overrides.overview ?? "",
    seasonCount: overrides.seasonCount ?? 1,
    obtainedEpisodes: overrides.obtainedEpisodes ?? 0,
    totalAiredEpisodes: overrides.totalAiredEpisodes ?? 1,
    totalEpisodes: overrides.totalEpisodes ?? 1,
    releaseDate: overrides.releaseDate ?? null,
    state: overrides.state ?? "partial",
    airing: overrides.airing ?? false,
  };
}

describe("cinema-library hero selection & metadata", () => {
  it("computes playable accurately for movies, tv, and anime", () => {
    expect(isCinemaEntryPlayable({ type: "movie", state: "complete", obtainedEpisodes: 0 })).toBe(true);
    expect(isCinemaEntryPlayable({ type: "movie", state: "partial", obtainedEpisodes: 1 })).toBe(true);
    expect(isCinemaEntryPlayable({ type: "movie", state: "partial", obtainedEpisodes: 0 })).toBe(false);
    expect(isCinemaEntryPlayable({ type: "movie", state: "reserved", obtainedEpisodes: 0 })).toBe(false);
    expect(isCinemaEntryPlayable({ type: "tv", state: "partial", obtainedEpisodes: 3 })).toBe(true);
    expect(isCinemaEntryPlayable({ type: "tv", state: "partial", obtainedEpisodes: 0 })).toBe(false);
    expect(isCinemaEntryPlayable({ type: "anime", state: "complete", obtainedEpisodes: 0 })).toBe(false);
    expect(isCinemaEntryPlayable({ type: "anime", state: "complete", obtainedEpisodes: 12 })).toBe(true);
  });

  it("never formats a movie or 0-episode title as '已入库 0 集'", () => {
    expect(
      formatCinemaHeroStateLabel({ type: "movie", state: "partial", airing: false, obtainedEpisodes: 0 }),
    ).toBe("待入库");
    expect(
      formatCinemaHeroStateLabel({ type: "movie", state: "reserved", airing: false, obtainedEpisodes: 0 }),
    ).toBe("上映前预定");
    expect(
      formatCinemaHeroStateLabel({ type: "movie", state: "complete", airing: false, obtainedEpisodes: 1 }),
    ).toBe("已入库");
    expect(
      formatCinemaHeroStateLabel({ type: "tv", state: "partial", airing: false, obtainedEpisodes: 0 }),
    ).toBe("待入库");
    expect(
      formatCinemaHeroStateLabel({ type: "tv", state: "partial", airing: false, obtainedEpisodes: 4 }),
    ).toBe("已入库 4 集");
    expect(
      formatCinemaHeroStateLabel({ type: "tv", state: "partial", airing: true, obtainedEpisodes: 4 }),
    ).toBe("自动追更中");
    expect(
      formatCinemaHeroStateLabel({ type: "tv", state: "complete", airing: false, obtainedEpisodes: 10 }),
    ).toBe("已全部入库");
  });

  it("prioritizes playable continue-watching → playable+backdrop → playable → backdrop → rest", () => {
    const unplayableWithBackdrop = makeEntry({
      tmdbId: 1,
      title: "未入库大片",
      type: "movie",
      state: "reserved",
      obtainedEpisodes: 0,
      backdropPath: "/unplayable-bd.jpg",
    });
    const unplayableNoBackdrop = makeEntry({
      tmdbId: 2,
      title: "待入库电影",
      type: "movie",
      state: "partial",
      obtainedEpisodes: 0,
      backdropPath: null,
    });
    const playableNoBackdrop = makeEntry({
      tmdbId: 3,
      title: "无剧照可播剧集",
      type: "tv",
      state: "partial",
      obtainedEpisodes: 2,
      backdropPath: null,
    });
    const playableWithBackdrop = makeEntry({
      tmdbId: 4,
      title: "火星救援",
      type: "movie",
      state: "complete",
      obtainedEpisodes: 1,
      backdropPath: "/martian.jpg",
    });
    const playableContinue = makeEntry({
      tmdbId: 5,
      title: "切尔诺贝利",
      type: "tv",
      state: "complete",
      obtainedEpisodes: 5,
      backdropPath: null,
    });

    const picked = selectCinemaHeroEntries(
      [
        { type: "movie", tmdbId: 1 }, // unplayable in continueWatching must NOT win slot 0
        { type: "tv", tmdbId: 5 },
      ],
      [
        unplayableWithBackdrop,
        unplayableNoBackdrop,
        playableNoBackdrop,
        playableWithBackdrop,
        playableContinue,
      ],
      5,
    );

    expect(picked.map((e) => e.tmdbId)).toEqual([5, 4, 3, 1, 2]);
  });

  it("narrows hasSpaceAttention strictly to frozen drives or 7-day transfer_failed / foreign_work_detected (ignoring routine no_coverage / partial / stale notices)", () => {
    const nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
    const twoDaysAgo = new Date(nowMs - 2 * 86_400_000).toISOString();
    const tenDaysAgo = new Date(nowMs - 10 * 86_400_000).toISOString();

    // Routine no_coverage and partial notices MUST NOT light up the attention dot
    expect(isSpaceAttentionNotice({ kind: "no_coverage", createdAt: twoDaysAgo }, nowMs)).toBe(false);
    expect(isSpaceAttentionNotice({ kind: "season_updated", createdAt: twoDaysAgo }, nowMs)).toBe(false);
    expect(
      computeHasSpaceAttention(
        [{ status: "active" }],
        [
          { kind: "no_coverage", createdAt: twoDaysAgo },
          { kind: "season_updated", createdAt: twoDaysAgo },
          { kind: "transfer_failed", createdAt: tenDaysAgo }, // > 7 days old -> stale
        ],
        nowMs,
      ),
    ).toBe(false);

    // Recent transfer_failed -> true
    expect(
      computeHasSpaceAttention(
        [{ status: "active" }],
        [{ kind: "transfer_failed", createdAt: twoDaysAgo }],
        nowMs,
      ),
    ).toBe(true);

    // Recent foreign_work_detected -> true
    expect(
      computeHasSpaceAttention(
        [{ status: "active" }],
        [{ kind: "foreign_work_detected", createdAt: twoDaysAgo }],
        nowMs,
      ),
    ).toBe(true);

    // Frozen drive -> true even with zero notices
    expect(computeHasSpaceAttention([{ status: "frozen" }], [], nowMs)).toBe(true);
  });
});

describe("getCinemaLibraryData anime enrichment, Up Next promotion, 15-item caps, and Recently Added", () => {
  beforeEach(() => {
    mockWall.length = 0;
    mockInProgress.length = 0;
    mockStates.length = 0;
    mockProgressRows.length = 0;
    mockEnrichments.length = 0;
    mockEpisodeCopies.length = 0;
    mockNotifications.length = 0;
  });

  it("enriches anime via tv:<tmdbId> key and preserves playable in-progress series across Poster Wall, Continue Watching, and Hero while hiding unplayable brand-new in-progress titles from Poster Wall", async () => {
    mockWall.push(
      {
        tmdbId: 95479,
        title: "咒术回战",
        year: 2020,
        type: "anime",
        posterPath: "/jjk.jpg",
        seasonCount: 2,
        obtainedEpisodes: 12,
        totalAiredEpisodes: 24,
        totalEpisodes: 24,
        releaseDate: "2020-10-03",
        state: "partial",
        airing: true,
      },
      {
        tmdbId: 1399,
        title: "权力的游戏",
        year: 2011,
        type: "tv",
        posterPath: "/got.jpg",
        seasonCount: 8,
        obtainedEpisodes: 5,
        totalAiredEpisodes: 10,
        totalEpisodes: 10,
        releaseDate: "2011-04-17",
        state: "partial",
        airing: true,
      },
      {
        tmdbId: 99999,
        title: "新请求未入库电影",
        year: 2026,
        type: "movie",
        posterPath: "/new.jpg",
        seasonCount: 1,
        obtainedEpisodes: 0,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2026-01-01",
        state: "partial",
        airing: false,
      },
    );
    mockInProgress.push(
      {
        tmdbId: 1399,
        title: "权力的游戏",
        year: 2011,
        type: "tv",
        posterPath: "/got.jpg",
        workflowRunId: "run_1",
        phase: "running",
        seasonNumber: 1,
      },
      {
        tmdbId: 99999,
        title: "新请求未入库电影",
        year: 2026,
        type: "movie",
        posterPath: "/new.jpg",
        workflowRunId: "run_2",
        phase: "running",
        seasonNumber: null,
      },
    );
    mockStates.push(
      {
        title: {
          tmdbId: 95479,
          type: "anime",
          title: "咒术回战",
          backdropPath: "/jjk-bd.jpg",
          overview: "咒术师与咒灵之战",
          originCountries: ["JP"],
        },
      },
      {
        title: {
          tmdbId: 1399,
          type: "tv",
          title: "权力的游戏",
          backdropPath: "/got-bd.jpg",
          overview: "维斯特洛大陆",
          originCountries: ["US"],
        },
        season: { id: "ts_got_s1", seasonNumber: 1, totalEpisodes: 10 },
        episodes: [{ episodeCode: "S01E03", obtained: true }],
      },
    );
    mockEnrichments.push({
      tmdbKind: "tv",
      tmdbId: 95479,
      seasonNumber: 0,
      titleData: { genres: ["奇幻", "动作"], runtimeMinutes: 24 },
    });
    mockProgressRows.push({
      accountId: "acct_default",
      mediaType: "tv",
      tmdbId: 1399,
      seasonNumber: 1,
      episodeNumber: 3,
      positionTicks: 1_200 * 10_000_000,
      durationTicks: 3_600 * 10_000_000,
      played: false,
      lastPlayedAt: "2026-11-30T10:00:00.000Z",
    });

    const data = await getCinemaLibraryData();

    const jjk = data.posterEntries.find((e) => e.tmdbId === 95479);
    expect(jjk?.genres).toEqual(["奇幻", "动作", "动画"]);
    expect(jjk?.runtimeMinutes).toBe(24);

    expect(data.posterEntries.some((e) => e.tmdbId === 1399)).toBe(true);
    expect(data.posterEntries.some((e) => e.tmdbId === 99999)).toBe(false);

    expect(data.continueWatching.map((c) => c.tmdbId)).toEqual([1399]);
    expect(data.continueWatching[0]?.isUpNext).toBe(false);
    expect(data.heroItems[0]?.tmdbId).toBe(1399);
    expect(data.heroItems.map((h) => h.tmdbId)).toEqual([1399, 95479]);
  });

  it("promotes finished series episodes to Up Next when a subsequent obtained episode exists (including cross-season) while never resurrecting older half-watched episodes when caught up", async () => {
    mockWall.push(
      {
        tmdbId: 95396,
        title: "人生切割术",
        year: 2022,
        type: "tv",
        posterPath: "/sev.jpg",
        seasonCount: 1,
        obtainedEpisodes: 6,
        totalAiredEpisodes: 6,
        totalEpisodes: 9,
        releaseDate: "2022-02-18",
        state: "partial",
        airing: true,
      },
      {
        tmdbId: 209867,
        title: "葬送的芙莉莲",
        year: 2023,
        type: "anime",
        posterPath: "/frieren.jpg",
        seasonCount: 2,
        obtainedEpisodes: 13,
        totalAiredEpisodes: 13,
        totalEpisodes: 24,
        releaseDate: "2023-09-29",
        state: "partial",
        airing: true,
      },
      {
        tmdbId: 1396,
        title: "绝命毒师",
        year: 2008,
        type: "tv",
        posterPath: "/bb.jpg",
        seasonCount: 1,
        obtainedEpisodes: 5,
        totalAiredEpisodes: 6,
        totalEpisodes: 7,
        releaseDate: "2008-01-20",
        state: "partial",
        airing: true,
      },
      {
        tmdbId: 693134,
        title: "沙丘 2",
        year: 2024,
        type: "movie",
        posterPath: "/dune2.jpg",
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2024-03-01",
        state: "complete",
        airing: false,
      },
    );

    mockStates.push(
      {
        title: { tmdbId: 95396, type: "tv", title: "人生切割术", backdropPath: "/sev-bd.jpg" },
        season: { id: "ts_sev_s1", seasonNumber: 1 },
        episodes: [
          { episodeCode: "S01E05", obtained: true },
          { episodeCode: "S01E06", obtained: true },
        ],
      },
      {
        title: { tmdbId: 209867, type: "anime", title: "葬送的芙莉莲", backdropPath: "/fr-bd.jpg" },
        season: { id: "ts_fr_s1", seasonNumber: 1, totalEpisodes: 12 },
        episodes: [{ episodeCode: "S01E12", obtained: true }],
      },
      {
        title: { tmdbId: 209867, type: "anime", title: "葬送的芙莉莲", backdropPath: "/fr-bd.jpg" },
        season: { id: "ts_fr_s2", seasonNumber: 2 },
        episodes: [{ episodeCode: "S02E01", obtained: true }],
      },
      {
        title: { tmdbId: 1396, type: "tv", title: "绝命毒师", backdropPath: "/bb-bd.jpg" },
        season: { id: "ts_bb_s1", seasonNumber: 1 },
        episodes: [
          { episodeCode: "S01E02", obtained: true },
          { episodeCode: "S01E05", obtained: true },
          { episodeCode: "S01E06", obtained: false }, // NOT obtained yet
        ],
      },
    );

    mockProgressRows.push(
      // Series 1: S01E05 finished -> S01E06 obtained -> Up Next!
      {
        accountId: "acct_default",
        mediaType: "tv",
        tmdbId: 95396,
        seasonNumber: 1,
        episodeNumber: 5,
        positionTicks: 0,
        durationTicks: 3_000 * 10_000_000,
        played: true,
        lastPlayedAt: "2026-12-03T12:00:00.000Z",
      },
      // Series 2: S01E12 finale finished -> S02E01 obtained -> Cross-season Up Next!
      {
        accountId: "acct_default",
        mediaType: "anime",
        tmdbId: 209867,
        seasonNumber: 1,
        episodeNumber: 12,
        positionTicks: 0,
        durationTicks: 1_440 * 10_000_000,
        played: true,
        lastPlayedAt: "2026-12-03T11:00:00.000Z",
      },
      // Series 3: S01E05 finished, S01E06 NOT obtained, older S01E02 half-watched -> MUST NOT resurrect S01E02 or promote S01E06!
      {
        accountId: "acct_default",
        mediaType: "tv",
        tmdbId: 1396,
        seasonNumber: 1,
        episodeNumber: 5,
        positionTicks: 0,
        durationTicks: 2_800 * 10_000_000,
        played: true,
        lastPlayedAt: "2026-12-03T10:00:00.000Z",
      },
      {
        accountId: "acct_default",
        mediaType: "tv",
        tmdbId: 1396,
        seasonNumber: 1,
        episodeNumber: 2,
        positionTicks: 900 * 10_000_000,
        durationTicks: 2_800 * 10_000_000,
        played: false,
        lastPlayedAt: "2026-12-01T10:00:00.000Z",
      },
      // Movie finished -> never promoted to Up Next
      {
        accountId: "acct_default",
        mediaType: "movie",
        tmdbId: 693134,
        seasonNumber: 1,
        episodeNumber: 1,
        positionTicks: 0,
        durationTicks: 9_600 * 10_000_000,
        played: true,
        lastPlayedAt: "2026-12-03T13:00:00.000Z",
      },
    );

    const data = await getCinemaLibraryData();

    expect(data.continueWatching.map((item) => item.tmdbId)).toEqual([95396, 209867]);
    expect(data.continueWatching[0]).toMatchObject({
      tmdbId: 95396,
      isUpNext: true,
      seasonNumber: 1,
      episodeNumber: 6,
      progressPercent: 0,
      subtitle: "人生切割术 · 第 1 季第 6 集",
      remainingLabel: "接着看第 6 集",
    });
    expect(data.continueWatching[1]).toMatchObject({
      tmdbId: 209867,
      isUpNext: true,
      seasonNumber: 2,
      episodeNumber: 1,
      progressPercent: 0,
      subtitle: "葬送的芙莉莲 · 第 2 季第 1 集",
      remainingLabel: "接着看第 1 集",
    });
  });

  it("caps continueWatching and recentlyAdded at 15 items and orders recentlyAdded by episode_copies.recordedAt + acquisition notifications", async () => {
    for (let i = 1; i <= 18; i += 1) {
      const id = 5000 + i;
      const day = String(i).padStart(2, "0");
      mockWall.push({
        tmdbId: id,
        title: `测试影片 ${i}`,
        year: 2024,
        type: "movie",
        posterPath: `/p-${id}.jpg`,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: `2024-01-${day}`,
        state: "complete",
        airing: false,
      });
      mockStates.push({
        title: { tmdbId: id, type: "movie", title: `测试影片 ${i}` },
        season: { id: `ts_${id}`, seasonNumber: 1 },
        episodes: [{ episodeCode: "S01E01", obtained: true }],
      });
      mockProgressRows.push({
        accountId: "acct_default",
        mediaType: "movie",
        tmdbId: id,
        seasonNumber: 1,
        episodeNumber: 1,
        positionTicks: 1_800 * 10_000_000,
        durationTicks: 7_200 * 10_000_000,
        played: false,
        lastPlayedAt: `2026-11-${day}T10:00:00.000Z`,
      });
      mockEpisodeCopies.push({
        trackedSeasonId: `ts_${id}`,
        episodeCode: "S01E01",
        storageId: "sto_1",
        fileIds: [`f_${id}`],
        sizeBytes: 1024,
        quality: "4K",
        runId: `run_${id}`,
        recordedAt: `2026-10-${day}T08:00:00.000Z`,
        fileStatus: "present",
      });
    }

    // Newer acquisition notification bumps item #2 (tmdbId 5002) to the very top of recentlyAdded!
    mockNotifications.push({
      id: "notif_bump_5002",
      workflowRunId: "run_bump",
      kind: "episode_replaced",
      title: "测试影片 2",
      body: "已替换片源",
      createdAt: "2026-12-03T09:00:00.000Z",
      report: {
        titleName: "测试影片 2",
        seasonLabel: null,
        status: "replaced",
        lines: [],
        newlyObtained: [],
        realMissing: [],
        tmdbId: 5002,
        mediaType: "movie",
      },
    });

    const data = await getCinemaLibraryData();

    expect(data.continueWatching).toHaveLength(15);
    expect(data.continueWatching[0]?.tmdbId).toBe(5018);
    expect(data.continueWatching[14]?.tmdbId).toBe(5004);

    expect(data.recentlyAdded).toHaveLength(15);
    expect(data.recentlyAdded?.[0]?.tmdbId).toBe(5002);
    expect(data.recentlyAdded?.[0]?.addedAt).toBe("2026-12-03T09:00:00.000Z");
    expect(data.recentlyAdded?.[1]?.tmdbId).toBe(5018);
  });
});
