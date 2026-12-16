import fc from "fast-check";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryWorkflowRepository,
  PLAYBACK_TICKS_PER_SECOND,
  type PlaybackProgress,
  type TrackedSeasonState,
} from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import type { CinemaPosterEntry } from "../cinema-library";
import { editWorkspaceFromUser, loadCueWorkspace, loadCueWorkspacePrefix } from "../cue/cue-workspace";
import {
  CUE_FEED_DISMISSED_SETTING_KEY,
  CUE_FEED_EDITION_SETTING_KEY,
  computeCueEditionPreferenceFingerprint,
  computeCueEditionStateFingerprint,
  generateCueEdition,
  hasSubstantivePlaybackProgress,
  loadOrGenerateCueEdition,
  parseStoredCueEdition,
  reconcileStoredCueEdition,
  reconcileCachedCueEditionForRead,
  recordCueEditionFeedback,
  regenerateCueEditionIfDirty,
  selectEditionSeeds,
  toShanghaiIssueDate,
  type StoredCueEdition,
} from "./edition";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function makeTracked(input: {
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
      storageDirectoryId: "dir_1",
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

function makePosterEntry(input: {
  tmdbId: number;
  title: string;
  type?: "movie" | "tv" | "anime";
  obtainedEpisodes?: number;
}): CinemaPosterEntry {
  const obtained = input.obtainedEpisodes ?? 1;
  return {
    tmdbId: input.tmdbId,
    type: input.type ?? "movie",
    title: input.title,
    year: 2024,
    posterPath: `/p_${input.tmdbId}.jpg`,
    backdropPath: null,
    overview: `${input.title} 简介`,
    seasonCount: 1,
    obtainedEpisodes: obtained,
    totalAiredEpisodes: 1,
    totalEpisodes: 1,
    releaseDate: "2024-03-01",
    state: obtained > 0 ? "complete" : "reserved",
    airing: false,
  };
}

describe("pbt-edition-evidence — substantive progress vs probe opens, grounded seed labels, and async/cache invalidation", () => {
  it("PBT: brief probe opens below continuation threshold never count as substantive progress or boost unobtained titles into positive seeds", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 120, max: 10_800 }), // real feature/episode duration > 60s
        fc.integer({ min: 0, max: 14 }), // sub-15s probe open
        fc.integer({ min: 1, max: 500_000 }),
        (durationSec, probeSec, probeTmdbId) => {
          const probeRow: PlaybackProgress = {
            accountId: "acct_1",
            tmdbId: probeTmdbId,
            mediaType: "movie",
            seasonNumber: 1,
            episodeNumber: 1,
            positionTicks: probeSec * PLAYBACK_TICKS_PER_SECOND,
            durationTicks: durationSec * PLAYBACK_TICKS_PER_SECOND,
            played: false,
            playCount: 0,
            lastPlayedAt: "2026-12-15T12:00:00Z",
          };

          expect(hasSubstantivePlaybackProgress(probeRow)).toBe(false);

          // An unobtained title with only a brief probe open must NEVER become an edition seed
          const unobtainedProbed = makeTracked({
            tmdbId: probeTmdbId,
            title: "仅秒开未入库片",
            obtainedCount: 0,
          });
          const realWatchedId = probeTmdbId + 1;
          const realWatched = makeTracked({
            tmdbId: realWatchedId,
            title: "真正看过的作品",
            obtainedCount: 1,
          });
          const realProgress: PlaybackProgress = {
            accountId: "acct_1",
            tmdbId: realWatchedId,
            mediaType: "movie",
            seasonNumber: 1,
            episodeNumber: 1,
            positionTicks: Math.min(durationSec - 20, 1200) * PLAYBACK_TICKS_PER_SECOND,
            durationTicks: durationSec * PLAYBACK_TICKS_PER_SECOND,
            played: false,
            playCount: 0,
            lastPlayedAt: "2026-12-10T10:00:00Z", // older timestamp than the probe open!
          };

          expect(hasSubstantivePlaybackProgress(realProgress)).toBe(true);

          const seeds = selectEditionSeeds([unobtainedProbed, realWatched], [probeRow, realProgress], 4);
          expect(seeds.map((s) => s.tmdbId)).toEqual([realWatchedId]);

          // Even when an obtained library title has a fresher 3s probe open, it must NOT outrank a title with real substantive progress
          const obtainedProbedId = probeTmdbId + 2;
          const obtainedProbed = makeTracked({
            tmdbId: obtainedProbedId,
            title: "入库但仅测试秒开3秒",
            obtainedCount: 1,
          });
          const obtainedProbeRow: PlaybackProgress = {
            ...probeRow,
            tmdbId: obtainedProbedId,
            lastPlayedAt: "2026-12-15T23:59:59Z", // freshest timestamp, but only a probe open!
          };
          const topSeed = selectEditionSeeds(
            [obtainedProbed, realWatched],
            [obtainedProbeRow, realProgress],
            1,
          );
          expect(topSeed.map((s) => s.tmdbId)).toEqual([realWatchedId]);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("PBT: LLM cannot fabricate '关联自《...》', wrong seed titles, or '片库现片' on discover/seed candidates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "你昨天又重温了它",
          "你很喜欢恐怖片",
          "关联自《奥本海默》",
          "看完《盗梦空间》会喜欢",
          "片库现片 · 今晚就能播",
          "关联自《沙丘》",
        ),
        async (fabricatedLabel) => {
          const repo = new InMemoryWorkflowRepository();
          const seedState = makeTracked({ tmdbId: 693134, title: "沙丘 2", type: "movie" });

          const fakeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("movie/693134/recommendations")) {
              return Response.json({
                results: [
                  {
                    id: 329865,
                    title: "降临",
                    release_date: "2016-11-11",
                    poster_path: "/a.jpg",
                    vote_average: 7.9,
                    genre_ids: [878],
                  },
                ],
              });
            }
            if (url.includes("discover/movie")) {
              return Response.json({
                results: [
                  {
                    id: 335984,
                    title: "银翼杀手 2049",
                    release_date: "2017-10-06",
                    poster_path: "/b.jpg",
                    vote_average: 8.0,
                    genre_ids: [878],
                  },
                ],
              });
            }
            return Response.json({ results: [] });
          }) as unknown as typeof fetch;

          let call = 0;
          const model = new MockLanguageModelV3({
            doGenerate: async () => {
              call += 1;
              const text =
                call === 1
                  ? JSON.stringify({
                      angles: [
                        {
                          angleLabel: "关联自《编造片名》",
                          mediaKind: "movie",
                          seedTmdbId: 999999,
                          withGenres: [878],
                          withoutGenres: [],
                          sortBy: "vote_average.desc",
                        },
                      ],
                    })
                  : JSON.stringify({
                      picks: [
                        {
                          key: "movie:329865", // real seed is 沙丘 2 (693134)
                          anchorLabel: fabricatedLabel,
                          reason: "语言学接触科幻的冷峻质感与巨物构图都极其克制耐看。",
                        },
                        {
                          key: "movie:335984", // discover candidate (NO seed evidence!)
                          anchorLabel: fabricatedLabel,
                          reason: "荒原与雨夜霓虹的光影层次极具沉浸感，适合安静细看。",
                        },
                      ],
                    });
              return {
                content: [{ type: "text" as const, text }],
                finishReason: { unified: "stop" as const, raw: "stop" as const },
                usage: USAGE,
                warnings: [],
              };
            },
          });

          const edition = await generateCueEdition({
            repo,
            accountId: "acct_1",
            trackedStates: [seedState],
            accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
            fetchImpl: fakeFetch,
            model,
            nowIso: "2026-12-15T10:00:00Z",
          });

          const seedUnit = edition.units.find((u) => u.tmdbId === 329865)!;
          const discoverUnit = edition.units.find((u) => u.tmdbId === 335984)!;
          expect(seedUnit).toBeDefined();
          expect(discoverUnit).toBeDefined();

          // Seed unit carries portable structured evidence and canonical seed title, never fabricated title or library_unplayed claim
          expect(seedUnit.evidence).toEqual({
            kind: "seed",
            seedTmdbId: 693134,
            seedMediaType: "movie",
          });
          expect(seedUnit.anchorLabel).toBe("关联自《沙丘 2》");

          // Discover unit carries discover evidence and NEVER claims '关联自', book-title quotes, or '片库现片'
          expect(discoverUnit.evidence).toEqual({ kind: "discover" });
          expect(discoverUnit.anchorLabel).toBe("TMDB 电影精选");
        },
      ),
      { numRuns: 12 },
    );
  });

  it("PBT: reconcileStoredCueEdition deterministically withdraws watched, substantively resumed, dismissed, ungrounded legacy seed cards, and stale-preference editions without touching probe-only items", async () => {
    const repo = new InMemoryWorkflowRepository();
    const wsBefore = await loadCueWorkspacePrefix(repo, "acct_1");
    const prefFpBefore = computeCueEditionPreferenceFingerprint({ workspaceFiles: wsBefore });
    const nowIso = "2026-12-15T10:00:00Z";
    const issueDate = toShanghaiIssueDate(nowIso);

    const seedState = makeTracked({ tmdbId: 693134, title: "沙丘 2", type: "movie", obtainedCount: 1 });
    const gemEntry = makePosterEntry({ tmdbId: 792307, title: "可怜的东西", type: "movie", obtainedEpisodes: 1 });
    const stateFpBefore = computeCueEditionStateFingerprint({
      trackedStates: [seedState],
      workspaceFiles: wsBefore,
      nowIso,
    });

    const baseEdition: StoredCueEdition = {
      generatedAt: nowIso,
      issueDate,
      stateFingerprint: stateFpBefore,
      preferenceFingerprint: prefFpBefore,
      source: "llm",
      units: [
        {
          tmdbId: 792307,
          mediaType: "movie",
          title: "可怜的东西",
          year: 2023,
          posterPath: "/pt.jpg",
          anchorLabel: "片库现片 · 尚未观看",
          reason: "片库已就绪现片。",
          evidence: { kind: "library_unplayed" },
        },
        {
          tmdbId: 329865,
          mediaType: "movie",
          title: "降临",
          year: 2016,
          posterPath: "/arr.jpg",
          anchorLabel: "关联自《沙丘 2》",
          reason: "真实种子关联推荐。",
          evidence: { kind: "seed", seedTmdbId: 693134, seedMediaType: "movie" },
        },
        {
          tmdbId: 335984,
          mediaType: "movie",
          title: "银翼杀手 2049",
          year: 2017,
          posterPath: "/br.jpg",
          anchorLabel: "赛博荒原视觉",
          reason: "发现频道推荐。",
          evidence: { kind: "discover" },
        },
        {
          tmdbId: 155,
          mediaType: "movie",
          title: "黑暗骑士",
          year: 2008,
          posterPath: "/dk.jpg",
          anchorLabel: "关联自《不存在的编造种子》",
          reason: "旧缓存无依据关联卡片。",
        },
      ],
    };

    // 1) Legacy ungrounded '关联自《不存在的编造种子》' is pruned immediately; 5s probe on 792307 does NOT withdraw it!
    const probeOnGem: PlaybackProgress = {
      accountId: "acct_1",
      tmdbId: 792307,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
      positionTicks: 5 * PLAYBACK_TICKS_PER_SECOND,
      durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
      played: false,
      playCount: 0,
      lastPlayedAt: nowIso,
    };

    const step1 = reconcileStoredCueEdition(baseEdition, {
      nowIso,
      preferenceFingerprint: prefFpBefore,
      stateFingerprint: stateFpBefore,
      trackedStates: [seedState],
      libraryEntries: [gemEntry],
      progressRows: [probeOnGem],
      dismissedKeys: [],
    });
    expect(step1?.units.map((u) => u.tmdbId)).toEqual([792307, 329865, 335984]);

    // 2) Substantive resume progress (45s on 2h movie >= 30s floor) on 792307 & dismissing seed 693134 withdraws BOTH 792307 and seed-dependent 329865!
    const substantiveOnGem: PlaybackProgress = {
      ...probeOnGem,
      positionTicks: 45 * PLAYBACK_TICKS_PER_SECOND,
    };
    const step2 = reconcileStoredCueEdition(baseEdition, {
      nowIso,
      preferenceFingerprint: prefFpBefore,
      stateFingerprint: stateFpBefore,
      trackedStates: [seedState],
      libraryEntries: [gemEntry],
      progressRows: [substantiveOnGem],
      dismissedKeys: ["movie:693134"],
    });
    expect(step2?.units.map((u) => u.tmdbId)).toEqual([335984]);

    // 3) User edits preference -> entire cached edition from old preference is invalidated (returns null)
    await editWorkspaceFromUser(repo, "acct_1", {
      path: "MEMORY.md",
      op: "write",
      content: "## 明确避雷\n- 最近不想看沉重题材",
    });
    const wsAfter = await loadCueWorkspacePrefix(repo, "acct_1");
    const prefFpAfter = computeCueEditionPreferenceFingerprint({ workspaceFiles: wsAfter });
    expect(prefFpAfter).not.toBe(prefFpBefore);

    const step3 = reconcileStoredCueEdition(baseEdition, {
      nowIso,
      preferenceFingerprint: prefFpAfter,
      trackedStates: [seedState],
      libraryEntries: [gemEntry],
      progressRows: [],
      dismissedKeys: [],
    });
    expect(step3).toBeNull();
  });

  it("uses current source IDs and never promotes unverified cache prose to a fact", () => {
    const seed = makeTracked({ tmdbId: 101, title: "旧片" });
    const base = { mediaType: "movie" as const, title: "新片", year: 2024, posterPath: null,
      anchorLabel: "你昨天又重温了它", reason: "镜头里的天气也在变。" };
    const edition: StoredCueEdition = {
      stateFingerprint: "state", preferenceFingerprint: "prefs", source: "llm",
      generatedAt: "2026-12-15T00:00:00Z", issueDate: "2026-12-15",
      units: [
        { ...base, tmdbId: 101, evidence: { kind: "library_unplayed" } },
        { ...base, tmdbId: 102, evidence: { kind: "seed", seedMediaType: "movie", seedTmdbId: 101 } },
        { ...base, tmdbId: 103, evidence: { kind: "discover" } },
        { ...base, tmdbId: 104, anchorLabel: "关联自《旧片》" },
        { ...base, tmdbId: 105, evidence: { kind: "seed", seedMediaType: "tv", seedTmdbId: 101 } },
      ],
    };
    const ctx = { nowIso: edition.generatedAt, preferenceFingerprint: "prefs", trackedStates: [seed] };
    expect(reconcileStoredCueEdition(edition, ctx)?.units.map(u => [u.tmdbId, u.anchorLabel])).toEqual([
      [101, "片库现片 · 尚未观看"], [102, "关联自《旧片》"], [103, "TMDB 电影精选"],
    ]);
    expect(reconcileStoredCueEdition(edition, { ...ctx, dismissedKeys: ["movie:101"] })?.units.map(u => u.tmdbId)).toEqual([103]);
    expect(reconcileStoredCueEdition(edition, { ...ctx, trackedStates: [] })?.units.map(u => u.tmdbId)).toEqual([103]);
    const gone = makePosterEntry({ tmdbId: 101, title: "旧片", obtainedEpisodes: 0 });
    expect(reconcileStoredCueEdition(edition, { ...ctx, libraryEntries: [gone] })?.units.map(u => u.tmdbId)).toEqual([103]);
  });

  it("reserves an explicitly requested version for the notice, including fresh and synced editions", async () => {
    const { changeCuePreference } = await import("../cue/preferences");
    const { reminderText } = await import("@media-track/workflow/sync");
    const repo = new InMemoryWorkflowRepository(), accountId = "acct_1";
    const reminder = { mediaType: "movie", tmdbId: 18, title: "夏日", seasonNumber: 0, condition: "uhd" } as const;
    const stored = await changeCuePreference(repo, accountId, { op:"save", kind:"taste", text:reminderText(reminder), reminder });
    expect(stored.ok).toBe(true);
    const libraryEntries = [makePosterEntry(reminder),makePosterEntry({ title:"晚风", tmdbId:19 })];
    const next = await generateCueEdition({ repo, accountId, libraryEntries, model:null, accesses:[] });
    expect(next.units.map(u=>u.tmdbId)).toEqual([19]);
    const unit = next.units[0]!;
    const visible = reconcileCachedCueEditionForRead({
      cached: { ...next, source: "llm", units:[{...unit, tmdbId:18, title:"夏日"},unit] },
      workspaceFiles: await loadCueWorkspace(repo,accountId), trackedStates:[], libraryEntries,
    });
    expect(visible?.units.map(u=>u.tmdbId)).toEqual([19]);
  });

  it("rechecks actual progress when reading a synced issue without an injected library snapshot", async () => {
    const repo = new InMemoryWorkflowRepository();
    const accountId = "acct_1";
    const ws = await loadCueWorkspacePrefix(repo, accountId);
    const nowIso = "2026-12-15T00:00:00Z";
    const stateFingerprint = computeCueEditionStateFingerprint({ trackedStates: [], workspaceFiles: ws, nowIso });
    const preferenceFingerprint = computeCueEditionPreferenceFingerprint({ workspaceFiles: ws });
    const unit = { mediaType: "movie", title: "新片", year: 2024, posterPath: null, anchorLabel: "TMDB 电影精选",
      reason: "简介", evidence: { kind: "discover" } };
    const cached = { generatedAt: nowIso, issueDate: "2026-12-15", stateFingerprint, preferenceFingerprint,
      source: "llm", units: [{ ...unit, tmdbId: 1 }, { ...unit, tmdbId: 2 }] };
    const original = JSON.stringify(cached);
    await repo.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, original);
    await repo.upsertPlaybackProgress({ accountId, tmdbId: 1, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
      positionTicks: 150 * PLAYBACK_TICKS_PER_SECOND, durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
      played: false, playCount: 0, lastPlayedAt: nowIso });
    const read = await loadOrGenerateCueEdition({ repo, accountId, nowIso, accesses: [], model: null });
    expect(read.units.map(u => u.tmdbId)).toEqual([2]);
    // Reads on a viewing device must not rewrite the host's shared edition.
    expect(await repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY)).toBe(original);
  });

  it("revalidates async changes occurring mid-generation before saving or returning (watched, dismissed, or preference edited during LLM call)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const seedState = makeTracked({ tmdbId: 693134, title: "沙丘 2", type: "movie" });

    const fakeFetch: typeof fetch = (async () =>
      Response.json({
        results: [
          { id: 329865, title: "降临", release_date: "2016-11-11", poster_path: "/a.jpg", vote_average: 7.9, genre_ids: [878] },
          { id: 335984, title: "银翼杀手 2049", release_date: "2017-10-06", poster_path: "/b.jpg", vote_average: 8.0, genre_ids: [878] },
          { id: 157336, title: "星际穿越", release_date: "2014-11-07", poster_path: "/c.jpg", vote_average: 8.7, genre_ids: [878] },
        ],
      })) as unknown as typeof fetch;

    // Case A: Mid-generation, user watches 329865 substantively and dismisses 335984 -> withdrawn before save & return!
    let stepA = 0;
    const modelA = new MockLanguageModelV3({
      doGenerate: async () => {
        stepA += 1;
        if (stepA === 2) {
          // Simulate user watching 329865 (50s / 7200s) and dismissing 335984 while LLM is generating!
          await repo.upsertPlaybackProgress({
            accountId: "acct_1",
            tmdbId: 329865,
            mediaType: "movie",
            seasonNumber: 1,
            episodeNumber: 1,
            positionTicks: 50 * PLAYBACK_TICKS_PER_SECOND,
            durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
            played: false,
            playCount: 0,
            lastPlayedAt: "2026-12-15T10:01:00Z",
          });
          await repo.setAccountSetting(
            "acct_1",
            CUE_FEED_DISMISSED_SETTING_KEY,
            JSON.stringify(["movie:335984"]),
          );
        }
        const text =
          stepA === 1
            ? '{"angles":[{"angleLabel":"深空科幻经典","mediaKind":"movie","withGenres":[878],"withoutGenres":[],"sortBy":"vote_average.desc"}]}'
            : JSON.stringify({
                picks: [
                  { key: "movie:329865", anchorLabel: "深空科幻经典", reason: "语言学重构时间感知，镜头冷静克制。" },
                  { key: "movie:335984", anchorLabel: "深空科幻经典", reason: "雪夜与霓虹交织，摄影构图极具张力。" },
                  { key: "movie:157336", anchorLabel: "深空科幻经典", reason: "硬核天体物理与情感羁绊交汇，配乐震撼。" },
                ],
              });
        return {
          content: [{ type: "text" as const, text }],
          finishReason: { unified: "stop" as const, raw: "stop" as const },
          usage: USAGE,
          warnings: [],
        };
      },
    });

    const resultA = await loadOrGenerateCueEdition({
      repo,
      accountId: "acct_1",
      trackedStates: [seedState],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: modelA,
      nowIso: "2026-12-15T10:00:00Z",
    });

    // Both 329865 (substantively resumed mid-flight) and 335984 (dismissed mid-flight) are pruned before save & return!
    expect(resultA.units.map((u) => u.tmdbId)).toEqual([157336]);
    const savedA = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(savedA?.units.map((u) => u.tmdbId)).toEqual([157336]);

    // Case B: Mid-generation, user changes preference in workspace -> stale-preference output is neither saved nor returned!
    const repoB = new InMemoryWorkflowRepository();
    let stepB = 0;
    const modelB = new MockLanguageModelV3({
      doGenerate: async () => {
        stepB += 1;
        if (stepB === 2) {
          await editWorkspaceFromUser(repoB, "acct_1", {
            path: "MEMORY.md",
            op: "write",
            content: "## 明确避雷\n- 以后别推荐太空科幻片",
          });
        }
        const text =
          stepB === 1
            ? '{"angles":[{"angleLabel":"深空科幻经典","mediaKind":"movie","withGenres":[878],"withoutGenres":[],"sortBy":"vote_average.desc"}]}'
            : JSON.stringify({
                picks: [
                  { key: "movie:157336", anchorLabel: "深空科幻经典", reason: "硬核天体物理与情感羁绊交汇，配乐震撼。" },
                ],
              });
        return {
          content: [{ type: "text" as const, text }],
          finishReason: { unified: "stop" as const, raw: "stop" as const },
          usage: USAGE,
          warnings: [],
        };
      },
    });

    const resultB = await loadOrGenerateCueEdition({
      repo: repoB,
      accountId: "acct_1",
      trackedStates: [seedState],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: modelB,
      nowIso: "2026-12-15T10:00:00Z",
    });

    expect(resultB.units).toEqual([]);
    expect(await repoB.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();
    // Strictly 2 LLM steps (no extra runaway LLM loop!)
    expect(stepB).toBe(2);

    // Background regenerateCueEditionIfDirty also drops mid-flight stale preference output without saving
    let stepBg = 0;
    const modelBg = new MockLanguageModelV3({
      doGenerate: async () => {
        stepBg += 1;
        if (stepBg === 2) {
          await editWorkspaceFromUser(repoB, "acct_1", {
            path: "memories/taste-profile.md",
            op: "write",
            content: "# 观影口味\n- 只看轻松喜剧",
          });
        }
        const text =
          stepBg === 1
            ? '{"angles":[{"angleLabel":"深空科幻经典","mediaKind":"movie","withGenres":[878],"withoutGenres":[],"sortBy":"vote_average.desc"}]}'
            : JSON.stringify({
                picks: [
                  { key: "movie:157336", anchorLabel: "深空科幻经典", reason: "硬核天体物理与情感羁绊交汇，配乐震撼。" },
                ],
              });
        return {
          content: [{ type: "text" as const, text }],
          finishReason: { unified: "stop" as const, raw: "stop" as const },
          usage: USAGE,
          warnings: [],
        };
      },
    });
    await regenerateCueEditionIfDirty(repoB, "acct_1", {
      trackedStates: [seedState],
      accesses: [{ baseURL: "https://tmdb-proxy.mediaryscout.app/3" }],
      fetchImpl: fakeFetch,
      model: modelBg,
      nowIso: "2026-12-15T10:05:00Z",
    });
    expect(await repoB.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY)).toBeNull();

    // Dislike feedback on a seed title also prunes any cached unit anchored to that seed!
    await recordCueEditionFeedback({
      repo,
      accountId: "acct_1",
      tmdbId: 693134,
      mediaType: "movie",
      title: "沙丘 2",
      sentiment: "dislike",
    });
    const afterSeedDislike = parseStoredCueEdition(
      await repo.getAccountSetting("acct_1", CUE_FEED_EDITION_SETTING_KEY),
    );
    expect(
      afterSeedDislike?.units.some(
        (u) => u.evidence?.kind === "seed" && u.evidence.seedTmdbId === 693134,
      ),
    ).toBe(false);
  });

  it("PBT: randomized multi-unit reconciliation invariants hold across movies, series, anime, probe vs substantive progress, dismissals, and seed validity", () => {
    const nowIso = "2026-12-15T12:00:00Z";
    const issueDate = toShanghaiIssueDate(nowIso);

    const progressStateArb = fc.constantFrom<"none" | "probe" | "resume" | "watched">(
      "none",
      "probe",
      "resume",
      "watched",
    );
    const unitKindArb = fc.constantFrom<"discover" | "seed_valid" | "seed_invalid" | "library_playable" | "library_missing">(
      "discover",
      "seed_valid",
      "seed_invalid",
      "library_playable",
      "library_missing",
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            idOffset: fc.integer({ min: 1, max: 8 }),
            mediaType: fc.constantFrom<"movie" | "tv" | "anime">("movie", "tv", "anime"),
            progressState: progressStateArb,
            dismissed: fc.boolean(),
            originKind: unitKindArb,
          }),
          { minLength: 1, maxLength: 6 },
        ),
        (specs) => {
          // Deduplicate by mediaNamespace + id
          const uniqueSpecs = new Map<string, (typeof specs)[number] & { tmdbId: number }>();
          specs.forEach((s, idx) => {
            const tmdbId = 10_000 + idx * 10 + s.idOffset;
            const ns = s.mediaType === "movie" ? "movie" : "tv";
            uniqueSpecs.set(`${ns}:${tmdbId}`, { ...s, tmdbId });
          });

          const validSeed = makeTracked({ tmdbId: 500, title: "有效片库种子", type: "tv", obtainedCount: 3 });
          const unobtainedProbeSeed = makeTracked({
            tmdbId: 501,
            title: "未入库秒开假种子",
            type: "movie",
            obtainedCount: 0,
          });

          const trackedStates: TrackedSeasonState[] = [validSeed, unobtainedProbeSeed];
          const libraryEntries: CinemaPosterEntry[] = [];
          const progressRows: PlaybackProgress[] = [
            {
              accountId: "acct_1",
              tmdbId: 501,
              mediaType: "movie",
              seasonNumber: 1,
              episodeNumber: 1,
              positionTicks: 4 * PLAYBACK_TICKS_PER_SECOND,
              durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
              played: false,
              playCount: 0,
              lastPlayedAt: nowIso,
            },
          ];
          const dismissedKeys: string[] = [];
          const units: StoredCueEdition["units"] = [];
          const expectedSurvivors: number[] = [];

          for (const [nsKey, s] of uniqueSpecs.entries()) {
            if (s.dismissed) dismissedKeys.push(nsKey);
            if (s.progressState === "probe") {
              progressRows.push({
                accountId: "acct_1",
                tmdbId: s.tmdbId,
                mediaType: s.mediaType,
                seasonNumber: 1,
                episodeNumber: 1,
                positionTicks: 6 * PLAYBACK_TICKS_PER_SECOND,
                durationTicks: 3600 * PLAYBACK_TICKS_PER_SECOND,
                played: false,
                playCount: 0,
                lastPlayedAt: nowIso,
              });
            } else if (s.progressState === "resume") {
              progressRows.push({
                accountId: "acct_1",
                tmdbId: s.tmdbId,
                mediaType: s.mediaType,
                seasonNumber: 1,
                episodeNumber: 1,
                positionTicks: 120 * PLAYBACK_TICKS_PER_SECOND,
                durationTicks: 3600 * PLAYBACK_TICKS_PER_SECOND,
                played: false,
                playCount: 0,
                lastPlayedAt: nowIso,
              });
            } else if (s.progressState === "watched") {
              progressRows.push({
                accountId: "acct_1",
                tmdbId: s.tmdbId,
                mediaType: s.mediaType,
                seasonNumber: 1,
                episodeNumber: 1,
                positionTicks: 0,
                durationTicks: 3600 * PLAYBACK_TICKS_PER_SECOND,
                played: true,
                playCount: 1,
                lastPlayedAt: nowIso,
              });
            }

            if (s.originKind === "library_playable") {
              libraryEntries.push(
                makePosterEntry({ tmdbId: s.tmdbId, title: `作品${s.tmdbId}`, type: s.mediaType, obtainedEpisodes: 1 }),
              );
            }

            const evidence =
              s.originKind === "discover"
                ? ({ kind: "discover" } as const)
                : s.originKind === "seed_valid"
                  ? ({ kind: "seed", seedTmdbId: 500, seedMediaType: "tv" } as const)
                  : s.originKind === "seed_invalid"
                    ? ({ kind: "seed", seedTmdbId: 501, seedMediaType: "movie" } as const)
                    : ({ kind: "library_unplayed" } as const);

            const anchorLabel =
              s.originKind === "seed_valid"
                ? "关联自《错误旧名》"
                : s.originKind === "seed_invalid"
                  ? "关联自《未入库秒开假种子》"
                  : s.originKind.startsWith("library_")
                    ? "片库现片 · 尚未观看"
                    : "口碑精选";

            units.push({
              tmdbId: s.tmdbId,
              mediaType: s.mediaType,
              title: `作品${s.tmdbId}`,
              year: 2024,
              posterPath: null,
              anchorLabel,
              reason: "测试推荐理由文本足够长度。",
              evidence,
            });

            const hasSubstantive = s.progressState === "resume" || s.progressState === "watched";
            const originOk =
              s.originKind === "discover" ||
              s.originKind === "seed_valid" ||
              s.originKind === "library_playable";
            if (!s.dismissed && !hasSubstantive && originOk) {
              expectedSurvivors.push(s.tmdbId);
            }
          }

          const reconciled = reconcileStoredCueEdition(
            {
              generatedAt: nowIso,
              issueDate,
              stateFingerprint: "fp_state",
              preferenceFingerprint: "fp_pref",
              source: "llm",
              units,
            },
            {
              nowIso,
              preferenceFingerprint: "fp_pref",
              stateFingerprint: "fp_state",
              trackedStates,
              libraryEntries,
              progressRows,
              dismissedKeys,
            },
          );

          if (expectedSurvivors.length === 0) {
            expect(reconciled).toBeNull();
          } else {
            expect(reconciled?.units.map((u) => u.tmdbId)).toEqual(expectedSurvivors);
            for (const u of reconciled?.units ?? []) {
              if (u.evidence?.kind === "seed") {
                expect(u.anchorLabel).toBe("关联自《有效片库种子》");
              }
            }
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});
