import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildWallQueryUrl, filterAndSortLibraryPosters, libraryGenreOptions, parseWallQueryState } from "./library-wall";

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
  getCinemaLibraryData,
  isCinemaEntryPlayable,
  isSpaceAttentionNotice,
} from "./cinema-library";

describe("cinema-library availability & metadata", () => {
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

  it("filters 24 local posters by numeric genre, separately from shelf, origin and localized names", async () => {
    const variants = [
      ["movie", "JP", [16, 35], [18]], ["anime", "JP", [16, 10765], undefined],
      ["anime", "CN", undefined, [16]], ["anime", "US", [16, 18], undefined],
      ["tv", "KR", [], [16]], ["tv", "CN", undefined, undefined],
      ["movie", "US", [999999], undefined], ["tv", "GB", ["动画"], [18]],
    ] as const;
    for (let i = 0; i < 24; i++) {
      const [type, country, genres, genreIds] = variants[i % variants.length]!;
      const tmdbId = i + 1;
      const row = { type, tmdbId, title: `作品 ${i}`, year: 2000 + i, state: "complete", obtainedEpisodes: 1 };
      mockWall.push(row);
      mockStates.push({ title: { ...row, originCountries: [country], genres } });
      mockEnrichments.push({ tmdbKind: type === "movie" ? "movie" : "tv", tmdbId, seasonNumber: 0,
        titleData: { genres: ["动画"], genreIds } });
    }
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const { posterEntries: posters } = await getCinemaLibraryData();
      expect(posters).toHaveLength(24);
      const selected = parseWallQueryState("?genre=16&sort=year&state=complete");
      const animated = filterAndSortLibraryPosters(posters, selected);
      expect(animated).toHaveLength(12);
      expect(animated[0]?.year).toBe(2019);
      expect(filterAndSortLibraryPosters(posters, { ...selected, type: "movie" })).toHaveLength(3);
      const series = filterAndSortLibraryPosters(posters, { ...selected, type: "anime" });
      expect(series).toHaveLength(9);
      expect(series.filter(s => s.originCountries?.includes("JP"))).toHaveLength(3);
      expect(filterAndSortLibraryPosters(posters, { ...selected, state: "recent" }, posters.slice(0, 8))).toHaveLength(4);
      expect(posters.find(e => e.tmdbId === 5)?.genreIds).toEqual([]);
      expect(posters.find(e => e.tmdbId === 6)?.genreIds).toBeUndefined();
      expect(filterAndSortLibraryPosters(posters, { ...selected, genre: 999999 })).toHaveLength(3);
      expect(Object.fromEntries(libraryGenreOptions(posters))).toEqual({
        16: "动画", 18: "剧情", 35: "喜剧", 10765: "科幻奇幻", 999999: "题材 999999",
      });
      expect(Object.fromEntries(libraryGenreOptions([
        { ...posters[0]!, type: "movie", genreIds: [0, -1, 16, 888888] },
        { ...posters[1]!, type: "tv", genreIds: [16, 888888] },
      ]))).toEqual({ 16: "动画", 888888: "题材 888888" });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it("round trips genre links without changing playback, workspace, or fragments", () => {
    const url = buildWallQueryUrl("/?open=10&t=movie&w=local#x", parseWallQueryState("?genre=16"));
    expect(url).toBe("/?open=10&t=movie&w=local&genre=16#x");
    expect(buildWallQueryUrl(url, { ...parseWallQueryState(""), genre: null })).toBe("/?open=10&t=movie&w=local#x");
    for (const bad of ["0", "1.5", "-2", "16,35", "动画", "1e2", "9007199254740992"]) {
      expect(parseWallQueryState({ genre: bad }).genre).toBeUndefined();
    }
  });

  it("enriches anime via tv:<tmdbId> key and preserves playable in-progress series across the poster wall and Continue Watching while hiding unplayable brand-new in-progress titles from Poster Wall", async () => {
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
    expect(data.recentlyAdded?.map(item => item.tmdbId).sort()).toEqual([1399, 95479]);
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
