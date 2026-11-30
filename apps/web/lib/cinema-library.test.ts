import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockWall: Array<Record<string, unknown>> = [];
const mockInProgress: Array<Record<string, unknown>> = [];
const mockStates: Array<Record<string, unknown>> = [];
const mockProgressRows: Array<Record<string, unknown>> = [];
const mockEnrichments: Array<Record<string, unknown>> = [];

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
    listNotifications: async () => [],
    listTmdbEnrichments: async () => mockEnrichments,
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

describe("getCinemaLibraryData anime enrichment and playable in-progress preservation", () => {
  beforeEach(() => {
    mockWall.length = 0;
    mockInProgress.length = 0;
    mockStates.length = 0;
    mockProgressRows.length = 0;
    mockEnrichments.length = 0;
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

    // Anime picks up tv:<tmdbId> enrichment cleanly
    const jjk = data.posterEntries.find((e) => e.tmdbId === 95479);
    expect(jjk?.genres).toEqual(["奇幻", "动作", "动画"]);
    expect(jjk?.runtimeMinutes).toBe(24);

    // Already-playable in-progress series stays in posterEntries (Spaces/Calendar/Muse/Wall),
    // while unplayable brand-new in-progress items remain hidden from posterEntries!
    expect(data.posterEntries.some((e) => e.tmdbId === 1399)).toBe(true);
    expect(data.posterEntries.some((e) => e.tmdbId === 99999)).toBe(false);

    // Already-playable ongoing series with active run is NEVER dropped from Continue Watching or Hero!
    expect(data.continueWatching.map((c) => c.tmdbId)).toEqual([1399]);
    expect(data.heroItems[0]?.tmdbId).toBe(1399);
    expect(data.heroItems.map((h) => h.tmdbId)).toEqual([1399, 95479]);
  });
});
