import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, type TrackedSeasonState } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
  CUE_FEED_DISMISSED_SETTING_KEY,
  CUE_FEED_EDITION_SETTING_KEY,
  generateCueEdition,
  loadOrGenerateCueEdition,
  parseDismissedEditionKeys,
  parseStoredCueEdition,
  recordCueEditionFeedback,
  regenerateCueEditionIfDirty,
} from "./edition";

function makeMovieState(tmdbId: number, title: string): TrackedSeasonState {
  const titleId = `tmdb_movie_${tmdbId}`;
  const seasonId = `${titleId}_movie`;
  return {
    accountId: "acct_1",
    connectedStorageId: null,
    title: {
      id: titleId,
      tmdbId,
      type: "movie",
      title,
      originalTitle: title,
      year: 2024,
      aliases: [],
      releaseDate: "2024-03-01",
      posterPath: `/m_${tmdbId}.jpg`,
    },
    season: {
      id: seasonId,
      mediaTitleId: titleId,
      seasonNumber: 1,
      status: "completed",
      qualityPreference: "high",
      storageDirectoryId: "dir_m",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    },
    episodes: [
      {
        trackedSeasonId: seasonId,
        episodeCode: "MOVIE",
        airDate: "2024-03-01",
        title,
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: ["file_1"],
      },
    ],
  };
}

describe("edition — deterministic TMDB recall (zero trending), dirty fingerprint, fallback, and feedback", () => {
  it("never calls trending/* endpoints, filters out avoid: memories & dismissed items, and falls back cleanly when LLM is absent", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertUserMemory({
      id: "m_avoid_horror",
      accountId: "acct_1",
      key: "avoid:horror",
      content: "绝不看恐怖血腥片",
      updatedAt: "2026-12-02T00:00:00Z",
    });
    await repo.setAccountSetting(
      "acct_1",
      CUE_FEED_DISMISSED_SETTING_KEY,
      JSON.stringify(["movie:902"]),
    );

    const calledUrls: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("/movie/693134/recommendations")) {
        return new Response(
          JSON.stringify({
            results: [
              // Already owned seed -> excluded
              { id: 693134, title: "沙丘 2", release_date: "2024-03-01", poster_path: "/d2.jpg", genre_ids: [878] },
              // Horror genre 27 -> excluded by avoid:horror memory!
              { id: 901, title: "午夜惊魂", release_date: "2023-10-01", poster_path: "/h.jpg", genre_ids: [27] },
              // Dismissed -> excluded!
              { id: 902, title: "已点少推的电影", release_date: "2023-05-01", poster_path: "/d.jpg", genre_ids: [878] },
              // Valid recommendation -> kept!
              {
                id: 329865,
                title: "降临",
                release_date: "2016-11-11",
                poster_path: "/arrival.jpg",
                overview: "语言学家与外星访客建立沟通的冷峻科幻佳作。",
                vote_average: 7.9,
                genre_ids: [878, 18],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 335984,
              title: "银翼杀手 2049",
              release_date: "2017-10-06",
              poster_path: "/br2049.jpg",
              overview: "赛博荒原上的追寻。",
              vote_average: 8.0,
              genre_ids: [878],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const edition = await generateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: [makeMovieState(693134, "沙丘 2")],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      skipLlm: true,
    });

    // Zero trending/* endpoints ever called!
    expect(calledUrls.some((u) => u.includes("trending"))).toBe(false);
    expect(calledUrls.some((u) => u.includes("movie/693134/recommendations"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("without_genres=27"))).toBe(true);

    expect(edition.units.map((u) => u.tmdbId)).toEqual([329865, 335984]);
    expect(edition.units[0]?.anchorLabel).toContain("沙丘 2");
  });

  it("skips regeneration when stateFingerprint is clean and excludes previous edition IDs on refresh", async () => {
    const repo = new InMemoryWorkflowRepository();
    const states = [makeMovieState(693134, "沙丘 2")];
    const fakeFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            { id: 1001, title: "候选 A", release_date: "2022-01-01", poster_path: "/a.jpg", vote_average: 8.1, genre_ids: [18] },
            { id: 1002, title: "候选 B", release_date: "2021-01-01", poster_path: "/b.jpg", vote_average: 7.9, genre_ids: [18] },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    // 1. Cold dirty run writes cache
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      skipLlm: true,
    });

    const cachedAfterFirst = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(cachedAfterFirst?.units).toHaveLength(2);
    const callsAfterFirst = (fakeFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    // 2. Clean fingerprint -> 0 network calls!
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      skipLlm: true,
    });
    expect((fakeFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFirst);

    // 3. Explicit refresh (`forceRefresh: true`) excludes previous edition's [1001, 1002] and picks [1003]
    const refreshFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            { id: 1001, title: "候选 A", release_date: "2022-01-01", poster_path: "/a.jpg", vote_average: 8.1, genre_ids: [18] },
            { id: 1002, title: "候选 B", release_date: "2021-01-01", poster_path: "/b.jpg", vote_average: 7.9, genre_ids: [18] },
            { id: 1003, title: "新候选 C", release_date: "2020-01-01", poster_path: "/c.jpg", vote_average: 8.3, genre_ids: [18] },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const refreshed = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: refreshFetch,
      model: null,
      forceRefresh: true,
    });
    expect(refreshed.units.map((u) => u.tmdbId)).toEqual([1003]);

    // 4. Dislike feedback adds to dismissed list, removes from cached edition, and writes avoid: memory
    await recordCueEditionFeedback({
      repo,
      accountId: "acct_1",
      tmdbId: 1003,
      mediaType: "movie",
      title: "新候选 C",
      sentiment: "dislike",
    });
    const dismissed = parseDismissedEditionKeys(
      await repo.getAccountSetting("acct_1", CUE_FEED_DISMISSED_SETTING_KEY),
    );
    expect(dismissed).toContain("movie:1003");
    const cachedAfterDislike = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(cachedAfterDislike?.units).toHaveLength(0);
    const memories = await repo.listUserMemories("acct_1");
    expect(memories.some((m) => m.key === "avoid:ed_m_1003")).toBe(true);
  });
});
