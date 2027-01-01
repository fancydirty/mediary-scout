import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import * as workflow from "@media-track/workflow";
import {
  InMemoryWorkflowRepository,
  type NotificationEvent,
  type PlaybackProgress,
  type TrackedSeasonState,
} from "@media-track/workflow";
import { loadCueWorkspace, editWorkspaceFromUser } from "../cue/cue-workspace";
import { clearUpdateHold, inFlightCount, setUpdateHold } from "../update-hold";
import type { CinemaPosterEntry } from "../cinema-library";

vi.mock("server-only", () => ({}));

import { CinemaOverlayProvider } from "../../components/cinema-overlay-context";
import { CurationStream } from "../../components/feed/curation-stream";
import {
  CUE_FEED_DISMISSED_SETTING_KEY,
  CUE_FEED_EDITION_SETTING_KEY,
  computeCueEditionStateFingerprint,
  deriveGenreFiltersFromMemories,
  generateCueEdition,
  isEditionRefreshExhausted,
  loadOrGenerateCueEdition,
  parseDismissedEditionKeys,
  parseStoredCueEdition,
  recordCueEditionFeedback,
  regenerateCueEditionIfDirty,
  selectEditionSeeds,
} from "./edition";

it("invalidates the feed fingerprint on workspace edits and uses root and topic genre rules", async () => {
  const repo = new InMemoryWorkflowRepository(), id = "edition-reader";
  const fingerprint = async () => computeCueEditionStateFingerprint({ trackedStates: [], workspaceFiles: await loadCueWorkspace(repo, id), nowIso: "2026-12-01" });
  const before = await fingerprint();
  await editWorkspaceFromUser(repo, id, { path: "MEMORY.md", op: "write", content: "## 明确避雷\n- 恐怖片" });
  const after = await fingerprint();
  expect(after).not.toBe(before);
  await editWorkspaceFromUser(repo, id, { path: "memories/cinema.md", op: "write", content: "# 常驻口味\n- 喜欢硬科幻" });
  const topic = await fingerprint();
  expect(topic).not.toBe(after);
  const filters = deriveGenreFiltersFromMemories(await loadCueWorkspace(repo, id));
  expect(filters.avoidMovieGenres.has(27)).toBe(true);
  expect(filters.preferredMovieGenre?.id).toBe(878);
  await editWorkspaceFromUser(repo, id, { path: "memories/cinema.md", op: "patch", oldString: "科幻", newString: "悬疑" });
  expect(await fingerprint()).not.toBe(topic);
});

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function makeStepSequenceModel(responses: ReadonlyArray<string | Error>): {
  model: MockLanguageModelV3;
  prompts: string[];
} {
  let idx = 0;
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (opts) => {
      prompts.push(JSON.stringify(opts.prompt));
      const step = responses[Math.min(idx, responses.length - 1)]!;
      idx += 1;
      if (step instanceof Error) {
        throw step;
      }
      return {
        content: [{ type: "text" as const, text: step }],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      };
    },
  });
  return { model, prompts };
}

function makeTrackedState(input: {
  tmdbId: number;
  title: string;
  type?: "movie" | "tv" | "anime";
  year?: number;
  obtainedCount?: number;
  totalEpisodes?: number;
}): TrackedSeasonState {
  const type = input.type ?? "movie";
  const total = input.totalEpisodes ?? (type === "movie" ? 1 : 12);
  const obtainedCount = input.obtainedCount ?? 1;
  const titleId = `tmdb_${type}_${input.tmdbId}`;
  const seasonId = `${titleId}_s1`;
  return {
    accountId: "acct_1",
    connectedStorageId: null,
    title: {
      id: titleId,
      tmdbId: input.tmdbId,
      type,
      title: input.title,
      originalTitle: input.title,
      year: input.year ?? 2024,
      aliases: [],
      releaseDate: "2024-03-01",
      posterPath: `/p_${input.tmdbId}.jpg`,
    },
    season: {
      id: seasonId,
      mediaTitleId: titleId,
      seasonNumber: 1,
      status: obtainedCount >= total ? "completed" : "active",
      qualityPreference: "high",
      storageDirectoryId: "dir_m",
      totalEpisodes: total,
      latestAiredEpisode: total,
      latestAiredSource: "metadata",
    },
    episodes: Array.from({ length: total }, (_, i) => ({
      trackedSeasonId: seasonId,
      episodeCode: type === "movie" ? "MOVIE" : `S01E${String(i + 1).padStart(2, "0")}`,
      airDate: "2024-03-01",
      title: input.title,
      airStatus: "aired" as const,
      obtained: i < obtainedCount,
      metadataStatus: "confirmed" as const,
      verifiedFileIds: i < obtainedCount ? [`file_${i + 1}`] : [],
    })),
  };
}

describe("edition — daily Shanghai cadence, two-step auteur curation, hard diversity cap, and honest fallback", () => {
  it("never calls trending/* endpoints, filters out avoid: memories & dismissed items, and marks skipLlm output as fallback", async () => {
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
              { id: 693134, title: "沙丘 2", release_date: "2024-03-01", poster_path: "/d2.jpg", genre_ids: [878] },
              { id: 901, title: "午夜惊魂", release_date: "2023-10-01", poster_path: "/h.jpg", genre_ids: [27] },
              { id: 902, title: "已点少推的电影", release_date: "2023-05-01", poster_path: "/d.jpg", genre_ids: [878] },
              {
                id: 329865,
                title: "降临",
                release_date: "2016-11-11",
                poster_path: "/arrival.jpg",
                backdrop_path: "/arrival-wide.jpg",
                overview: "语言学家与外星访客建立沟通的冷峻科幻佳作。",
                vote_average: 7.9,
                genre_ids: [878, 18],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("discover/movie")) {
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
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const edition = await generateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: [makeTrackedState({ tmdbId: 693134, title: "沙丘 2" })],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      skipLlm: true,
    });

    expect(calledUrls.some((u) => u.includes("trending"))).toBe(false);
    expect(calledUrls.some((u) => u.includes("movie/693134/recommendations"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("without_genres=27"))).toBe(true);
    expect(edition.source).toBe("fallback");
    expect(edition.units.map((u) => u.tmdbId)).toEqual([329865, 335984]);
    expect(edition.units[0]).toMatchObject({ posterPath: "/arrival.jpg", backdropPath: "/arrival-wide.jpg" });
    expect(edition.units[0]?.anchorLabel).toContain("沙丘 2");
  });

  it("uses plain fallback copy when TMDB has no synopsis", async () => {
    const edition = await generateCueEdition({
      repo: new InMemoryWorkflowRepository(),
      accountId: "acct_1",
      trackedStates: [],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: async (input) => Response.json({
        results: String(input).includes("discover/movie") ? [
          { id: 1, title: "有评分", vote_average: 8 },
          { id: 2, title: "没评分" },
        ] : [],
      }),
      skipLlm: true,
    });

    expect(edition.source).toBe("fallback");
    expect(edition.units.map((unit) => unit.reason)).toEqual([
      "TMDB 评分 8.0。没找到简介，可以先点开详情看看。",
      "这部暂时没有简介，想看看合不合口味，可以点开详情。",
    ]);
  });

  it("keeps daily Asia/Shanghai stateFingerprint stable across routine episode landings & notices, and invalidates on next Shanghai day or memory edit", async () => {
    const baseStateMorning = makeTrackedState({
      tmdbId: 95396,
      title: "人生切割术",
      type: "tv",
      obtainedCount: 5,
      totalEpisodes: 10,
    });
    const landedEpisodeEvening = makeTrackedState({
      tmdbId: 95396,
      title: "人生切割术",
      type: "tv",
      obtainedCount: 7,
      totalEpisodes: 10,
    });
    const newNotice: Pick<NotificationEvent, "id" | "kind"> = {
      id: "notice_ep7_landed",
      kind: "season_updated",
    };

    // 2026-12-03 08:30 CST (00:30Z) vs 2026-12-03 23:30 CST (15:30Z): same Shanghai day!
    const fpMorning = computeCueEditionStateFingerprint({
      trackedStates: [baseStateMorning],
      notifications: [],
      brainDocs: [{ id: "user", updatedAt: null, content: "# 画像" }],
      memories: [],
      nowIso: "2026-12-03T00:30:00Z",
    });
    const fpEveningAfterEpisodeLanding = computeCueEditionStateFingerprint({
      trackedStates: [landedEpisodeEvening],
      notifications: [newNotice],
      brainDocs: [{ id: "user", updatedAt: null, content: "# 画像" }],
      memories: [],
      nowIso: "2026-12-03T15:30:00Z",
    });
    expect(fpEveningAfterEpisodeLanding).toBe(fpMorning);

    // 2026-12-03T16:05:00Z = 2026-12-04 00:05 CST -> next Shanghai calendar day invalidates!
    const fpNextShanghaiDay = computeCueEditionStateFingerprint({
      trackedStates: [landedEpisodeEvening],
      brainDocs: [{ id: "user", updatedAt: null, content: "# 画像" }],
      memories: [],
      nowIso: "2026-12-03T16:05:00Z",
    });
    expect(fpNextShanghaiDay).not.toBe(fpMorning);

    // Memory feedback change on the same Shanghai day also invalidates!
    const fpAfterMemoryChange = computeCueEditionStateFingerprint({
      trackedStates: [landedEpisodeEvening],
      brainDocs: [{ id: "user", updatedAt: null, content: "# 画像" }],
      memories: [
        {
          key: "taste:ed_m_329865",
          content: "对《降临》这类作品感兴趣",
          updatedAt: "2026-12-03T12:00:00Z",
        },
      ],
      nowIso: "2026-12-03T15:30:00Z",
    });
    expect(fpAfterMemoryChange).not.toBe(fpMorning);

    // Verify regenerateCueEditionIfDirty does 0 network/LLM work when episodes land on the same Shanghai day
    const repo = new InMemoryWorkflowRepository();
    const { model } = makeStepSequenceModel([
      JSON.stringify({
        angles: [
          {
            angleLabel: "高概念职场悬疑",
            mediaKind: "tv",
            seedTmdbId: 95396,
            withGenres: [9648, 18],
            withoutGenres: [],
            originalLanguage: "en",
            minYear: 2018,
            maxYear: 2026,
            sortBy: "vote_average.desc",
          },
        ],
      }),
      JSON.stringify({
        picks: [
          {
            key: "tv:66732",
            anchorLabel: "高概念职场悬疑",
            reason: "封闭空间感与冷冽悬念层层递进，群像博弈节奏利落，非常适合深夜连看两集。",
          },
        ],
      }),
    ]);
    const fakeFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: 66732,
              name: "黑镜",
              first_air_date: "2019-06-05",
              poster_path: "/bm.jpg",
              vote_average: 8.3,
              genre_ids: [10765, 9648],
            },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: [baseStateMorning],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
      nowIso: "2026-12-03T01:00:00Z",
    });
    const fetchCallsAfterDay1 = (fakeFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(fetchCallsAfterDay1).toBeGreaterThan(0);

    // Same Shanghai day, 2 more episodes landed -> 0 fetch calls!
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: [landedEpisodeEvening],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
      nowIso: "2026-12-03T14:00:00Z",
    });
    expect((fakeFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      fetchCallsAfterDay1,
    );
  });

  it("uses conversational prompts in both LLM steps and persists picks across Movie, TV, Anime and the library", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertUserMemory({
      id: "m_taste_scifi",
      accountId: "acct_1",
      key: "taste:scifi",
      content: "偏爱冷峻哲学感科幻与公路感奇幻番剧",
      updatedAt: "2026-12-03T00:00:00Z",
    });

    const states = [
      makeTrackedState({ tmdbId: 693134, title: "沙丘 2", type: "movie", year: 2024 }),
      makeTrackedState({ tmdbId: 95396, title: "人生切割术", type: "tv", year: 2022 }),
      makeTrackedState({ tmdbId: 209867, title: "葬送的芙莉莲", type: "anime", year: 2023 }),
    ];

    const unplayedGemEntry: CinemaPosterEntry = {
      tmdbId: 792307,
      type: "movie",
      title: "可怜的东西",
      year: 2023,
      posterPath: "/pt.jpg",
      backdropPath: null,
      overview: "荒诞瑰丽的哥特式成长寓言。",
      seasonCount: 1,
      obtainedEpisodes: 1,
      totalAiredEpisodes: 1,
      totalEpisodes: 1,
      releaseDate: "2023-12-08",
      state: "complete",
      airing: false,
    };

    const calledUrls: string[] = [];
    const fakeFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes("discover/movie")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 329865,
                title: "降临",
                release_date: "2016-11-11",
                poster_path: "/arrival.jpg",
                overview: "语言学家与外星飞船的静谧对话。",
                vote_average: 7.9,
                genre_ids: [878, 18],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("discover/tv") && url.includes("with_original_language=ja")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 83097,
                name: "奇诺之旅",
                first_air_date: "2017-10-06",
                poster_path: "/kino.jpg",
                overview: "旅人与会说话的摩托在各异城邦间短暂停留。",
                vote_average: 7.8,
                genre_ids: [16, 10765],
                original_language: "ja",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("discover/tv")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 70523,
                name: "暗黑",
                first_air_date: "2017-12-01",
                poster_path: "/dark.jpg",
                overview: "精密咬合的时间迷宫。",
                vote_average: 8.4,
                genre_ids: [10765, 9648, 18],
              },
            ],
          }),
          { status: 200 },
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
              overview: "雪夜与霓虹交织的追问。",
              vote_average: 8.0,
              genre_ids: [878],
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const { model, prompts } = makeStepSequenceModel([
      JSON.stringify({
        angles: [
          {
            angleLabel: "冷峻近未来科幻",
            mediaKind: "movie",
            seedTmdbId: 693134,
            withGenres: [878, 18],
            withoutGenres: [27],
            originalLanguage: "en",
            minYear: 2010,
            maxYear: 2026,
            sortBy: "vote_average.desc",
          },
          {
            angleLabel: "精密结构悬疑剧",
            mediaKind: "tv",
            seedTmdbId: null,
            withGenres: [9648, 10765],
            withoutGenres: [],
            originalLanguage: "de",
            minYear: 2015,
            maxYear: 2024,
            sortBy: "vote_average.desc",
          },
          {
            angleLabel: "余韵公路奇幻番",
            mediaKind: "anime",
            seedTmdbId: 209867,
            withGenres: [16, 10765],
            withoutGenres: [],
            originalLanguage: "ja",
            minYear: 2010,
            maxYear: 2026,
            sortBy: "vote_average.desc",
          },
        ],
      }),
      JSON.stringify({
        picks: [
          {
            key: "movie:792307",
            anchorLabel: "片库现片 · 今晚可播",
            reason: "镜头构图大胆奇崛，黑色幽默里藏着轻盈的生命力，已在片库就绪可直接点开。",
          },
          {
            key: "movie:335984",
            anchorLabel: "关联自《沙丘 2》",
            reason: "维伦纽瓦标志性的巨物光影与克制配乐，适合关灯沉浸感受冷冽废土气息。",
          },
          {
            key: "tv:70523",
            anchorLabel: "精密结构悬疑剧",
            reason: "叙事齿轮严丝合缝，冷雨森林的氛围感极强，每集收尾都留足余味。",
          },
          {
            key: "tv:83097",
            anchorLabel: "余韵公路奇幻番",
            reason: "单元剧节奏淡然克制，与《芙莉莲》同样擅长在旅途注视中留白。",
          },
        ],
      }),
    ]);

    const stored = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      libraryEntries: [unplayedGemEntry],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
      nowIso: "2026-12-03T12:00:00Z",
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("library_summary");
    expect(prompts[0]).toContain("葬送的芙莉莲");
    expect(prompts[1]).toContain("curatorial_angles");

    const [plannerSystem, selectorSystem] = model.doGenerateCalls.map(({ prompt }) =>
      prompt.find((message) => message.role === "system")?.content,
    );
    for (const system of [plannerSystem, selectorSystem]) {
      expect(system).not.toMatch(/主厨|情绪回甘|强在叙事张力|高密度社会派推理|冷峻近未来科幻/);
      expect(system).toContain("看片搭子「影伴 Cue」");
    }
    expect(plannerSystem).toContain("不要套「强在……：」开头");
    expect(plannerSystem).toContain("不要写「关联自…」");
    expect(selectorSystem).toContain("没给集数或片长就别猜");
    expect(selectorSystem).toContain("严禁多张卡片套用同一起手式");
    expect(selectorSystem).toContain("严禁使用「强在……：」「胜在……：」「主打……：」「亮点在于……」");
    expect(prompts.every((prompt) => prompt.includes("有审美立场，说人话且零剧透"))).toBe(true);

    expect(calledUrls.some((u) => u.includes("discover/movie") && u.includes("vote_count.gte=150"))).toBe(true);
    expect(
      calledUrls.some(
        (u) =>
          u.includes("discover/tv") &&
          u.includes("with_genres=16") &&
          u.includes("with_original_language=ja") &&
          u.includes("vote_count.gte=80"),
      ),
    ).toBe(true);

    expect(stored.source).toBe("llm");
    expect(stored.issueDate).toBe("2026-12-03");
    expect(stored.units.map((u) => `${u.mediaType}:${u.tmdbId}`)).toEqual([
      "movie:792307",
      "movie:335984",
      "tv:70523",
      "anime:83097",
    ]);

    const persisted = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(persisted?.source).toBe("llm");
    expect(persisted?.units).toHaveLength(4);
  });

  it.each([
    { baseURL: "https://token-plan-sgp.xiaomimimo.com/v1", modelId: "mimo-v2.6-pro", quick: true },
    { baseURL: "https://api.xiaomimimo.com/v1", modelId: "mimo-v2.6-flash", quick: false },
    { baseURL: "https://token-plan-sgp.xiaomimimo.com.example.test/v1", modelId: "mimo-v2.6-pro", quick: false },
  ])("scopes the MiMo fast path to both feed requests for the supported model and endpoint ($baseURL, $modelId)", async ({ baseURL, modelId, quick }) => {
    const repo = new InMemoryWorkflowRepository();
    await repo.setAccountSetting("acct_1", "llm_base_url", baseURL);
    await repo.setAccountSetting("acct_1", "llm_model_id", modelId);
    const bodies: Array<{ model?: string; thinking?: unknown }> = [];
    const createModel = workflow.createAgentModel;
    const factory = vi.spyOn(workflow, "createAgentModel").mockImplementation((options) => createModel({
      ...options,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          choices: [{
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: bodies.length === 1
                ? '{"angles":[{"angleLabel":"下班放松看的喜剧","mediaKind":"movie","withGenres":[35]}]}'
                : '{"picks":[{"key":"movie:123","anchorLabel":"下班放松不费脑","reason":"只是替室友看一晚狗，结果全街坊都来帮忙，忙里出错的地方不少，适合吃着晚饭看。"}]}',
            },
          }],
        });
      },
    }));
    try {
      const generated = await generateCueEdition({
        repo,
        accountId: "acct_1",
        trackedStates: [],
        accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
        fetchImpl: async (url) => Response.json({
          results: String(url).includes("discover/movie") ? [{ id: 123, title: "晚饭时间" }] : [],
        }),
      });
      expect(generated.source).toBe("llm");
      expect(bodies.map(({ model, thinking }) => [model, thinking])).toEqual(
        Array.from({ length: 2 }, () => [modelId, quick ? { type: "disabled" } : undefined]),
      );
    } finally {
      factory.mockRestore();
    }
  });

  it("enforces hard <= 1 item per seed anchor (both when LLM tries to pick 3 from one seed and in fallback) and spreads selectEditionSeeds across franchises/types", async () => {
    const seeds = selectEditionSeeds(
      [
        makeTrackedState({ tmdbId: 438631, title: "沙丘", type: "movie" }),
        makeTrackedState({ tmdbId: 693134, title: "沙丘 2", type: "movie" }),
        makeTrackedState({ tmdbId: 157336, title: "星际穿越", type: "movie" }),
        makeTrackedState({ tmdbId: 95396, title: "人生切割术", type: "tv" }),
        makeTrackedState({ tmdbId: 209867, title: "葬送的芙莉莲", type: "anime" }),
      ],
      [
        {
          accountId: "acct_1",
          tmdbId: 693134,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 100,
          durationTicks: 200,
          played: true,
          playCount: 1,
          lastPlayedAt: "2026-12-03T10:00:00Z",
        } satisfies PlaybackProgress,
        {
          accountId: "acct_1",
          tmdbId: 438631,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 100,
          durationTicks: 200,
          played: true,
          playCount: 1,
          lastPlayedAt: "2026-12-03T09:00:00Z",
        } satisfies PlaybackProgress,
      ],
      4,
    );
    // Spreads across movie / tv / anime and avoids taking both 沙丘 & 沙丘 2 ahead of 星际穿越!
    expect(seeds.map((s) => s.title)).toEqual([
      "沙丘 2",
      "人生切割术",
      "葬送的芙莉莲",
      "星际穿越",
    ]);

    const repo = new InMemoryWorkflowRepository();
    const singleSeedStates = [makeTrackedState({ tmdbId: 157336, title: "星际穿越", type: "movie" })];
    const fakeFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("movie/157336/recommendations")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 2001, title: "火星救援", release_date: "2015-10-02", poster_path: "/1.jpg", vote_average: 8.0, genre_ids: [878] },
              { id: 2002, title: "地心引力", release_date: "2013-10-04", poster_path: "/2.jpg", vote_average: 7.7, genre_ids: [878] },
              { id: 2003, title: "太阳浩劫", release_date: "2007-04-05", poster_path: "/3.jpg", vote_average: 7.2, genre_ids: [878] },
              { id: 2004, title: "月球", release_date: "2009-06-12", poster_path: "/4.jpg", vote_average: 7.8, genre_ids: [878] },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("discover/movie")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 3001, title: "降临", release_date: "2016-11-11", poster_path: "/a.jpg", vote_average: 7.9, genre_ids: [878] },
              { id: 3002, title: "前目的地", release_date: "2014-08-28", poster_path: "/p.jpg", vote_average: 7.5, genre_ids: [878] },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    // LLM greedily tries to pick 3 items from seed:movie:157336!
    const { model } = makeStepSequenceModel([
      JSON.stringify({
        angles: [
          {
            angleLabel: "深空硬科幻",
            mediaKind: "movie",
            seedTmdbId: 157336,
            withGenres: [878],
            withoutGenres: [],
            originalLanguage: "en",
            minYear: 2000,
            maxYear: 2026,
            sortBy: "vote_average.desc",
          },
        ],
      }),
      JSON.stringify({
        picks: [
          { key: "movie:2001", anchorLabel: "关联自《星际穿越》", reason: "乐观扎实的太空工程自救叙事，节奏明快不沉闷，适合晚间放松观看。" },
          { key: "movie:2002", anchorLabel: "关联自《星际穿越》", reason: "长镜头营造极强失重临场感，视听压迫感与呼吸节奏拿捏精准。" },
          { key: "movie:2003", anchorLabel: "关联自《星际穿越》", reason: "幽闭飞船心理张力拉满，配乐极具宿命感与孤寂美学。" },
          { key: "movie:3001", anchorLabel: "深空硬科幻", reason: "以语言学重构时间感知，镜头克制静谧，余韵绵长。" },
        ],
      }),
    ]);

    const llmEdition = await generateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: singleSeedStates,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
    });
    expect(llmEdition.source).toBe("llm");
    // 2002 and 2003 rejected by hard <= 1 per seed:<kind>:<tmdbId> quota!
    expect(llmEdition.units.map((u) => u.tmdbId)).toEqual([2001, 3001]);
    expect(
      llmEdition.units.filter((u) => u.anchorLabel.includes("星际穿越")),
    ).toHaveLength(1);

    // Deterministic fallback ALSO enforces <= 1 item from seed:movie:157336!
    const fallbackEdition = await generateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: singleSeedStates,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: null,
    });
    expect(fallbackEdition.source).toBe("fallback");
    expect(fallbackEdition.units.map((u) => u.tmdbId)).toEqual([2001, 3001, 3002]);
  });

  it("backs off empty results per account, immediately retrying on library or preference changes", async () => {
    const repo = new InMemoryWorkflowRepository();
    const fetchImpl = vi.fn(async () => Response.json({ results: [] }));
    const opts = {
      model: null, fetchImpl, accesses: [{ baseURL: "https://tmdb.test" }],
      nowIso: "2026-12-03T10:00:00Z", trackedStates: [] as TrackedSeasonState[],
    };
    const refresh = (account = "acct_1") => regenerateCueEditionIfDirty(repo, account, opts);
    await refresh();
    expect(fetchImpl).toHaveBeenCalled();
    fetchImpl.mockClear();
    opts.nowIso = "2026-12-03T10:14:59Z";
    await refresh();
    expect(fetchImpl).not.toHaveBeenCalled();
    await refresh("acct_2");
    expect(fetchImpl).toHaveBeenCalled();
    fetchImpl.mockClear();
    opts.nowIso = "2026-12-03T10:15:00Z";
    await refresh();
    expect(fetchImpl).toHaveBeenCalled();
    fetchImpl.mockClear();
    opts.trackedStates.push(makeTrackedState({ tmdbId: 42, title: "New" }));
    await refresh();
    expect(fetchImpl).toHaveBeenCalled();
    fetchImpl.mockClear();
    await editWorkspaceFromUser(repo, "acct_1", { path: "MEMORY.md", op: "write", content: "喜欢悬疑片" });
    await refresh();
    expect(fetchImpl).toHaveBeenCalled();
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();
  });

  it("backs off before reading settings or the library for 15 minutes after a setup failure, per repository and account", async () => {
    const repo = new InMemoryWorkflowRepository();
    const settings = vi.spyOn(repo, "getAccountSetting");
    const list = vi.spyOn(repo, "listTrackedSeasonStates").mockRejectedValue(new Error("library unavailable"));
    const refresh = (nowIso: string, account = "acct_1") => regenerateCueEditionIfDirty(repo, account, { nowIso });
    await expect(refresh("2026-12-03T10:00:00Z")).rejects.toThrow("library unavailable");
    settings.mockClear();
    await refresh("2026-12-03T10:00:03Z");
    await refresh("2026-12-03T10:14:59Z");
    expect(settings).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);

    await expect(refresh("2026-12-03T10:14:59Z", "acct_2")).rejects.toThrow("library unavailable");
    const other = new InMemoryWorkflowRepository();
    vi.spyOn(other, "listTrackedSeasonStates").mockRejectedValue(new Error("other library"));
    await expect(regenerateCueEditionIfDirty(other, "acct_1", { nowIso: "2026-12-03T10:14:59Z" })).rejects.toThrow("other library");
    await expect(refresh("2026-12-03T10:15:00Z")).rejects.toThrow("library unavailable");
    expect(list).toHaveBeenCalledTimes(3);
  });

  it.each(["hold", "caller"])("retries setup immediately if a %s cancellation coincides with a read error", async source => {
    const repo = new InMemoryWorkflowRepository();
    const ctrl = new AbortController();
    const list = vi.spyOn(repo, "listTrackedSeasonStates").mockImplementationOnce(async () => {
      if (source === "hold") setUpdateHold(Date.now());
      else ctrl.abort();
      throw new Error("cancelled read");
    }).mockRejectedValueOnce(new Error("retried"));
    try {
      await regenerateCueEditionIfDirty(repo, "acct_1", { signal: ctrl.signal });
    } finally {
      clearUpdateHold();
    }
    await expect(regenerateCueEditionIfDirty(repo, "acct_1")).rejects.toThrow("retried");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("backs off thrown generation errors without caching a degraded edition", async () => {
    const repo = new InMemoryWorkflowRepository();
    const fetchImpl = vi.fn(async () => Response.json({ results: [
      { id: 1001, title: "候选", release_date: "2022-01-01", poster_path: "/a.jpg", vote_average: 8.1, genre_ids: [18] },
    ] }));
    const refresh = () => regenerateCueEditionIfDirty(repo, "acct_1", {
      model: null, fetchImpl, accesses: [{ baseURL: "https://tmdb.test" }], nowIso: "2026-12-03T10:00:00Z",
      reloadFreshSnapshot: async () => { throw new Error("snapshot failed"); },
    });
    await expect(refresh()).rejects.toThrow("snapshot failed");
    fetchImpl.mockClear();
    await refresh();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(inFlightCount()).toBe(0);
  });

  it("aborts TMDB when held, starts no more channels and retries after release without a failure cooldown", async () => {
    const repo = new InMemoryWorkflowRepository();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      signals.push(init!.signal!);
      setUpdateHold(Date.now());
      return new Response("", { status: 503 });
    });
    const refresh = () => regenerateCueEditionIfDirty(repo, "acct_1", {
      model: null, fetchImpl, accesses: [{ baseURL: "https://one.test" }, { baseURL: "https://two.test" }],
      nowIso: "2026-12-03T10:00:00Z",
    });
    try {
      await refresh();
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(true);
      await refresh();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      clearUpdateHold();
      await refresh();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      clearUpdateHold();
    }
  });

  it("returns source='fallback' when LLM fails/503s and NEVER writes degraded fallback into CUE_FEED_EDITION_SETTING_KEY", async () => {
    const repo = new InMemoryWorkflowRepository();
    const states = [makeTrackedState({ tmdbId: 693134, title: "沙丘 2" })];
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

    const { model: brokenModel } = makeStepSequenceModel([
      new Error("503 Service Unavailable"),
      new Error("503 Service Unavailable"),
    ]);

    const degraded = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: brokenModel,
      nowIso: "2026-12-03T10:00:00Z",
    });

    expect(degraded.source).toBe("fallback");
    expect(degraded.units).toHaveLength(2);
    // CRITICAL: degraded fallback MUST NOT be cached in DB!
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();

    // Background patrol with broken model also refuses to lock fallback into DB cache
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: brokenModel,
      nowIso: "2026-12-03T10:05:00Z",
    });
    expect(await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();

    // Even if a degraded fallback record ever existed in DB, patrol treats it as dirty and upgrades to 'llm'
    await repo.setAccountSetting(
      "acct_1",
      CUE_FEED_EDITION_SETTING_KEY,
      JSON.stringify(degraded),
    );
    const { model: healthyModel } = makeStepSequenceModel([
      JSON.stringify({
        angles: [
          {
            angleLabel: "冷峻作者电影",
            mediaKind: "movie",
            seedTmdbId: 693134,
            withGenres: [18],
            withoutGenres: [],
            originalLanguage: null,
            minYear: null,
            maxYear: null,
            sortBy: "vote_average.desc",
          },
        ],
      }),
      JSON.stringify({
        picks: [
          {
            key: "movie:1001",
            anchorLabel: "冷峻作者电影",
            reason: "叙事冷静克制，人物弧光扎实，适合安静夜晚沉浸细看。",
          },
        ],
      }),
    ]);

    vi.mocked(fakeFetch).mockClear();
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: healthyModel,
      nowIso: "2026-12-03T10:19:59Z",
    });
    expect(fakeFetch).not.toHaveBeenCalled();
    await regenerateCueEditionIfDirty(repo, "acct_1", {
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: healthyModel,
      nowIso: "2026-12-03T10:20:00Z",
    });

    const upgraded = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(upgraded?.source).toBe("llm");
    expect(upgraded?.units.map((u) => u.tmdbId)).toEqual([1001]);
  });

  it("rotates uncached fallback via currentKeys, detects exhaustion honestly, and renders subtle fallback note in CurationStream", async () => {
    const repo = new InMemoryWorkflowRepository();
    const states = [makeTrackedState({ tmdbId: 693134, title: "沙丘 2" })];
    const fakeFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("discover/movie")) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 1001, title: "候选 A", release_date: "2022-01-01", poster_path: "/a.jpg", vote_average: 8.1, genre_ids: [18] },
              { id: 1002, title: "候选 B", release_date: "2021-01-01", poster_path: "/b.jpg", vote_average: 7.9, genre_ids: [18] },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    // Rotate away from currentKeys=["movie:1001"] -> gets [1002], exhausted = false
    const rotated = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: null,
      forceRefresh: true,
      currentKeys: ["movie:1001"],
    });
    expect(rotated.units.map((u) => u.tmdbId)).toEqual([1002]);
    expect(
      isEditionRefreshExhausted({
        nextUnits: rotated.units,
        currentKeys: ["movie:1001"],
      }),
    ).toBe(false);

    // Exhausted when currentKeys already covers [1001, 1002]
    const exhaustedRun = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: null,
      forceRefresh: true,
      currentKeys: ["movie:1001", "movie:1002"],
    });
    expect(exhaustedRun.units).toHaveLength(0);
    expect(
      isEditionRefreshExhausted({
        nextUnits: exhaustedRun.units,
        currentKeys: ["movie:1001", "movie:1002"],
      }),
    ).toBe(true);

    // Feedback still records dislike into dismissed list and avoid: memory
    await recordCueEditionFeedback({
      repo,
      accountId: "acct_1",
      tmdbId: 1002,
      mediaType: "movie",
      title: "候选 B",
      sentiment: "dislike",
    });
    expect(
      parseDismissedEditionKeys(
        await repo.getAccountSetting("acct_1", CUE_FEED_DISMISSED_SETTING_KEY),
      ),
    ).toContain("movie:1002");

    // CurationStream renders quiet inline status note when source === 'fallback' && !isDemo
    const fallbackHtml = renderToStaticMarkup(
      createElement(
        CinemaOverlayProvider,
        null,
        createElement(CurationStream, {
          initialEdition: {
            generatedAt: "2026-12-03T12:00:00Z",
            stateFingerprint: "fp_fb",
            source: "fallback",
            units: [
              {
                tmdbId: 1002,
                mediaType: "movie",
                title: "候选 B",
                year: 2021,
                posterPath: "/b.jpg",
                anchorLabel: "口碑精选 · 高分电影",
                reason: "叙事质感扎实。",
                liveStatus: "unowned",
              },
            ],
          },
          editionNeedsLazyLoad: false,
          collections: [],
          proactiveDoc: {
            content: "# 边界",
            isCustomized: false,
          },
          isDemo: false,
          busyAcquireKeys: new Set<string>(),
          queuedAcquireKeys: new Set<string>(),
          onAcquireSingle: async () => undefined,
          onAcquireBatch: async () => undefined,
          onOpenCreateCollection: () => undefined,
          onOpenEditCollection: () => undefined,
          onDeleteCollection: async () => undefined,
          onProactiveDocSaved: () => undefined,
          onOpenSideChat: () => undefined,
        }),
      ),
    );
    expect(fallbackHtml).toContain("Cue 暂未选出新片，先看看相关作品");
    expect(fallbackHtml).not.toContain("配置可用 AI 模型");
  });

  it("invalidates legacy pre-1.7-F or yesterday cached editions while serving today's LLM edition in 0ms", async () => {
    const repo = new InMemoryWorkflowRepository();
    const states = [makeTrackedState({ tmdbId: 693134, title: "沙丘 2", type: "movie" })];

    // Seed a legacy Stage 1.6 cached row (missing `issueDate` and `source`)
    await repo.setAccountSetting(
      "acct_1",
      CUE_FEED_EDITION_SETTING_KEY,
      JSON.stringify({
        generatedAt: "2026-12-02T12:00:00Z",
        stateFingerprint: "legacy_fp",
        units: [
          {
            tmdbId: 155,
            mediaType: "movie",
            title: "蝙蝠侠：黑暗骑士",
            year: 2008,
            posterPath: "/dk.jpg",
            anchorLabel: "关联自《新蝙蝠侠》",
            reason: "旧版摘要",
          },
        ],
      }),
    );

    const { model, prompts } = makeStepSequenceModel([
      JSON.stringify({
        angles: [
          {
            angleLabel: "冷峻近未来科幻",
            mediaKind: "movie",
            seedTmdbId: 693134,
            withGenres: [878],
            withoutGenres: [],
            sortBy: "vote_average.desc",
          },
        ],
      }),
      JSON.stringify({
        picks: [
          {
            key: "movie:335984",
            anchorLabel: "冷峻近未来科幻",
            reason: "摄影光影极简克制，沉浸感十足。",
          },
        ],
      }),
    ]);

    const fakeFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: 335984,
              title: "银翼杀手 2049",
              release_date: "2017-10-06",
              poster_path: "/br.jpg",
              backdrop_path: "/br-wide.jpg",
              vote_average: 8.1,
              genre_ids: [878],
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    // 1) Legacy row missing `issueDate` / `source` is invalidated and regenerated for 2026-12-03
    const freshToday = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
      nowIso: "2026-12-03T12:00:00Z",
    });
    expect(prompts).toHaveLength(2);
    expect(freshToday.issueDate).toBe("2026-12-03");
    expect(freshToday.source).toBe("llm");
    expect(freshToday.units[0]).toMatchObject({ title: "银翼杀手 2049", backdropPath: "/br-wide.jpg" });

    // 2) Same Shanghai day (2026-12-03 23:30 CST = 15:30Z) hits 0ms cache without calling LLM again
    const hitSameDay = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: states,
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model,
      nowIso: "2026-12-03T15:30:00Z",
    });
    expect(prompts).toHaveLength(2);
    expect(hitSameDay.units[0]?.title).toBe("银翼杀手 2049");
  });
});
