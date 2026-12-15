import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  episodeCode,
  prepareTrackingTarget,
  TmdbHttpError,
  TmdbMetadataProvider,
  TmdbNotFoundError,
} from "../src/index.js";

const pbtRuns = { numRuns: 150, seed: 0x65942 };

interface FakeEpisode {
  order?: number;
  season_number?: number;
  episode_number?: number;
  show_id?: number;
  air_date?: string | null;
  name?: string;
}

interface FakeSubgroup {
  id?: string;
  name: string;
  order?: number;
  episodes: FakeEpisode[];
}

interface FakeGroupDetail {
  id: string;
  name?: string;
  type?: unknown;
  groups: FakeSubgroup[];
}

function makeProvider(
  tmdbId: number,
  summaries: Array<{ id: string; name?: string; type?: unknown }>,
  detailsById: Record<string, FakeGroupDetail>,
): { provider: TmdbMetadataProvider; requests: string[] } {
  const requests: string[] = [];
  const provider = new TmdbMetadataProvider({
    readToken: "test-token",
    fetchJson: async (url) => {
      requests.push(url);
      const { pathname } = new URL(url);
      if (pathname === `/3/tv/${tmdbId}/episode_groups`) {
        return { id: tmdbId, results: summaries };
      }
      const match = /^\/3\/tv\/episode_group\/(.+)$/.exec(pathname);
      if (match?.[1]) {
        const groupId = decodeURIComponent(match[1]);
        if (groupId in detailsById) {
          return detailsById[groupId];
        }
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  return { provider, requests };
}

function deterministicShuffle<T>(items: readonly T[], keys: readonly number[]): T[] {
  return items
    .map((item, index) => ({ item, key: keys[index] ?? index }))
    .sort((left, right) => left.key - right.key)
    .map(({ item }) => item);
}

describe("TmdbMetadataProvider.getSeasonEpisodeAliases", () => {
  const tv = { id: "season-guide", type: 6 };
  function fixture(
    id: number,
    groups: FakeSubgroup[],
    options: { type?: number; summaries?: { id: string; type: unknown }[] } = {},
  ) {
    return makeProvider(id, options.summaries ?? [tv], {
      [tv.id]: { id: tv.id, type: options.type ?? 6, groups },
    });
  }
  const ep = (order: number, number: number, season = 1): FakeEpisode => ({
    order,
    season_number: season,
    episode_number: number,
  });
  const group = (name: string, ...episodes: FakeEpisode[]): FakeSubgroup => ({ name, order: 99, episodes });

  it("uses the explicit order and show identity of the alternate season, not the array position or name", async () => {
    const { provider, requests } = fixture(
      65942,
      [
        group(
          "Season 4",
          { ...ep(18, 85), name: "S09E99", show_id: 65942 },
          { ...ep(17, 84), name: "第 1 集", show_id: 65942 },
        ),
      ],
      { summaries: [{ id: "other", type: 1 }, tv, { id: "different", type: 2 }] },
    );
    expect(await provider.getSeasonEpisodeAliases(65942)).toEqual(
      new Map([
        ["S04E18", "S01E84"],
        ["S04E19", "S01E85"],
      ]),
    );
    expect(requests).toEqual([
      "https://api.themoviedb.org/3/tv/65942/episode_groups?language=zh-CN",
      "https://api.themoviedb.org/3/tv/episode_group/season-guide?language=zh-CN",
    ]);
  });

  it("maps alternate S02E02 to S01E14 and skips specials and unnumbered episodes", async () => {
    const { provider } = fixture(278043, [
      group("Specials", ep(0, 1, 0)),
      group("Season 1", ...Array.from({ length: 12 }, (_, i) => ep(i, i + 1))),
      group(
        "第 2 季",
        ep(1, 14),
        ep(2, 3, 0),
        { season_number: 1, episode_number: 15, name: "第 3 集" },
        ep(0, 13),
      ),
    ]);
    expect(await provider.getSeasonEpisodeAliases(278043)).toEqual(
      new Map([
        ["S02E01", "S01E13"],
        ["S02E02", "S01E14"],
      ]),
    );
  });

  it("does not synthesize missing fields from free text or group position", async () => {
    const { provider } = fixture(50001, [
      ...["第二季", "Season 2 Part 1", "Season 0", "Season 02"].map((name) => group(name, ep(0, 13))),
      group(
        "Season 3",
        { season_number: 1, episode_number: 25, name: "S03E01" },
        ep(-1, 26),
        ep(1.5, 27),
        ep(4, 30),
        { order: 5, name: "S01E31" },
      ),
    ]);
    expect(await provider.getSeasonEpisodeAliases(50001)).toEqual(new Map([["S03E05", "S01E30"]]));
  });

  it.each(
    [
      [
        { id: "air", type: 1 },
        { id: "string", type: "6" },
      ],
      [tv, { id: "other", type: 6 }],
    ].map((summaries) => ({ summaries })),
  )("requires exactly one TV season guide ($summaries)", async ({ summaries }) => {
    const { provider, requests } = fixture(65942, [], { summaries });
    expect(await provider.getSeasonEpisodeAliases(65942)).toEqual(new Map());
    expect(requests).toHaveLength(1);
  });

  it.each([
    { reason: "guide type", type: 1, groups: [group("Season 2", ep(1, 14))] },
    { reason: "duplicate season", groups: [group("Season 2", ep(0, 13)), group("第 2 季", ep(1, 14))] },
    { reason: "duplicate order", groups: [group("Season 4", ep(17, 84), ep(17, 85))] },
    { reason: "special order", groups: [group("Season 2", ep(1, 1, 0), ep(1, 14))] },
    { reason: "duplicate target", groups: [group("Season 2", ep(0, 14), ep(1, 14))] },
    { reason: "identity collision", groups: [group("Season 1", ep(0, 1)), group("Season 2", ep(0, 1))] },
    { reason: "foreign show", groups: [group("Season 4", ep(17, 84), { ...ep(18, 85), show_id: 99999 })] },
  ])("rejects the whole map on $reason", async ({ groups, type }) => {
    const { provider, requests } = fixture(65942, groups, { type: type ?? 6 });
    expect(await provider.getSeasonEpisodeAliases(65942)).toEqual(new Map());
    expect(requests).toHaveLength(2);
  });

  it("propagates network and HTTP failures instead of swallowing them", async () => {
    const groupsDown = new TmdbMetadataProvider({
      readToken: "test-token",
      fetchJson: async () => {
        throw new TmdbHttpError("TMDB request failed with HTTP 503", 503);
      },
    });
    await expect(groupsDown.getSeasonEpisodeAliases(65942)).rejects.toThrow(/failed/i);

    const detailDown = new TmdbMetadataProvider({
      readToken: "test-token",
      fetchJson: async (url) => {
        if (url.includes("/tv/65942/episode_groups?")) {
          return { id: 65942, results: [{ id: "eg-6", type: 6 }] };
        }
        throw new TmdbHttpError("TMDB request failed with HTTP 502", 502);
      },
    });
    await expect(detailDown.getSeasonEpisodeAliases(65942)).rejects.toThrow(/failed/i);

    const notFound = new TmdbMetadataProvider({
      readToken: "test-token",
      fetchJson: async () => {
        throw new TmdbHttpError("TMDB request failed with HTTP 404", 404);
      },
    });
    await expect(notFound.getSeasonEpisodeAliases(65942)).rejects.toBeInstanceOf(TmdbNotFoundError);
  });

  it("reuses the multi-access chain and handles omitted show_id, empty placeholder seasons, and invalid tmdbId safely", async () => {
    const calls: string[] = [];
    const provider = new TmdbMetadataProvider({
      accesses: [
        { baseURL: "https://primary.example/3", readToken: "bad-key" },
        { baseURL: "https://proxy.example" },
      ],
      fetchJson: async (url) => {
        calls.push(url);
        if (url.startsWith("https://primary.example")) {
          throw new TmdbHttpError("TMDB request failed with HTTP 503", 503);
        }
        if (url.includes("/tv/278043/episode_groups?")) {
          return { id: 278043, results: [{ id: "eg-tv", type: 6 }] };
        }
        if (url.includes("/tv/episode_group/eg-tv?")) {
          return {
            id: "eg-tv",
            type: 6,
            groups: [
              { name: "Season 2", order: 2, episodes: [{ order: 1, season_number: 1, episode_number: 14 }] },
              { name: "Season 3", order: 3, episodes: [] },
            ],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    await expect(provider.getSeasonEpisodeAliases(0)).resolves.toEqual(new Map());
    await expect(provider.getSeasonEpisodeAliases(-5)).resolves.toEqual(new Map());
    await expect(provider.getSeasonEpisodeAliases(Number.NaN)).resolves.toEqual(new Map());
    expect(calls).toHaveLength(0);

    await expect(provider.getSeasonEpisodeAliases(278043)).resolves.toEqual(new Map([["S02E02", "S01E14"]]));
    expect(calls.some((url) => url.startsWith("https://proxy.example/tv/278043/episode_groups?"))).toBe(true);
    expect(calls.some((url) => url.startsWith("https://proxy.example/tv/episode_group/eg-tv?"))).toBe(true);
  });

  it("keeps getTvEpisodeGroup backward compatible and leaves season 404 fallback unchanged", async () => {
    const provider = new TmdbMetadataProvider({
      readToken: "test-token",
      fetchJson: async (url) => {
        if (url.includes("/tv/episode_group/minimal?")) {
          return {
            id: "minimal",
            type: 6,
            groups: [
              {
                name: "Season 1",
                order: 1,
                episodes: [{ order: 0, air_date: "2026-10-01" }],
              },
            ],
          };
        }
        if (url.includes("/tv/episode_group/enriched?")) {
          return {
            id: "enriched",
            type: 6,
            groups: [
              {
                name: "Season 4",
                order: 4,
                episodes: [
                  {
                    order: 17,
                    air_date: "2026-08-05",
                    season_number: 1,
                    episode_number: 84,
                    show_id: 65942,
                    name: "ignored",
                  },
                ],
              },
            ],
          };
        }
        if (url.includes("/tv/283428?")) {
          return {
            id: 283428,
            name: "Example",
            original_name: "Example",
            first_air_date: "2026-04-02",
            number_of_episodes: 28,
            overview: "",
            poster_path: null,
            backdrop_path: null,
            last_episode_to_air: null,
            seasons: [{ season_number: 1, episode_count: 28 }],
          };
        }
        if (url.includes("/tv/283428/season/2?")) {
          throw new TmdbHttpError("TMDB request failed with HTTP 404", 404);
        }
        if (url.includes("/tv/283428/episode_groups?")) {
          return { id: 283428, results: [{ id: "g-type1", type: 1 }] };
        }
        if (url.includes("/tv/episode_group/g-type1?")) {
          return {
            id: "g-type1",
            type: 1,
            groups: [
              {
                name: "Season 2",
                order: 2,
                episodes: [
                  { order: 0, season_number: 1, episode_number: 15, air_date: "2026-10-01" },
                  { order: 1, season_number: 1, episode_number: 16, air_date: "2026-10-08" },
                ],
              },
            ],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    await expect(provider.getTvEpisodeGroup("minimal")).resolves.toEqual({
      type: 6,
      groups: [
        {
          name: "Season 1",
          order: 1,
          episodes: [{ order: 0, air_date: "2026-10-01" }],
        },
      ],
    });
    await expect(provider.getTvEpisodeGroup("enriched")).resolves.toEqual({
      type: 6,
      groups: [
        {
          name: "Season 4",
          order: 4,
          episodes: [
            {
              order: 17,
              air_date: "2026-08-05",
              season_number: 1,
              episode_number: 84,
              show_id: 65942,
            },
          ],
        },
      ],
    });

    const target = await prepareTrackingTarget({
      tmdbId: 283428,
      mediaType: "tv",
      seasonNumber: 2,
      qualityPreference: "4K",
      metadataProvider: provider,
      now: new Date("2026-10-02T00:00:00Z"),
    });
    expect(target.season).toMatchObject({ totalEpisodes: 2, latestAiredEpisode: 1 });
  });
});

describe("TmdbMetadataProvider.getSeasonEpisodeAliases properties", () => {
  const seasonNameArb = (season: number) =>
    fc.constantFrom(
      `Season ${season}`,
      `season${season}`,
      `SEASON   ${season}`,
      `第 ${season} 季`,
      `第${season}季`,
    );

  const validScenarioArb = fc
    .record({
      tmdbId: fc.integer({ min: 1, max: 500_000 }),
      otherTypes: fc.array(fc.constantFrom(1, 2, 3, 4, 5, 7), { maxLength: 3 }),
      seasons: fc.uniqueArray(fc.integer({ min: 1, max: 8 }), { minLength: 1, maxLength: 4 }),
      decoySubgroups: fc.array(
        fc.constantFrom("Specials", "Season 0", "第 0 季", "Part 1", "Season 2 Part 1", "OVA"),
        { maxLength: 3 },
      ),
      seedShuffle: fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 40, maxLength: 40 }),
    })
    .chain((base) =>
      fc
        .tuple(
          ...base.seasons.map((season) =>
            fc.record({
              season: fc.constant(season),
              name: seasonNameArb(season),
              bogusGroupOrder: fc.integer({ min: 0, max: 20 }),
              orders: fc.uniqueArray(fc.integer({ min: 0, max: 35 }), { minLength: 1, maxLength: 5 }),
              specialOrders: fc.uniqueArray(fc.integer({ min: 40, max: 50 }), { maxLength: 2 }),
              missingOrderCount: fc.integer({ min: 0, max: 2 }),
            }),
          ),
        )
        .chain((seasonSpecs) => {
          const totalValid = seasonSpecs.reduce((sum, spec) => sum + spec.orders.length, 0);
          return fc
            .record({
              canonicalTargets: fc.uniqueArray(
                fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 120 })),
                { minLength: totalValid, maxLength: totalValid, selector: ([s, e]) => `${s}:${e}` },
              ),
              includeShowIdFlags: fc.array(fc.boolean(), { minLength: totalValid, maxLength: totalValid }),
            })
            .map(({ canonicalTargets, includeShowIdFlags }) => ({
              ...base,
              seasonSpecs,
              canonicalTargets,
              includeShowIdFlags,
            }));
        }),
    );

  it("produces the exact permutation-invariant bijective alias map regardless of summary, subgroup, or episode ordering", async () => {
    await fc.assert(
      fc.asyncProperty(validScenarioArb, async (scenario) => {
        const expected = new Map<string, string>();
        let cursor = 0;

        const realSubgroups: FakeSubgroup[] = scenario.seasonSpecs.map((spec) => {
          const episodes: FakeEpisode[] = [];
          for (const order of spec.orders) {
            const [canonicalSeason, canonicalEpisode] = scenario.canonicalTargets[cursor]!;
            const includeShowId = scenario.includeShowIdFlags[cursor]!;
            cursor += 1;

            episodes.push({
              order,
              season_number: canonicalSeason,
              episode_number: canonicalEpisode,
              ...(includeShowId ? { show_id: scenario.tmdbId } : {}),
              name: `Episode ${order + 99} / S09E99 / 第 ${cursor + 100} 集`,
            });

            const aliasKey = episodeCode(spec.season, order + 1);
            const canonicalValue = episodeCode(canonicalSeason, canonicalEpisode);
            if (aliasKey !== canonicalValue) {
              expected.set(aliasKey, canonicalValue);
            }
          }
          for (const specialOrder of spec.specialOrders) {
            episodes.push({
              order: specialOrder,
              season_number: 0,
              episode_number: specialOrder + 1,
              show_id: scenario.tmdbId,
              name: `Special ${specialOrder}`,
            });
          }
          for (let i = 0; i < spec.missingOrderCount; i += 1) {
            episodes.push({
              season_number: 1,
              episode_number: 500 + i,
              show_id: scenario.tmdbId,
              name: `Episode ${i + 1}`,
            });
          }
          return {
            name: spec.name,
            order: spec.bogusGroupOrder,
            episodes,
          };
        });

        const decoySubgroups: FakeSubgroup[] = scenario.decoySubgroups.map((name, index) => ({
          name,
          order: index + 1,
          episodes: [{ order: 0, season_number: 1, episode_number: 900 + index, show_id: scenario.tmdbId }],
        }));

        const allSubgroups = [...realSubgroups, ...decoySubgroups];
        const summaries = [
          { id: "tv-seasons", type: 6 },
          ...scenario.otherTypes.map((type, index) => ({ id: `other-${index}`, type })),
        ];

        const { provider: orderedProvider, requests: orderedRequests } = makeProvider(scenario.tmdbId, summaries, {
          "tv-seasons": { id: "tv-seasons", type: 6, groups: allSubgroups },
        });
        const shuffledSubgroups = deterministicShuffle(allSubgroups, scenario.seedShuffle).map(
          (subgroup, index) => ({
            ...subgroup,
            episodes: deterministicShuffle(subgroup.episodes, scenario.seedShuffle.slice(index)),
          }),
        );
        const shuffledSummaries = deterministicShuffle(summaries, scenario.seedShuffle.slice(10));
        const { provider: shuffledProvider } = makeProvider(scenario.tmdbId, shuffledSummaries, {
          "tv-seasons": { id: "tv-seasons", type: 6, groups: shuffledSubgroups },
        });

        const orderedAliases = await orderedProvider.getSeasonEpisodeAliases(scenario.tmdbId);
        const shuffledAliases = await shuffledProvider.getSeasonEpisodeAliases(scenario.tmdbId);

        const sortEntries = (map: Map<string, string>) =>
          [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
        expect(sortEntries(orderedAliases)).toEqual(sortEntries(expected));
        expect(sortEntries(shuffledAliases)).toEqual(sortEntries(expected));
        // Non-type=6 groups must never be fetched.
        expect(orderedRequests.filter((url) => url.includes("/tv/episode_group/"))).toHaveLength(1);
        // Bijective and strictly non-identity.
        const values = [...orderedAliases.values()];
        expect(new Set(values).size).toBe(values.length);
        for (const [key, value] of orderedAliases) {
          expect(key).not.toBe(value);
        }
      }),
      pbtRuns,
    );
  });

  it("fails closed to an empty map whenever any group-level, season-level, order-level, target-level, or show_id conflict is injected", async () => {
    const conflictKindArb = fc.constantFrom(
      "extra-type6-group",
      "detail-wrong-type",
      "duplicate-season-subgroup",
      "duplicate-episode-order",
      "duplicate-canonical-target",
      "mismatched-show-id",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 500_000 }),
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 0, max: 30 }),
        conflictKindArb,
        fc.boolean(),
        async (tmdbId, season, order, conflictKind, reverseOrder) => {
          const summaries: Array<{ id: string; type?: unknown }> = [{ id: "tv-main", type: 6 }];
          let detailType: unknown = 6;
          const groups: FakeSubgroup[] = [
            {
              name: `Season ${season}`,
              order: 10,
              episodes: [
                { order, season_number: 1, episode_number: 50 + order, show_id: tmdbId },
                { order: order + 1, season_number: 1, episode_number: 51 + order, show_id: tmdbId },
              ],
            },
          ];

          switch (conflictKind) {
            case "extra-type6-group":
              summaries.push({ id: "tv-second", type: 6 });
              break;
            case "detail-wrong-type":
              detailType = 1;
              break;
            case "duplicate-season-subgroup":
              groups.push({
                name: `第 ${season} 季`,
                order: 11,
                episodes: [{ order: order + 5, season_number: 1, episode_number: 90 + order, show_id: tmdbId }],
              });
              break;
            case "duplicate-episode-order":
              groups[0]!.episodes.push({ order, season_number: 1, episode_number: 99 + order, show_id: tmdbId });
              break;
            case "duplicate-canonical-target":
              groups.push({
                name: `Season ${season + 1}`,
                order: 12,
                episodes: [{ order: 0, season_number: 1, episode_number: 50 + order, show_id: tmdbId }],
              });
              break;
            case "mismatched-show-id":
              groups[0]!.episodes.push({
                order: order + 2,
                season_number: 1,
                episode_number: 52 + order,
                show_id: tmdbId + 1,
              });
              break;
          }

          if (reverseOrder) {
            groups.reverse();
            for (const group of groups) {
              group.episodes.reverse();
            }
          }

          const { provider } = makeProvider(tmdbId, summaries, {
            "tv-main": { id: "tv-main", type: detailType, groups },
            "tv-second": { id: "tv-second", type: 6, groups: [] },
          });

          const aliases = await provider.getSeasonEpisodeAliases(tmdbId);
          expect(aliases.size).toBe(0);
        },
      ),
      pbtRuns,
    );
  });
});
