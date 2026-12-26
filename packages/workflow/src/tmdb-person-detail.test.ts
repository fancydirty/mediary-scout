import { describe, expect, it, vi } from "vitest";
import { createTmdbMetadataProvider } from "./tmdb-provider.js";

describe("createTmdbMetadataProvider().getPersonDetails validation", () => {
  it("rejects non-integer person IDs (e.g. 42.9) and skips non-integer known-for IDs", async () => {
    const fetchJson = vi.fn(async () => ({
      id: 42.9,
      name: "杉田智和",
      also_known_as: ["昵称别名"],
      combined_credits: { cast: [], crew: [] },
    }));
    const provider = createTmdbMetadataProvider([{ baseURL: "https://tmdb.test/3", readToken: "tok" }], {
      fetchJson,
    });
    await expect(provider.getPersonDetails(42)).rejects.toThrow("TMDB person id mismatch");

    fetchJson.mockResolvedValueOnce({
      id: 42,
      name: "杉田智和",
      also_known_as: ["某昵称"],
      biography: "简介",
      birthday: "1980-10-11",
      place_of_birth: "埼玉县",
      known_for_department: "Acting",
      profile_path: "/p.jpg",
      combined_credits: {
        cast: [
          { id: 100.5, media_type: "tv", name: "错误小数ID", popularity: 99 },
          { id: "200", media_type: "movie", title: "错误字符串ID", popularity: 88 },
          { id: 500, media_type: "tv", name: "银魂", first_air_date: "2006-04-04", character: "坂田银时", popularity: 50 },
        ],
        crew: [],
      },
    } as never);
    const detail = await provider.getPersonDetails(42);
    expect(detail.id).toBe(42);
    expect(detail.originalName).toBeNull();
    expect(detail.knownFor.map((w) => w.tmdbId)).toEqual([500]);
  });
});
