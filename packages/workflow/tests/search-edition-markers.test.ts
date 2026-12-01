import { describe, expect, it, vi } from "vitest";
import {
  getSearchPageView,
  InMemoryMediaSearchCache,
  InMemorySearchInterpretationCache,
  InMemoryWorkflowRepository,
  stripEditionMarkers,
  stripSeasonMarkers,
  type MediaSearchCandidate,
  type MediaSearchProvider,
} from "../src/index.js";

const JJK_TV: MediaSearchCandidate = {
  tmdbId: 95479,
  mediaType: "tv",
  title: "咒术回战",
  originalTitle: "Jujutsu Kaisen",
  year: 2020,
  overview: "TV 动画",
  posterPath: null,
  backdropPath: null,
  seasons: [{ seasonNumber: 1, episodeCount: 24, latestAiredEpisode: 24 }],
};

const JJK_MOVIE: MediaSearchCandidate = {
  tmdbId: 810693,
  mediaType: "movie",
  title: "剧场版 咒术回战 0",
  originalTitle: "Jujutsu Kaisen 0",
  year: 2021,
  releaseDate: "2021-12-24",
  overview: "剧场版动画",
  posterPath: null,
  backdropPath: null,
  seasons: [],
};

function makeProvider(map: Record<string, MediaSearchCandidate[]>): MediaSearchProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async searchMedia({ query }) {
      calls.push(query);
      return map[query] ?? [];
    },
  };
}

describe("search edition markers vs season markers (B2-3)", () => {
  it("classifies Final Season as season marker and 剧场版/完结篇/上中下篇 as edition markers", () => {
    expect(stripSeasonMarkers("进击的巨人 Final Season")).toBe("进击的巨人");
    expect(stripEditionMarkers("进击的巨人 Final Season")).toBeNull();

    expect(stripEditionMarkers("咒术回战 剧场版")).toBe("咒术回战");
    expect(stripSeasonMarkers("咒术回战 剧场版")).toBeNull();

    expect(stripEditionMarkers("进击的巨人 第四季 完结篇")).toBe("进击的巨人");
    expect(stripSeasonMarkers("进击的巨人 第四季 完结篇")).toBeNull();

    expect(stripEditionMarkers("沙丘 中篇")).toBe("沙丘");
    expect(stripSeasonMarkers("沙丘 中篇")).toBeNull();
  });

  it("prefers LLM resolution first for edition markers and caches the real film title", async () => {
    const provider = makeProvider({
      咒术回战: [JJK_TV],
      "咒术回战 0": [JJK_MOVIE],
    });
    const interpretations = new InMemorySearchInterpretationCache();
    const resolveTitles = vi.fn(async () => ["咒术回战 0"]);

    const view = await getSearchPageView({
      query: "咒术回战 剧场版",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
      resolveTitles,
      interpretations,
    });

    expect(resolveTitles).toHaveBeenCalledTimes(1);
    expect(view.interpretedQuery).toBe("咒术回战 0");
    expect(view.interpretedLoosely).toBeUndefined();
    expect(view.candidates.map((c) => c.tmdbId)).toEqual([810693]);
    expect(await interpretations.get("咒术回战 剧场版")).toEqual({ title: "咒术回战 0" });
  });

  it("falls back to uncached loose search with interpretedLoosely=true when LLM is absent or returns empty, and keeps working after cached { title: null }", async () => {
    const provider = makeProvider({ 咒术回战: [JJK_TV] });
    const interpretations = new InMemorySearchInterpretationCache();
    const resolveTitles = vi.fn(async () => []);

    // Render 1: LLM returns [], writes { title: null } to interpretation cache, then loose fallback runs
    const first = await getSearchPageView({
      query: "咒术回战 剧场版",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
      resolveTitles,
      interpretations,
    });

    expect(resolveTitles).toHaveBeenCalledTimes(1);
    expect(first.interpretedQuery).toBe("咒术回战");
    expect(first.interpretedLoosely).toBe(true);
    expect(first.candidates.map((c) => c.tmdbId)).toEqual([95479]);
    // NEVER caches the stripped TV title as authoritative interpretation for "剧场版"!
    expect(await interpretations.get("咒术回战 剧场版")).toEqual({ title: null });

    // Render 2 (5s poll): cache holds { title: null } -> skips LLM call, STILL performs loose search!
    const second = await getSearchPageView({
      query: "咒术回战 剧场版",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
      resolveTitles,
      interpretations,
    });

    expect(resolveTitles).toHaveBeenCalledTimes(1);
    expect(second.interpretedQuery).toBe("咒术回战");
    expect(second.interpretedLoosely).toBe(true);
    expect(second.candidates.map((c) => c.tmdbId)).toEqual([95479]);
  });
});
