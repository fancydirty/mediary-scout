import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaSearchCandidate } from "@media-track/workflow";

const searchMediaMock = vi.fn<(input: { query: string }) => Promise<MediaSearchCandidate[]>>();
const queueCandidateTrackingMock = vi.fn();

vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    createTmdbSearchProvider: () => ({
      searchMedia: (arg: { query: string }) => searchMediaMock(arg),
    }),
  };
});

vi.mock("../workflow-runtime", () => ({
  getAccountScopedSettings: () => ({ getSetting: async () => null }),
  getTmdbAccesses: async () => [],
  queueCandidateTracking: (...args: unknown[]) => queueCandidateTrackingMock(...args),
}));

import { acquireMedia } from "./acquire";

function makeCandidate(overrides: Partial<MediaSearchCandidate> & Pick<MediaSearchCandidate, "tmdbId" | "mediaType" | "title">): MediaSearchCandidate {
  return {
    originalTitle: overrides.title,
    year: 2024,
    overview: "",
    posterPath: null,
    backdropPath: null,
    seasons: [],
    ...overrides,
  };
}

describe("Agent API acquireMedia exact-match & ambiguity rules (B2-3)", () => {
  beforeEach(() => {
    searchMediaMock.mockReset();
    queueCandidateTrackingMock.mockReset();
  });

  it("queues immediately when exactly one candidate matches title or originalTitle (ignoring case & full/half-width whitespace)", async () => {
    searchMediaMock.mockResolvedValue([
      makeCandidate({ tmdbId: 693134, mediaType: "movie", title: "沙丘2", originalTitle: "Dune: Part Two", year: 2024 }),
      makeCandidate({ tmdbId: 438631, mediaType: "movie", title: "沙丘", originalTitle: "Dune", year: 2021 }),
    ]);
    queueCandidateTrackingMock.mockResolvedValue({
      status: "queued",
      workflowRunId: "run_dune2",
      trackedSeasonId: "tmdb_movie_693134_movie",
    });

    const res = await acquireMedia({ query: "  dune:\u3000part two  " }, "acct_1");
    expect(res.status).toBe("requested");
    expect(res.matched).toEqual({ tmdbId: 693134, title: "沙丘2", year: 2024, type: "movie" });
    expect(queueCandidateTrackingMock).toHaveBeenCalledWith("tmdb_movie_693134", undefined, "acct_1", { title: "沙丘2" });
  });

  it("uses the owner account for explicit TMDB IDs and preserves discovery errors", async () => {
    queueCandidateTrackingMock.mockResolvedValue({ status: "unsupported", code: "no_connector_configured", message: "请添加资源连接器" });
    await expect(acquireMedia({ query: "", tmdbId: 52, season: 2, storageId: "cs_owner" }, "acct_owner")).resolves.toMatchObject({
      status: "unsupported", code: "no_connector_configured", message: "请添加资源连接器",
    });
    expect(queueCandidateTrackingMock).toHaveBeenCalledExactlyOnceWith("tmdb_tv_52_s2", "cs_owner", "acct_owner");
    expect(searchMediaMock).not.toHaveBeenCalled();
  });

  it("returns ambiguous (without fabricated score) in TMDB original order when two remakes share the exact same title", async () => {
    searchMediaMock.mockResolvedValue([
      makeCandidate({ tmdbId: 438631, mediaType: "movie", title: "沙丘", originalTitle: "Dune", year: 2021 }),
      makeCandidate({ tmdbId: 841, mediaType: "movie", title: "沙丘", originalTitle: "Dune", year: 1984 }),
    ]);

    const res = await acquireMedia({ query: "沙丘" }, "acct_1");
    expect(res.status).toBe("ambiguous");
    expect(queueCandidateTrackingMock).not.toHaveBeenCalled();
    expect(res.candidates).toEqual([
      { tmdbId: 438631, title: "沙丘", year: 2021, type: "movie" },
      { tmdbId: 841, title: "沙丘", year: 1984, type: "movie" },
    ]);
    expect("score" in (res.candidates?.[0] ?? {})).toBe(false);
  });

  it("returns ambiguous capped at 5 candidates when query only partially matches titles", async () => {
    searchMediaMock.mockResolvedValue(
      Array.from({ length: 7 }, (_, i) =>
        makeCandidate({
          tmdbId: 100 + i,
          mediaType: "tv",
          title: `机动战士高达 系列 ${i + 1}`,
          originalTitle: `Gundam ${i + 1}`,
          year: 2000 + i,
        }),
      ),
    );

    const res = await acquireMedia({ query: "机动战士高达" }, "acct_1");
    expect(res.status).toBe("ambiguous");
    expect(res.candidates).toHaveLength(5);
    expect(res.candidates?.map((c) => c.tmdbId)).toEqual([100, 101, 102, 103, 104]);
  });

  it("applies type filter before exact-match disambiguation", async () => {
    searchMediaMock.mockResolvedValue([
      makeCandidate({ tmdbId: 10, mediaType: "tv", title: "三体", originalTitle: "Three-Body", year: 2023 }),
      makeCandidate({ tmdbId: 20, mediaType: "movie", title: "三体", originalTitle: "Three-Body Film", year: 2025 }),
    ]);
    queueCandidateTrackingMock.mockResolvedValue({
      status: "queued",
      workflowRunId: "run_tb_movie",
      trackedSeasonId: "tmdb_movie_20_movie",
    });

    // Without type -> 2 exact matches -> ambiguous
    const both = await acquireMedia({ query: "三体" }, "acct_1");
    expect(both.status).toBe("ambiguous");

    // With type="movie" -> 1 exact match -> requested
    const onlyMovie = await acquireMedia({ query: "三体", type: "movie" }, "acct_1");
    expect(onlyMovie.status).toBe("requested");
    expect(onlyMovie.matched?.tmdbId).toBe(20);
  });
});
