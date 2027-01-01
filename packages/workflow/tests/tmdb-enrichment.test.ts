import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workflowPersistenceFixture } from "./workflow-fixtures.js";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  TmdbEnrichmentCoordinator,
  TmdbHttpError,
  TmdbMetadataProvider,
  TmdbNotFoundError,
  backfillTrackedTitleGenres,
  createSqliteWorkflowRepository,
  decodeTmdbEnrichmentRow,
  isTmdbEnrichmentFresh,
  mapTmdbSeriesStatusToEmby,
  warmLibraryTmdbEnrichment,
  type TmdbEpisodeEnrichment,
  type TmdbEnrichmentProviderLike,
} from "../src/index.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-tmdb-enrich-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("TmdbMetadataProvider cinema enrichment parsers", () => {
  it("parses movie details+credits, TV details+credits, and season episodes with safe image paths", async () => {
    const calls: string[] = [];
    const provider = new TmdbMetadataProvider({
      readToken: "test-token",
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes("/movie/550?")) {
          return {
            id: 550,
            overview: "一位失眠的上班族遇到肥皂商。",
            tagline: "第一条规则是你不要谈论搏击俱乐部",
            vote_average: 8.436,
            runtime: 139,
            release_date: "1999-10-15",
            status: "Released",
            genres: [
              { id: 18, name: "剧情" },
              { id: 53, name: "惊悚" },
              { id: 18, name: "剧情" },
            ],
            production_companies: [{ id: 1, name: "Fox 2000 Pictures" }],
            credits: {
              crew: [
                { id: 7467, name: "大卫·芬奇", job: "Director", profile_path: "/tpEczFclQZeKAiCeKZZ0adRvtfz.jpg" },
                { id: 7468, name: "吉姆·乌尔斯", job: "Screenplay", profile_path: "https://evil.test/xss.jpg" },
              ],
              cast: [
                { id: 287, name: "布拉德·皮特", character: "Tyler Durden", order: 1, profile_path: "/pitt.jpg" },
                { id: 819, name: "爱德华·诺顿", character: "Narrator", order: 0, profile_path: "/norton.jpg" },
              ],
            },
          };
        }
        if (url.includes("/tv/1396?")) {
          return {
            id: 1396,
            overview: "高中化学老师制毒的故事。",
            tagline: "All Hail the King",
            vote_average: 8.91,
            episode_run_time: [47],
            first_air_date: "2008-01-20",
            status: "Ended",
            genres: [{ id: 18, name: "剧情" }, { id: 80, name: "犯罪" }],
            networks: [{ id: 174, name: "AMC" }],
            production_companies: [{ id: 2, name: "Sony Pictures" }],
            last_episode_to_air: { season_number: 5, episode_number: 16, air_date: "2013-09-29" },
            seasons: [{ season_number: 0, episode_count: 4 }, { season_number: 1, episode_count: 7 },
              { season_number: 5, episode_count: 16 }],
            created_by: [{ id: 66633, name: "文斯·吉里根", profile_path: "/vince.jpg" }],
            credits: {
              cast: [{ id: 17419, name: "布莱恩·科兰斯顿", character: "Walter White", order: 0, profile_path: "/ww.jpg" }],
              crew: [],
            },
          };
        }
        if (url.includes("/tv/1396/season/1?")) {
          return {
            season_number: 1,
            name: "第 1 季",
            overview: "沃尔特得知自己罹患绝症。",
            air_date: "2008-01-20",
            poster_path: "/s1poster.jpg",
            episodes: [
              {
                episode_number: 2,
                name: "木已成舟",
                overview: "清理残局。",
                air_date: "2008-01-27",
                runtime: 48,
                still_path: "/ep2still.jpg",
                vote_average: 8.21,
              },
              {
                episode_number: 1,
                name: "向导",
                overview: "一切的开始。",
                air_date: "2008-01-20",
                runtime: 59,
                still_path: "/ep1still.jpg",
                vote_average: 8.34,
              },
            ],
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const movie = await provider.getMovieEnrichment(550);
    expect(movie.voteAverage).toBe(8.4);
    expect(movie.runtimeMinutes).toBe(139);
    expect(movie.tagline).toContain("第一条规则");
    expect(movie.genres).toEqual(["剧情", "惊悚"]);
    expect(movie.studios).toEqual(["Fox 2000 Pictures"]);
    expect(movie.people.map((p) => `${p.type}:${p.name}:${p.profilePath}`)).toEqual([
      "Director:大卫·芬奇:/tpEczFclQZeKAiCeKZZ0adRvtfz.jpg",
      "Writer:吉姆·乌尔斯:null", // rejected non-TMDB URL
      "Actor:爱德华·诺顿:/norton.jpg", // sorted by order=0 before order=1
      "Actor:布拉德·皮特:/pitt.jpg",
    ]);

    const tv = await provider.getTvEnrichment(1396);
    expect(tv.seasonSummaries).toEqual([
      { seasonNumber: 1, totalEpisodes: 7, latestAiredEpisode: 7, broadcastStatus: "ended" },
      { seasonNumber: 5, totalEpisodes: 16, latestAiredEpisode: 16, broadcastStatus: "ended" },
    ]);
    expect(tv.lastEpisodeToAir).toEqual({seasonNumber: 5, episodeNumber: 16, airDate: "2013-09-29"});
    expect(tv.studios).toEqual(["AMC"]); // networks preferred over production_companies for TV
    expect(tv.status).toBe("Ended");
    expect(mapTmdbSeriesStatusToEmby(tv.status)).toBe("Ended");
    expect(mapTmdbSeriesStatusToEmby("Returning Series")).toBe("Continuing");

    const season = await provider.getTvSeasonEnrichment(1396, 1);
    expect(season.posterPath).toBe("/s1poster.jpg");
    expect(season.episodes.map((e) => `${e.episodeNumber}:${e.name}:${e.stillPath}:${e.runtimeMinutes}`)).toEqual([
      "1:向导:/ep1still.jpg:59",
      "2:木已成舟:/ep2still.jpg:48",
    ]);
    expect(calls).toHaveLength(3);
  });
});

describe("tmdb_enrichment_cache persistence, coordinator coalescing, and progressive library warming", () => {
  it("does not publish a late fetch after the owning partition has been removed", async () => {
    const owner = new AbortController();
    const coordinator = new TmdbEnrichmentCoordinator(owner.signal);
    const repository = new InMemoryWorkflowRepository();
    const target = { tmdbKind: "tv" as const, tmdbId: 7, seasonNumber: 0 };
    let release!: () => void;
    const fetch = vi.fn(async (_id: number, _options?: { signal?: AbortSignal }) => {
      await new Promise<void>(resolve => { release = resolve; });
      return { studios: [], people: [], genres: ["history"] };
    });
    const getProvider = async () => ({ getTvEnrichment: fetch, getMovieEnrichment: vi.fn(), getTvSeasonEnrichment: vi.fn() });
    const job = coordinator.ensureOne({ target, repository, getProvider });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    owner.abort();
    release();
    expect(await job).toBeNull();
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(await repository.getTmdbEnrichment(target)).toBeNull();
  });
  it("persists and batch-queries enrichment records cleanly in both InMemory and SQLite repositories", async () => {
    const tmpDir = await makeTempDir();
    const sqliteRepo = createSqliteWorkflowRepository({ path: path.join(tmpDir, "enrich.db") });
    for (const repo of [new InMemoryWorkflowRepository(), sqliteRepo]) {
      await repo.upsertTmdbEnrichment!({
        tmdbKind: "movie",
        tmdbId: 550,
        seasonNumber: 0,
        titleData: {
          voteAverage: 8.4,
          runtimeMinutes: 139,
          genres: ["剧情"],
          studios: ["Fox"],
          people: [{ id: 819, name: "爱德华·诺顿", role: "Narrator", type: "Actor", profilePath: "/n.jpg" }],
        },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      });
      await repo.upsertTmdbEnrichment!({
        tmdbKind: "tv",
        tmdbId: 1396,
        seasonNumber: 1,
        seasonData: {
          seasonNumber: 1,
          name: "第 1 季",
          overview: "简介",
          airDate: "2008-01-20",
          posterPath: "/s1.jpg",
          episodes: [
            { episodeNumber: 1, name: "向导", overview: "首集", airDate: "2008-01-20", runtimeMinutes: 59, stillPath: "/e1.jpg", voteAverage: 8.3 },
          ],
        },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      });

      const one = await repo.getTmdbEnrichment!({ tmdbKind: "movie", tmdbId: 550, seasonNumber: 0 });
      expect(one?.titleData?.runtimeMinutes).toBe(139);
      const batch = await repo.listTmdbEnrichments!([
        { tmdbKind: "movie", tmdbId: 550 },
        { tmdbKind: "tv", tmdbId: 1396 },
      ]);
      expect(batch).toHaveLength(2);
      expect(batch.find((r) => r.tmdbKind === "tv")?.seasonData?.episodes[0]?.stillPath).toBe("/e1.jpg");

      const metas = await repo.listTmdbEnrichmentMeta!([
        { tmdbKind: "movie", tmdbId: 550 },
        { tmdbKind: "tv", tmdbId: 1396 },
      ]);
      expect(metas).toHaveLength(2);
      expect(metas.every((m) => typeof m.fetchedAt === "string")).toBe(true);
    }

    // Strict decoder rejects corrupt DB rows cleanly without throwing downstream.
    expect(decodeTmdbEnrichmentRow({
      tmdbKind: "tv", tmdbId: 1396, seasonNumber: 0, fetchedAt: "2026-11-29T00:00:00.000Z",
      payload: { genres: [], studios: [], people: [], seasonSummaries: [
        { seasonNumber: 1, totalEpisodes: 7, latestAiredEpisode: 7, broadcastStatus: "invalid" },
      ] },
    })).toBeNull();
    expect(
      decodeTmdbEnrichmentRow({
        tmdbKind: "tv",
        tmdbId: 1396,
        seasonNumber: 1,
        payload: { seasonNumber: 1, name: "S1", overview: "", airDate: null, posterPath: null, episodes: null },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      decodeTmdbEnrichmentRow({
        tmdbKind: "movie",
        tmdbId: 550,
        seasonNumber: 0,
        payload: { genres: "not-an-array" },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      decodeTmdbEnrichmentRow({
        tmdbKind: "movie",
        tmdbId: 550,
        seasonNumber: 0,
        payload: { genres: [], studios: [], people: [], status: 123 },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      decodeTmdbEnrichmentRow({
        tmdbKind: "tv",
        tmdbId: 1396,
        seasonNumber: 2,
        payload: { seasonNumber: 1, name: "Wrong season", overview: "", airDate: null, posterPath: null, episodes: [] },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).toBeNull();

    // Write validation rejects fractional keys and mismatched season keys.
    const memRepo = new InMemoryWorkflowRepository();
    await expect(
      memRepo.upsertTmdbEnrichment({
        tmdbKind: "movie",
        tmdbId: 550.5,
        seasonNumber: 0,
        titleData: { genres: [], studios: [], people: [] },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).rejects.toThrow(/INVALID_TMDB_ENRICHMENT_KEY/);
    await expect(
      memRepo.upsertTmdbEnrichment({
        tmdbKind: "tv",
        tmdbId: 1396,
        seasonNumber: 2,
        seasonData: { seasonNumber: 1, name: "Mismatch", overview: "", airDate: null, posterPath: null, episodes: [] },
        fetchedAt: "2026-11-29T00:00:00.000Z",
      }),
    ).rejects.toThrow(/INVALID_TMDB_ENRICHMENT_PAYLOAD/);

    // SQLite metadata projection tolerates malformed JSON AND excludes corrupt `{}` / non-string status rows so the warmer repairs them.
    const rawDb = (sqliteRepo as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    rawDb
      .prepare(
        "INSERT OR REPLACE INTO tmdb_enrichment_cache (tmdb_kind, tmdb_id, season_number, payload, fetched_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("movie", 777, 0, "{}", "2026-11-29T00:00:00.000Z");
    rawDb
      .prepare(
        "INSERT OR REPLACE INTO tmdb_enrichment_cache (tmdb_kind, tmdb_id, season_number, payload, fetched_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("movie", 778, 0, "{not-valid-json", "2026-11-29T00:00:00.000Z");
    rawDb
      .prepare(
        "INSERT OR REPLACE INTO tmdb_enrichment_cache (tmdb_kind, tmdb_id, season_number, payload, fetched_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("movie", 779, 0, JSON.stringify({ genres: [], studios: [], people: [], status: 123 }), "2026-11-29T00:00:00.000Z");
    const metasWithCorrupt = await sqliteRepo.listTmdbEnrichmentMeta([
      { tmdbKind: "movie", tmdbId: 777 },
      { tmdbKind: "movie", tmdbId: 778 },
      { tmdbKind: "movie", tmdbId: 779 },
    ]);
    expect(metasWithCorrupt).toEqual([]);

    // Non-ISO locale date strings are rejected consistently on both decode and write.
    expect(
      decodeTmdbEnrichmentRow({
        tmdbKind: "movie",
        tmdbId: 550,
        seasonNumber: 0,
        payload: { genres: [], studios: [], people: [] },
        fetchedAt: "12/01/2026",
      }),
    ).toBeNull();
    await expect(
      memRepo.upsertTmdbEnrichment({
        tmdbKind: "movie",
        tmdbId: 550,
        seasonNumber: 0,
        titleData: { genres: [], studios: [], people: [] },
        fetchedAt: "12/01/2026",
      }),
    ).rejects.toThrow(/INVALID_TMDB_ENRICHMENT_PAYLOAD/);
  });

  it("coalesces concurrent single-flight requests, enforces negative cooldown on 404, and warms library within maxFetches", async () => {
    const repo = new InMemoryWorkflowRepository();
    const coordinator = new TmdbEnrichmentCoordinator();
    let movieCalls = 0;
    let notFoundCalls = 0;

    const fakeProvider: TmdbEnrichmentProviderLike = {
      getMovieEnrichment: async (id) => {
        if (id === 999999) {
          notFoundCalls += 1;
          throw new TmdbNotFoundError("not found");
        }
        movieCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { voteAverage: 8.5, runtimeMinutes: 120, genres: ["科幻"], studios: ["Warner"], people: [] };
      },
      getTvEnrichment: async () => ({
        voteAverage: 8.8,
        runtimeMinutes: 45,
        status: "Returning Series",
        genres: ["剧情"],
        studios: ["HBO"],
        people: [],
      }),
      getTvSeasonEnrichment: async (_id, seasonNumber) => ({
        seasonNumber,
        name: `第 ${seasonNumber} 季`,
        overview: "季简介",
        airDate: "2026-01-01",
        posterPath: `/s${seasonNumber}.jpg`,
        episodes: [],
      }),
    };

    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    // 1. Concurrent ensureOne calls coalesce to ONE single TMDB request.
    const [r1, r2, r3] = await Promise.all([
      coordinator.ensureOne({
        repository: repo,
        getProvider: async () => fakeProvider,
        target: { tmdbKind: "movie", tmdbId: 550, seasonNumber: 0 },
        nowMs,
      }),
      coordinator.ensureOne({
        repository: repo,
        getProvider: async () => fakeProvider,
        target: { tmdbKind: "movie", tmdbId: 550, seasonNumber: 0 },
        nowMs,
      }),
      coordinator.ensureOne({
        repository: repo,
        getProvider: async () => fakeProvider,
        target: { tmdbKind: "movie", tmdbId: 550, seasonNumber: 0 },
        nowMs,
      }),
    ]);
    expect(movieCalls).toBe(1);
    expect(r1?.titleData?.runtimeMinutes).toBe(120);
    expect(r2?.titleData?.runtimeMinutes).toBe(120);
    expect(r3?.titleData?.runtimeMinutes).toBe(120);
    expect(isTmdbEnrichmentFresh(r1!, nowMs + 1000)).toBe(true);

    // 2. 404 enters negative cooldown so repeated requests don't hammer TMDB.
    await coordinator.ensureOne({
      repository: repo,
      getProvider: async () => fakeProvider,
      target: { tmdbKind: "movie", tmdbId: 999999, seasonNumber: 0 },
      nowMs,
    });
    await coordinator.ensureOne({
      repository: repo,
      getProvider: async () => fakeProvider,
      target: { tmdbKind: "movie", tmdbId: 999999, seasonNumber: 0 },
      nowMs: nowMs + 60_000,
    });
    expect(notFoundCalls).toBe(1);

    // 3. warmLibraryTmdbEnrichment respects maxFetches and skips already-fresh targets.
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_1",
      title: {
        id: "tmdb_movie_550",
        tmdbId: 550,
        type: "movie",
        title: "Fight Club",
        originalTitle: "Fight Club",
        year: 1999,
        aliases: [],
      },
      season: {
        id: "tmdb_movie_550_movie",
        mediaTitleId: "tmdb_movie_550",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "d1",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "r1",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_movie_550_movie",
        startedAt: "2026-11-29T00:00:00.000Z",
        finishedAt: "2026-11-29T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_1",
      title: {
        id: "tmdb_tv_1396",
        tmdbId: 1396,
        type: "tv",
        title: "绝命毒师",
        originalTitle: "Breaking Bad",
        year: 2008,
        aliases: [],
      },
      season: {
        id: "tmdb_tv_1396_s1",
        mediaTitleId: "tmdb_tv_1396",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "d2",
        totalEpisodes: 7,
        latestAiredEpisode: 7,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "r2",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_tv_1396_s1",
        startedAt: "2026-11-29T00:00:00.000Z",
        finishedAt: "2026-11-29T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const warm1 = await warmLibraryTmdbEnrichment({
      repository: repo,
      getProvider: async () => fakeProvider,
      coordinator,
      maxFetches: 1,
      nowMs,
    });
    expect(warm1.checkedTargets).toBe(3); // movie:550:0 (fresh), tv:1396:0 (missing), tv:1396:1 (missing)
    expect(warm1.fetched).toBe(1);
    expect(warm1.hasMore).toBe(true);

    const warm2 = await warmLibraryTmdbEnrichment({
      repository: repo,
      getProvider: async () => fakeProvider,
      coordinator,
      maxFetches: 5,
      nowMs,
    });
    expect(warm2.fetched).toBe(1); // remaining tv:1396:1 fetched; all 3 now fresh
    expect(warm2.hasMore).toBe(false);
    expect(await repo.getTmdbEnrichment({ tmdbKind: "tv", tmdbId: 1396, seasonNumber: 1 })).not.toBeNull();

    // 4. Hung TMDB target is deferred after timeout so the next pass warms healthy targets behind it.
    const stalledRepo = new InMemoryWorkflowRepository();
    const stalledCoord = new TmdbEnrichmentCoordinator();
    for (const [id, title] of [[999, "A_Stalled"], [1000, "Z_Healthy"]] as const) {
      await stalledRepo.saveWorkflowRunSnapshot({
        accountId: DEFAULT_ACCOUNT_ID,
        connectedStorageId: "cs_1",
        title: {
          id: `tmdb_movie_${id}`,
          tmdbId: id,
          type: "movie",
          title,
          originalTitle: title,
          year: 2026,
          aliases: [],
        },
        season: {
          id: `tmdb_movie_${id}_movie`,
          mediaTitleId: `tmdb_movie_${id}`,
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: `d_${id}`,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "manual",
        },
        workflowRun: {
          id: `r_${id}`,
          kind: "movie_init",
          status: "succeeded",
          trackedSeasonId: `tmdb_movie_${id}_movie`,
          startedAt: "2026-11-29T00:00:00.000Z",
          finishedAt: "2026-11-29T00:01:00.000Z",
          auditEvents: [],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }
    const mixedProvider: TmdbEnrichmentProviderLike = {
      getMovieEnrichment: (id) =>
        id === 999
          ? new Promise(() => undefined)
          : Promise.resolve({ voteAverage: 7.9, runtimeMinutes: 105, genres: ["动作"], studios: ["A24"], people: [] }),
      getTvEnrichment: () => new Promise(() => undefined),
      getTvSeasonEnrichment: () => new Promise(() => undefined),
    };
    const t0 = Date.now();
    const pass1 = await warmLibraryTmdbEnrichment({
      repository: stalledRepo,
      coordinator: stalledCoord,
      getProvider: async () => mixedProvider,
      budgetMs: 50,
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(pass1.fetched).toBe(0);
    expect(pass1.failed).toBe(1);
    expect(pass1.hasMore).toBe(true);

    // Pass 2 skips the deferred hung target (999) and immediately warms healthy target (1000)!
    const pass2 = await warmLibraryTmdbEnrichment({
      repository: stalledRepo,
      coordinator: stalledCoord,
      getProvider: async () => mixedProvider,
      budgetMs: 500,
    });
    expect(pass2.fetched).toBe(1);
    expect((await stalledRepo.getTmdbEnrichment({ tmdbKind: "movie", tmdbId: 1000, seasonNumber: 0 }))?.titleData?.runtimeMinutes).toBe(105);
  });

  it("gives completed/ended TV seasons a 60-day TTL instead of re-fetching every 24h", async () => {
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Old settled season (episodes aired years ago) stays fresh at 10 days automatically.
    expect(
      isTmdbEnrichmentFresh(
        {
          tmdbKind: "tv",
          tmdbId: 1396,
          seasonNumber: 1,
          seasonData: {
            seasonNumber: 1,
            name: "Season 1",
            overview: "",
            airDate: "2008-01-20",
            posterPath: null,
            episodes: [
              { episodeNumber: 1, name: "Pilot", overview: "", airDate: "2008-01-20", runtimeMinutes: 58, stillPath: null, voteAverage: 8.5 },
            ],
          },
          fetchedAt: tenDaysAgo,
        },
        nowMs,
      ),
    ).toBe(true);

    // 2. Actively airing season refreshes after 72h; concrete future/recent episode air dates override seasonSettled=true!
    const airingSeasonMeta = {
      tmdbKind: "tv" as const,
      tmdbId: 9999,
      seasonNumber: 1,
      fetchedAt: tenDaysAgo,
    };
    expect(isTmdbEnrichmentFresh(airingSeasonMeta, nowMs)).toBe(false);
    expect(isTmdbEnrichmentFresh(airingSeasonMeta, nowMs, { seasonSettled: true })).toBe(true);
    expect(
      isTmdbEnrichmentFresh(
        {
          tmdbKind: "tv",
          tmdbId: 9999,
          seasonNumber: 1,
          seasonData: {
            seasonNumber: 1,
            name: "Season 1",
            overview: "",
            airDate: "2026-11-01",
            posterPath: null,
            episodes: [
              { episodeNumber: 1, name: "Ep1", overview: "", airDate: "2026-12-05", runtimeMinutes: 45, stillPath: null, voteAverage: null },
            ],
          },
          fetchedAt: tenDaysAgo,
        },
        nowMs,
        { seasonSettled: true },
      ),
    ).toBe(false);

    // 3. warmLibraryTmdbEnrichment skips a 10-day-old completed tracked season (0 TMDB calls!).
    const repo = new InMemoryWorkflowRepository();
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_1",
      title: {
        id: "tmdb_tv_1396",
        tmdbId: 1396,
        type: "tv",
        title: "绝命毒师",
        originalTitle: "Breaking Bad",
        year: 2008,
        aliases: [],
      },
      season: {
        id: "tmdb_tv_1396_s1",
        mediaTitleId: "tmdb_tv_1396",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "d2",
        totalEpisodes: 7,
        latestAiredEpisode: 7,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "r2",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_tv_1396_s1",
        startedAt: tenDaysAgo,
        finishedAt: tenDaysAgo,
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: 1396,
      seasonNumber: 0,
      titleData: { status: "Ended", genres: ["剧情"], studios: ["AMC"], people: [] },
      fetchedAt: tenDaysAgo,
    });
    await repo.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: 1396,
      seasonNumber: 1,
      seasonData: { seasonNumber: 1, name: "第 1 季", overview: "", airDate: "2008-01-20", posterPath: null, episodes: [] },
      fetchedAt: tenDaysAgo,
    });

    let calls = 0;
    const res = await warmLibraryTmdbEnrichment({
      repository: repo,
      nowMs,
      getProvider: async () => ({
        getMovieEnrichment: async () => { calls += 1; return { genres: [], studios: [], people: [] }; },
        getTvEnrichment: async () => { calls += 1; return { genres: [], studios: [], people: [] }; },
        getTvSeasonEnrichment: async () => { calls += 1; return { seasonNumber: 1, name: "", overview: "", airDate: null, posterPath: null, episodes: [] }; },
      }),
    });
    expect(calls).toBe(0);
    expect(res.fetched).toBe(0);
    expect(res.hasMore).toBe(false);

    // 4. Snapshot fetched while actively airing MUST NOT self-promote to 60-day TTL after 35 offline days!
    const fetchedWhileAiring = "2026-10-20T12:00:00.000Z";
    const thirtyFiveDaysLater = Date.parse("2026-11-24T12:00:00.000Z");
    expect(
      isTmdbEnrichmentFresh(
        {
          tmdbKind: "tv",
          tmdbId: 5555,
          seasonNumber: 1,
          seasonData: {
            seasonNumber: 1,
            name: "Season 1",
            overview: "",
            airDate: "2026-10-01",
            posterPath: null,
            episodes: [
              // Last known episode aired only 2 days before fetchedAt -> season was still airing when snapshotted.
              { episodeNumber: 3, name: "Ep 3", overview: "", airDate: "2026-10-18", runtimeMinutes: 45, stillPath: null, voteAverage: null },
            ],
          },
          fetchedAt: fetchedWhileAiring,
        },
        thirtyFiveDaysLater,
      ),
    ).toBe(false);

    // 5. warmLibraryTmdbEnrichment reconciles full seasonData in the 72h-60d band:
    //    a completed-tracked season whose cached episodes are STILL actively airing IS refreshed!
    await repo.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: 1396,
      seasonNumber: 1,
      seasonData: {
        seasonNumber: 1,
        name: "第 1 季",
        overview: "",
        airDate: "2026-11-01",
        posterPath: null,
        episodes: [
          { episodeNumber: 1, name: "Ep 1", overview: "", airDate: "2026-12-05", runtimeMinutes: 45, stillPath: null, voteAverage: null },
        ],
      },
      fetchedAt: tenDaysAgo,
    });
    let seasonRefreshCalls = 0;
    const res2 = await warmLibraryTmdbEnrichment({
      repository: repo,
      nowMs,
      getProvider: async () => ({
        getMovieEnrichment: async () => ({ genres: [], studios: [], people: [] }),
        getTvEnrichment: async () => ({ genres: [], studios: [], people: [] }),
        getTvSeasonEnrichment: async () => {
          seasonRefreshCalls += 1;
          return { seasonNumber: 1, name: "第 1 季", overview: "", airDate: "2026-11-01", posterPath: null, episodes: [] };
        },
      }),
    });
    expect(seasonRefreshCalls).toBe(1);
    expect(res2.fetched).toBe(1);
  });
});

it("P4.5 refreshes missing stills and default episode names after two hours, retaining the cache on timeout", async () => {
  const repository = new InMemoryWorkflowRepository();
  const target = { tmdbKind: "tv" as const, tmdbId: 42, seasonNumber: 1 };
  const fetchedAt = "2026-12-30T00:00:00Z", due = Date.parse(fetchedAt) + 7_200_000;
  const episode: TmdbEpisodeEnrichment = { episodeNumber: 32, name: "重逢", overview: "", airDate: "2026-12-30",
    stillPath: "/new.jpg", runtimeMinutes: 45, voteAverage: null };
  const season = { name: "", overview: "", airDate: null, posterPath: null, seasonNumber: 1 };
  const record = (change: Partial<typeof episode>) => ({ ...target, fetchedAt, seasonData: { ...season, episodes: [{ ...episode, ...change }] } });
  for (const change of [{ name: "第 32 集" }, { name: "Episode 32" }, { stillPath: null }, { name: "", airDate: "2027-01-02" }]) {
    expect(isTmdbEnrichmentFresh(record(change), due - 1)).toBe(true);
    expect(isTmdbEnrichmentFresh(record(change), due, { seasonSettled: true })).toBe(false);
  }
  expect(isTmdbEnrichmentFresh(record({}), due)).toBe(true);
  expect(isTmdbEnrichmentFresh(record({}), due, { activeSchedule: true })).toBe(false);
  expect(isTmdbEnrichmentFresh(record({ airDate: "2020-01-01", stillPath: null }), due)).toBe(true);
  await repository.upsertTmdbEnrichment(record({ stillPath: null }));
  const getTvSeasonEnrichment = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(record({}).seasonData);
  const getProvider = async () => ({ getTvSeasonEnrichment, getTvEnrichment: vi.fn(), getMovieEnrichment: vi.fn() });
  const coordinator = new TmdbEnrichmentCoordinator();
  const read = (nowMs: number) => coordinator.ensureOne({ repository, target, getProvider, nowMs });
  expect((await read(due))?.fetchedAt).toBe(fetchedAt);
  expect((await read(due + 300_001))?.seasonData?.episodes[0]?.stillPath).toBe("/new.jpg");
  expect(getTvSeasonEnrichment).toHaveBeenCalledTimes(2);

  // A recently completed season still needs its missing stills. Exercise
  // the lightweight warm-pass scan as well as the direct cache read above.
  const base = workflowPersistenceFixture();
  await repository.saveWorkflowRunSnapshot({ ...base, title: { ...base.title, tmdbId: target.tmdbId },
    season: { ...base.season, status: "completed" } });
  await repository.upsertTmdbEnrichment({ ...target, seasonNumber: 0, fetchedAt,
    titleData: { status: "Ended", people: [], genres: [], studios: [] } });
  await repository.upsertTmdbEnrichment(record({ name: "第 32 集" }));
  expect((await warmLibraryTmdbEnrichment({ repository, getProvider, nowMs: due })).fetched).toBe(1);
  expect((await repository.getTmdbEnrichment(target))?.seasonData?.episodes[0]?.name).toBe("重逢");
});

it("retains a changed or withdrawn release date across warm passes without adding phantom episodes",async()=>{
  const repo=new InMemoryWorkflowRepository();
  const target={tmdbKind:"tv" as const,tmdbId:55,seasonNumber:1,activeSchedule:true};
  const coordinator=new TmdbEnrichmentCoordinator();
  const start=Date.parse("2026-12-12T00:00:00Z"), day=86_400_000;
  const airDate="2026-12-13";
  const initial=[1,2].map(episodeNumber=>({episodeNumber,name:"",overview:"",airDate,runtimeMinutes:24,stillPath:null,voteAverage:null}));
  const getTvSeasonEnrichment=vi.fn(async()=>({seasonNumber:1,name:"",overview:"",airDate,posterPath:null,episodes:initial}));
  const read=(nowMs:number)=>coordinator.ensureOne({repository:repo,target,nowMs,getProvider:async()=>({
    getTvSeasonEnrichment,getTvEnrichment:vi.fn(),getMovieEnrichment:vi.fn(),
  })});
  await read(start);
  getTvSeasonEnrichment.mockResolvedValue({seasonNumber:1,name:"",overview:"",airDate,posterPath:null,
    episodes:[{...initial[0]!,airDate:"2026-12-16"}]});
  await read(start+7_200_000-1);
  expect(getTvSeasonEnrichment).toHaveBeenCalledTimes(1);
  for(const offset of [1,2]) {
    const result=await read(start+day*offset);
    expect(result?.seasonData?.episodes).toHaveLength(1);
    expect(result?.seasonData?.priorAirDates).toEqual([{episodeNumber:1,airDate},{episodeNumber:2,airDate}]);
  }
  expect((await read(start+day*10))?.seasonData?.priorAirDates).toBeUndefined();
});

it("refreshes a legacy active title once even when its 72-hour snapshot is fresh, retaining an explicit no-broadcast result", async () => {
  const now = Date.parse("2026-12-14T11:00:00Z");
  const folder = await mkdtemp(path.join(os.tmpdir(), "airing-proof-"));
  const fileRepo = createSqliteWorkflowRepository({ path: path.join(folder, "airing.db") });
  try {
    for (const repo of [new InMemoryWorkflowRepository(), fileRepo]) {
      const key = { tmdbKind: "tv" as const, tmdbId: 283938, seasonNumber: 0 as const };
      const target = { ...key, activeSchedule: true };
      const legacy = { genres: [], studios: [], people: [], status: "Returning Series" };
      const fetchedAt = new Date(now - 60_000).toISOString();
      await repo.upsertTmdbEnrichment!({ ...key, titleData: legacy, fetchedAt });
      const original = (await repo.listTmdbEnrichmentMeta!([key]))[0]!;
      expect(isTmdbEnrichmentFresh(original, now)).toBe(true);
      expect(isTmdbEnrichmentFresh(original, now, target)).toBe(false);
      const fetchTitle = vi.fn(async () => legacy);
      const coordinator = new TmdbEnrichmentCoordinator();
      for (const nowMs of [now, now + 2000]) {
        const row = await coordinator.ensureOne({ repository: repo, target, nowMs, getProvider: async () => ({
          getMovieEnrichment: vi.fn(), getTvEnrichment: fetchTitle, getTvSeasonEnrichment: vi.fn(),
        }) });
        expect(row?.titleData?.lastEpisodeToAir).toBeNull();
        expect(isTmdbEnrichmentFresh((await repo.listTmdbEnrichmentMeta!([key]))[0]!,nowMs,target)).toBe(true);
      }
      expect(fetchTitle).toHaveBeenCalledTimes(1);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it("decouples backfill abort signals from shared in-flight interactive requests without cooling down the target", async () => {
  const repo = new InMemoryWorkflowRepository();
  const coordinator = new TmdbEnrichmentCoordinator();
  const target = { tmdbKind: "movie" as const, tmdbId: 777, seasonNumber: 0 as const };
  let resolveFetch!: (value: { genres: string[]; genreIds: number[]; studios: string[]; people: [] }) => void;
  const getMovieEnrichment = vi.fn(() => new Promise<{ genres: string[]; genreIds: number[]; studios: string[]; people: [] }>((resolve) => {
    resolveFetch = resolve;
  }));
  const getProvider = async (): Promise<TmdbEnrichmentProviderLike> => ({
    getMovieEnrichment,
    getTvEnrichment: vi.fn(),
    getTvSeasonEnrichment: vi.fn(),
  });
  const ac = new AbortController();
  const backfillPromise = coordinator.ensureOne({
    repository: repo, getProvider, target, requireGenreIds: true, signal: ac.signal, nowMs: 1000,
  });
  // Let backfill start the shared in-flight fetch before the interactive caller joins.
  await Promise.resolve();
  await Promise.resolve();
  const interactivePromise = coordinator.ensureOne({
    repository: repo, getProvider, target, nowMs: 1000,
  });
  ac.abort();
  expect(await backfillPromise).toBeNull();
  expect(coordinator.isInCooldown(target, 1000)).toBe(false);

  resolveFetch({ genres: ["动画"], genreIds: [16], studios: [], people: [] });
  const interactive = await interactivePromise;
  expect(interactive?.titleData?.genreIds).toEqual([16]);
  expect((await repo.getTmdbEnrichment(target))?.titleData?.genreIds).toEqual([16]);
  expect(getMovieEnrichment).toHaveBeenCalledTimes(1);
  expect(coordinator.isInCooldown(target, 1000)).toBe(false);
});

it("reports hasMore=false in backfillTrackedTitleGenres when remaining targets are in cooldown or no provider exists", async () => {
  const folder = await makeTempDir();
  const repo = createSqliteWorkflowRepository({ path: path.join(folder, "backfill-hasmore.db") });
  const accountId = DEFAULT_ACCOUNT_ID;
  await repo.saveWorkflowRunSnapshot({
    accountId,
    title: { id: "tmdb_movie_10", tmdbId: 10, type: "movie", title: "A", originalTitle: "A", year: 2025, aliases: [] },
    season: { id: "tmdb_movie_10_s1", mediaTitleId: "tmdb_movie_10", seasonNumber: 1, status: "completed", qualityPreference: "4K", storageDirectoryId: "d", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" },
    workflowRun: { id: "run_10", trackedSeasonId: "tmdb_movie_10_s1", kind: "movie_init", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", auditEvents: [] },
    episodes: [], resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
  });
  const coordinator = new TmdbEnrichmentCoordinator();
  const nowMs = Date.parse("2026-12-20T00:00:00Z");

  // No provider configured -> hasMore must be false so the worker does not spin every 2 minutes.
  expect(await backfillTrackedTitleGenres({
    repository: repo, accountId, coordinator, nowMs, getProvider: async () => null,
  })).toEqual({ filled: 0, attempted: 0, hasMore: false });

  // Single target in cooldown -> hasMore must be false.
  coordinator.deferTarget({ tmdbKind: "movie", tmdbId: 10, seasonNumber: 0 }, nowMs + 60_000);
  expect(await backfillTrackedTitleGenres({
    repository: repo, accountId, coordinator, nowMs, getProvider: async () => ({
      getMovieEnrichment: vi.fn(), getTvEnrichment: vi.fn(), getTvSeasonEnrichment: vi.fn(),
    }),
  })).toEqual({ filled: 0, attempted: 0, hasMore: false });

  // One cached hit + one uncached miss with no provider -> fills the cached item and returns hasMore=false.
  await repo.saveWorkflowRunSnapshot({
    accountId,
    title: { id: "tmdb_movie_11", tmdbId: 11, type: "movie", title: "B", originalTitle: "B", year: 2025, aliases: [] },
    season: { id: "tmdb_movie_11_s1", mediaTitleId: "tmdb_movie_11", seasonNumber: 1, status: "completed", qualityPreference: "4K", storageDirectoryId: "d", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" },
    workflowRun: { id: "run_11", trackedSeasonId: "tmdb_movie_11_s1", kind: "movie_init", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", auditEvents: [] },
    episodes: [], resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
  });
  await repo.upsertTmdbEnrichment({
    tmdbKind: "movie", tmdbId: 11, seasonNumber: 0, fetchedAt: "2026-01-01T00:00:00.000Z",
    titleData: { genres: ["动画"], genreIds: [16], studios: [], people: [] },
  });
  const freshCoordinator = new TmdbEnrichmentCoordinator();
  expect(await backfillTrackedTitleGenres({
    repository: repo, accountId, coordinator: freshCoordinator, nowMs, getProvider: async () => null,
  })).toEqual({ filled: 1, attempted: 1, hasMore: false });
});

it("passes stopOnRateLimit during warmLibraryTmdbEnrichment so HTTP 429 preserves Retry-After without hopping accesses", async () => {
  const repo = new InMemoryWorkflowRepository();
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    title: { id: "tmdb_movie_90", tmdbId: 90, type: "movie", title: "Limit", originalTitle: "Limit", year: 2025, aliases: [] },
    season: { id: "tmdb_movie_90_s1", mediaTitleId: "tmdb_movie_90", seasonNumber: 1, status: "completed", qualityPreference: "4K", storageDirectoryId: "d", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" },
    workflowRun: { id: "run_90", trackedSeasonId: "tmdb_movie_90_s1", kind: "movie_init", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", auditEvents: [] },
    episodes: [], resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
  });
  const calls: string[] = [];
  const coordinator = new TmdbEnrichmentCoordinator();
  const nowMs = Date.parse("2026-12-20T00:00:00Z");
  const provider = new TmdbMetadataProvider({
    accesses: [{ baseURL: "https://one.example" }, { baseURL: "https://two.example" }],
    fetchJson: async (url) => {
      calls.push(url);
      throw new TmdbHttpError("limited", 429, "90");
    },
  });
  const res = await warmLibraryTmdbEnrichment({
    repository: repo, coordinator, nowMs, getProvider: async () => provider,
  });
  expect(res.failed).toBe(1);
  expect(calls).toHaveLength(1);
  expect(coordinator.rateLimited(nowMs + 89_999)).toBe(true);
  expect(coordinator.rateLimited(nowMs + 90_000)).toBe(false);
});

it("ensureTargetsWithinBudget returns false when no provider is configured and true while a fetch remains in flight", async () => {
  const repo = new InMemoryWorkflowRepository();
  const coordinator = new TmdbEnrichmentCoordinator();
  const target = { tmdbKind: "movie" as const, tmdbId: 88, seasonNumber: 0 as const };

  expect(await coordinator.ensureTargetsWithinBudget({
    repository: repo, targets: [target], timeoutMs: 100, getProvider: async () => null,
  })).toBe(false);

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = coordinator.ensureTargetsWithinBudget({
    repository: repo, targets: [target], timeoutMs: 20,
    getProvider: async () => ({
      getMovieEnrichment: async () => { await gate; return { genres: [], studios: [], people: [] }; },
      getTvEnrichment: vi.fn(),
      getTvSeasonEnrichment: vi.fn(),
    }),
  });
  expect(await pending).toBe(true);
  expect(coordinator.hasInFlight(target)).toBe(true);
  release();
  await vi.waitFor(() => expect(coordinator.hasInFlight(target)).toBe(false));
});
