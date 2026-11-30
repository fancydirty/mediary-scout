import { describe, expect, it } from "vitest";
import {
  buildDefaultSpaceSpec,
  buildHealthSpaceSpec,
  buildScheduleSpaceSpec,
  buildTonightSpaceSpec,
  isSafeSpaceNavigatePath,
  mediarySpaceCatalog,
  parseSpaceDocument,
  validateAndRepairSpaceSpec,
} from "./catalog";
import {
  filterAndSortSpaceEntries,
  tuneSpaceRecipeFromInstruction,
  tuneSpaceRecipeWithMatchInfo,
  type SpaceRecipe,
} from "./recipe";
import { buildRealScheduleDays } from "./schedule";
import type { TrackedSeasonState } from "@media-track/workflow";
import type { CinemaPosterEntry } from "../cinema-library";

describe("M3 @json-render Universal Catalog, Strict Validator, Query Engine & Real Calendar", () => {
  it("generates catalog.prompt() safely on Node listing all 11 studio components, slots, and all 9 typed actions", () => {
    const prompt = mediarySpaceCatalog.prompt({
      mode: "standalone",
      editModes: ["patch", "merge"],
    });
    for (const comp of [
      "SpaceStack",
      "SpaceGrid",
      "SpaceHeader",
      "MetricStrip",
      "FilterDial",
      "ScreeningSpotlight",
      "PosterShelf",
      "AiringRail",
      "HealthPanel",
      "CalloutCard",
      "ActionButton",
    ]) {
      expect(prompt).toContain(comp);
    }
    for (const act of [
      "openMedia",
      "askMuse",
      "fillMissing",
      "retryRun",
      "runPatrol",
      "testDrive",
      "markWatched",
      "resetFilters",
      "setQualityPreference",
      "toggleAutoChase",
      "navigate",
    ]) {
      expect(prompt).toContain(act);
    }
  });

  it("validates all 3 built-in Space presets cleanly and upgrades legacy v1 SpaceRecipe rows", () => {
    const base: SpaceRecipe = { layout: "screening", headline: "今晚片单", note: "", filters: {} };
    expect(validateAndRepairSpaceSpec(buildTonightSpaceSpec(base)).valid).toBe(true);
    expect(validateAndRepairSpaceSpec(buildScheduleSpaceSpec()).valid).toBe(true);
    expect(validateAndRepairSpaceSpec(buildHealthSpaceSpec()).valid).toBe(true);
    expect(validateAndRepairSpaceSpec(buildDefaultSpaceSpec({ ...base, layout: "shelf" })).valid).toBe(true);

    const upgraded = parseSpaceDocument(
      JSON.stringify({ layout: "shelf", headline: "科幻之夜", note: "硬科幻", filters: { mediaTypes: ["movie"] } }),
      "回退标题",
    );
    expect(upgraded.version).toBe(2);
    expect(upgraded.query.layout).toBe("shelf");
    expect(upgraded.spec.elements["shelf"]?.type).toBe("PosterShelf");
  });

  it("closes @json-render/core@0.23.2 multi-component propsOf validation gap and blocks unsafe navigate URLs", () => {
    // 1. Bad prop type (`columns: 99` instead of 4|6) MUST be rejected!
    const badPropSpec = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["shelf"] },
        shelf: { type: "PosterShelf", props: { dataset: "matched", columns: 99, limit: 12 } },
      },
    };
    const r1 = validateAndRepairSpaceSpec(badPropSpec);
    expect(r1.valid).toBe(false);
    expect(r1.formattedIssues).toContain("PosterShelf.columns");

    // 2. Unknown component type rejected
    const badCompSpec = {
      root: "root",
      elements: {
        root: { type: "EvilRawHtml", props: {} },
      },
    };
    expect(validateAndRepairSpaceSpec(badCompSpec).valid).toBe(false);

    // 3. javascript: and external https:// URLs in navigate action rejected
    expect(isSafeSpaceNavigatePath("/settings?tab=drives")).toBe(true);
    expect(isSafeSpaceNavigatePath("/foreign-work/run_123")).toBe(true);
    expect(isSafeSpaceNavigatePath("javascript:alert(1)")).toBe(false);
    expect(isSafeSpaceNavigatePath("https://evil.example/phish")).toBe(false);
    expect(isSafeSpaceNavigatePath("//evil.example")).toBe(false);

    const badUrlSpec = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["btn"] },
        btn: {
          type: "ActionButton",
          props: { label: "点我", variant: "primary" },
          on: { press: { action: "navigate", params: { path: "javascript:alert(1)" } } },
        },
      },
    };
    const r3 = validateAndRepairSpaceSpec(badUrlSpec);
    expect(r3.valid).toBe(false);
    expect(r3.issues.some((i) => i.code === "unsafe_url")).toBe(true);

    // 4. Misplaced `visible` inside `props` gets losslessly repaired by `autoFixSpec`
    const misplacedVisible = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["card"] },
        card: {
          type: "CalloutCard",
          props: {
            tone: "info",
            title: "提示",
            body: "内容",
            visible: { $state: "/stats/matchedCount", eq: 0 },
          },
          children: [],
        },
      },
    };
    const r4 = validateAndRepairSpaceSpec(misplacedVisible);
    expect(r4.valid).toBe(true);
    expect(r4.spec?.elements["card"]?.visible).toEqual({ $state: "/stats/matchedCount", eq: 0 });
  });

  it("blocks all 6 security/DoS bypass classes (null elements, cycles, depth>4, path traversal, el.watch, $template, invalid action params, strict-enum bypass, protected spec.state)", () => {
    // 1. Missing/null elements MUST NOT throw uncaught TypeError
    expect(() => validateAndRepairSpaceSpec({ root: "a" })).not.toThrow();
    expect(validateAndRepairSpaceSpec({ root: "a" }).valid).toBe(false);
    expect(() => validateAndRepairSpaceSpec({ root: "a", elements: { a: null } })).not.toThrow();
    expect(validateAndRepairSpaceSpec({ root: "a", elements: { a: null } }).valid).toBe(false);

    // 2. Cycle detection (`a -> b -> a`) MUST fail cleanly
    const cyclic = {
      root: "a",
      elements: {
        a: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["b"] },
        b: { type: "SpaceStack", props: { direction: "vertical", gap: "lg" }, children: ["a"] },
      },
    };
    const cycleRes = validateAndRepairSpaceSpec(cyclic);
    expect(cycleRes.valid).toBe(false);
    expect(cycleRes.issues.some((i) => i.code === "cycle_detected")).toBe(true);

    // 3. Depth > 4 MUST fail cleanly
    const deep = {
      root: "n0",
      elements: {
        n0: { type: "SpaceStack", props: {}, children: ["n1"] },
        n1: { type: "SpaceStack", props: {}, children: ["n2"] },
        n2: { type: "SpaceStack", props: {}, children: ["n3"] },
        n3: { type: "SpaceStack", props: {}, children: ["n4"] },
        n4: { type: "SpaceStack", props: {}, children: ["n5"] },
        n5: { type: "ActionButton", props: { label: "太深了" }, children: [] },
      },
    };
    const depthRes = validateAndRepairSpaceSpec(deep);
    expect(depthRes.valid).toBe(false);
    expect(depthRes.issues.some((i) => i.code === "max_depth")).toBe(true);

    // 4. Path traversal & userinfo `@` MUST be blocked by `isSafeSpaceNavigatePath`
    expect(isSafeSpaceNavigatePath("/settings/../../api/auth/logout")).toBe(false);
    expect(isSafeSpaceNavigatePath("/settings/../evil")).toBe(false);
    expect(isSafeSpaceNavigatePath("/muse/@evil.com")).toBe(false);
    expect(isSafeSpaceNavigatePath("/settings/%2e%2e/api/auth/logout")).toBe(false);

    // 5. `el.watch` dangerous navigate + `$template` navigate bypass + invalid custom action params
    const watchBypass = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: {}, children: ["hdr"] },
        hdr: {
          type: "SpaceHeader",
          props: { headline: "标题" },
          children: [],
          watch: {
            "/stats/matchedCount": { action: "navigate", params: { path: "javascript:alert(1)" } },
          },
        },
      },
    };
    expect(validateAndRepairSpaceSpec(watchBypass).valid).toBe(false);

    const templateBypass = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: {}, children: ["btn"] },
        btn: {
          type: "ActionButton",
          props: { label: "跳转" },
          children: [],
          on: { press: { action: "navigate", params: { path: { $template: "javascript:alert(1)" } } } },
        },
      },
    };
    expect(validateAndRepairSpaceSpec(templateBypass).valid).toBe(false);

    const badActionParams = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: {}, children: ["btn"] },
        btn: {
          type: "ActionButton",
          props: { label: "打开" },
          children: [],
          on: { press: { action: "openMedia", params: { tmdbId: "NOT_A_NUMBER", mediaType: "evil" } } },
        },
      },
    };
    const badActRes = validateAndRepairSpaceSpec(badActionParams);
    expect(badActRes.valid).toBe(false);
    expect(badActRes.issues.some((i) => i.code === "invalid_action_params")).toBe(true);

    // 6. Strict-enum prop dynamic-expression bypass & protected `spec.state` overwrite
    const enumBypass = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: {}, children: ["shelf"] },
        shelf: {
          type: "PosterShelf",
          props: { dataset: { $state: "/evil", bogus: 123 }, columns: 6, limit: 12 },
          children: [],
        },
      },
    };
    expect(validateAndRepairSpaceSpec(enumBypass).valid).toBe(false);

    const statePollution = {
      root: "root",
      state: { datasets: { matched: [{ title: "FAKE MOVIE" }] } },
      elements: {
        root: { type: "SpaceStack", props: {}, children: [] },
      },
    };
    const stateRes = validateAndRepairSpaceSpec(statePollution);
    expect(stateRes.valid).toBe(false);
    expect(stateRes.issues.some((i) => i.code === "protected_state_key")).toBe(true);

    // 7. MetricStrip.props.items dynamic expression bypass MUST be rejected (prevents `.map is not a function`)
    const badMetrics = {
      root: "root",
      elements: {
        root: { type: "SpaceStack", props: {}, children: ["metrics"] },
        metrics: {
          type: "MetricStrip",
          props: { items: { $state: "/stats/matchedCount" } },
          children: [],
        },
      },
    };
    expect(validateAndRepairSpaceSpec(badMetrics).valid).toBe(false);
  });

  it("supports adding AND clearing filters plus excludeKeywords and sorting in recipe engine", () => {
    const base: SpaceRecipe = {
      layout: "screening",
      headline: "今晚片单",
      note: "",
      filters: { mediaTypes: ["movie"], onlyUnwatched: true, minYear: 2018 },
    };
    const cleared = tuneSpaceRecipeFromInstruction(base, "全部类型，不限年代，取消避开已看，不要恐怖，按年份降序，改成海报墙");
    expect(cleared.layout).toBe("shelf");
    expect(cleared.filters.mediaTypes).toBeUndefined();
    expect(cleared.filters.minYear).toBeUndefined();
    expect(cleared.filters.onlyUnwatched).toBeUndefined();
    expect(cleared.filters.excludeKeywords).toContain("恐怖");
    expect(cleared.filters.sortBy).toBe("year_desc");

    const entries: CinemaPosterEntry[] = [
      {
        tmdbId: 1,
        title: "招魂",
        year: 2021,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "恐怖惊悚电影",
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2021-06-04",
      },
      {
        tmdbId: 2,
        title: "星际穿越",
        year: 2014,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "太空探索硬科幻",
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2014-11-07",
      },
      {
        tmdbId: 3,
        title: "沙丘2",
        year: 2024,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "沙漠史诗科幻",
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2024-03-01",
      },
    ];

    const matched = filterAndSortSpaceEntries(entries, cleared.filters, new Set(), new Set());
    expect(matched.map((e) => e.title)).toEqual(["沙丘2", "星际穿越"]);
  });

  it("computes real 7-day scheduleDays strictly from EpisodeState.airDate & MediaTitle.releaseDate without fabricating dates", () => {
    // Anchor: 2026-11-30 12:00 UTC+8
    const nowMs = Date.UTC(2026, 10, 30, 4, 0, 0);
    const states: TrackedSeasonState[] = [
      {
        accountId: "acc1",
        connectedStorageId: "s1",
        title: {
          id: "t1",
          tmdbId: 100,
          type: "anime",
          title: "葬送的芙莉莲",
          originalTitle: "Frieren",
          year: 2026,
          aliases: [],
          posterPath: null,
        },
        season: {
          id: "ts1",
          mediaTitleId: "t1",
          seasonNumber: 2,
          status: "active",
          qualityPreference: "1080p",
          storageDirectoryId: "dir1",
          totalEpisodes: 12,
          latestAiredEpisode: 5,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: "ts1",
            episodeCode: "S02E05",
            airDate: "2026-11-30", // Today! Real production format `S02E05`
            title: "第5集",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["f1"],
          },
          {
            trackedSeasonId: "ts1",
            episodeCode: "S02E06",
            airDate: "2026-12-03", // Today + 3d!
            title: "第6集",
            airStatus: "unaired",
            obtained: false,
            metadataStatus: "provider_ahead",
            verifiedFileIds: [],
          },
          {
            trackedSeasonId: "ts1",
            episodeCode: "S02E07",
            airDate: "2026-12-20", // Outside 7-day window -> must NOT appear
            title: "第7集",
            airStatus: "unaired",
            obtained: false,
            metadataStatus: "provider_ahead",
            verifiedFileIds: [],
          },
        ],
      },
      {
        accountId: "acc1",
        connectedStorageId: "s1",
        title: {
          id: "t2",
          tmdbId: 200,
          type: "movie",
          title: "奥德赛",
          originalTitle: "The Odyssey",
          year: 2026,
          aliases: [],
          releaseDate: "2026-12-01", // Tomorrow!
          posterPath: null,
        },
        season: {
          id: "ts2",
          mediaTitleId: "t2",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "4k",
          storageDirectoryId: "dir2",
          totalEpisodes: 1,
          latestAiredEpisode: 0,
          latestAiredSource: "metadata",
        },
        episodes: [],
      },
    ];

    const days = buildRealScheduleDays(states, nowMs);
    expect(days).toHaveLength(7);
    const today = days.find((d) => d.dateIso === "2026-11-30");
    const tomorrow = days.find((d) => d.dateIso === "2026-12-01");
    const plus3 = days.find((d) => d.dateIso === "2026-12-03");
    const emptyDay = days.find((d) => d.dateIso === "2026-12-02");

    expect(today?.isToday).toBe(true);
    expect(today?.events).toEqual([
      expect.objectContaining({ title: "葬送的芙莉莲", badge: "S2E05", obtained: true }),
    ]);
    expect(tomorrow?.events).toEqual([
      expect.objectContaining({ title: "奥德赛", badge: "上映日", obtained: false }),
    ]);
    expect(plus3?.events).toEqual([
      expect.objectContaining({ title: "葬送的芙莉莲", badge: "S2E06", obtained: false }),
    ]);
    // Unpopulated days stay honestly empty — NEVER fabricated!
    expect(emptyDay?.events).toHaveLength(0);
  });

  it("matches genres, mood dials, and strict maxRuntimeMinutes (excluding unknown runtime) and reports unmatched instructions honestly", () => {
    const entries: CinemaPosterEntry[] = [
      {
        tmdbId: 10,
        title: "降临",
        year: 2016,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "语言学家与神秘访客沟通的故事", // NOTE: overview does NOT contain the word "科幻"
        genres: ["科幻", "剧情"],
        runtimeMinutes: 116,
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2016-11-11",
      },
      {
        tmdbId: 11,
        title: "布达佩斯大饭店",
        year: 2014,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "大堂经理与门童的奇遇",
        genres: ["喜剧", "冒险"],
        runtimeMinutes: 99,
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2014-03-07",
      },
      {
        tmdbId: 12,
        title: "星际史诗加长版",
        year: 2024,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "漫长星际旅程",
        genres: ["科幻"],
        runtimeMinutes: 169,
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2024-03-01",
      },
      {
        tmdbId: 13,
        title: "未知片长科幻片",
        year: 2023,
        type: "movie",
        posterPath: null,
        backdropPath: null,
        overview: "未来都市探索",
        genres: ["科幻"],
        runtimeMinutes: null,
        state: "complete",
        airing: false,
        seasonCount: 1,
        obtainedEpisodes: 1,
        totalAiredEpisodes: 1,
        totalEpisodes: 1,
        releaseDate: "2023-05-01",
      },
    ];

    // Genre keyword matching works even when overview omits the word "科幻"
    const scifiByGenre = filterAndSortSpaceEntries(entries, { keywords: ["科幻"] }, new Set(), new Set());
    expect(scifiByGenre.map((e) => e.title)).toEqual(["星际史诗加长版", "未知片长科幻片", "降临"]);

    // Mood + maxRuntimeMinutes (<= 130min): strictly filters out 169min AND unknown-runtime entry, keeping only verified 116min
    const scifiUnder2h = filterAndSortSpaceEntries(
      entries,
      { mood: "scifi", maxRuntimeMinutes: 130 },
      new Set(),
      new Set(),
    );
    expect(scifiUnder2h.map((e) => e.title)).toEqual(["降临"]);

    // Relax mood + <= 100min -> only 布达佩斯大饭店 (99min)
    const relaxShort = filterAndSortSpaceEntries(
      entries,
      { mood: "relax", maxRuntimeMinutes: 100 },
      new Set(),
      new Set(),
    );
    expect(relaxShort.map((e) => e.title)).toEqual(["布达佩斯大饭店"]);

    // Unrecognized instruction returns matched=false and preserves base recipe verbatim
    const base: SpaceRecipe = { layout: "shelf", headline: "自定义空间", note: "保留我", filters: { minYear: 2020 } };
    const unmatched = tuneSpaceRecipeWithMatchInfo(base, "随便给我弄一下吧");
    expect(unmatched.matched).toBe(false);
    expect(unmatched.recipe).toBe(base);

    const matchedMood = tuneSpaceRecipeWithMatchInfo(base, "想要轻松解压，2小时内的");
    expect(matchedMood.matched).toBe(true);
    expect(matchedMood.recipe.filters.mood).toBe("relax");
    expect(matchedMood.recipe.filters.maxRuntimeMinutes).toBe(130);
  });
});
