import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { MockLanguageModelV3 } from "ai/test";
import { createEpisodeStates, episodeCode, FakeResourceProvider, InMemoryWorkflowRepository, setVirtualEmbyEnabled } from "@media-track/workflow";
import { clearCueActionIdempotencyCacheForTests, executeCueAction } from "./execute-action";
import { checkCueResources } from "./resource-check";

const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));
vi.mock("server-only", () => ({}));
vi.mock("../workflow-runtime", async (load) => ({
  ...await load<typeof import("../workflow-runtime")>(),
  getWorkflowRepository: () => state.repo!,
}));

const accountId = "acct_default";
const scope = { accountId, connectedStorageId: null };
const title = {
  id: "tmdb_tv_283428", tmdbId: 283428, type: "anime" as const,
  title: "冰之城墙", originalTitle: "氷の城壁", year: 2026, aliases: [],
};
const input = { action: "replace_source", mediaType: title.type, tmdbId: title.tmdbId, title: title.title, reason: "换一版" } as const;
const createdAt = "2026-12-12T00:00:00.000Z";

async function library() {
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
  clearCueActionIdempotencyCacheForTests();
  const repo = state.repo = new InMemoryWorkflowRepository();
  for (const seasonNumber of [1, 2]) {
    const connectedStorageId = "cs_" + seasonNumber;
    await repo.upsertConnectedStorage({ id: connectedStorageId, provider: "pan115", providerUid: String(seasonNumber),
      accountId, payload: {}, createdAt });
    const season = { id: title.id + "_s" + seasonNumber, mediaTitleId: title.id, seasonNumber, totalEpisodes: 14,
      latestAiredEpisode: seasonNumber === 1 ? 14 : 11, latestAiredSource: "metadata" as const, status: "active" as const,
      qualityPreference: "4K" as const, storageDirectoryId: "dir-" + seasonNumber };
    const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id })
      .map((e, i) => i < season.latestAiredEpisode ? { ...e, obtained: true, verifiedFileIds: ["original-" + e.episodeCode] } : e);
    await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId, title, season, episodes,
      workflowRun: { id: "initial-" + seasonNumber, kind: "type2_init", status: "succeeded", trackedSeasonId: season.id,
        startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
      notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [] });
  }
  return repo;
}

afterEach(() => vi.unstubAllEnvs());
describe("Cue only checks resources", () => {
  it("does not advertise a playable episode when direct playback is off on the web", async () => {
    const repo = await library();
    const provider = new FakeResourceProvider({ keywordResults: { [title.title]: [] } });
    const target = { tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 2, episodeNumber: 1 };
    expect(await checkCueResources({ repo, accountId, provider, target })).toMatchObject({ obtained: true, playable: false });
    await setVirtualEmbyEnabled(repo, true);
    expect(await checkCueResources({ repo, accountId, provider, target })).toMatchObject({ obtained: true, playable: true });
    expect(await repo.listActiveWorkflowRuns(scope)).toHaveLength(0);
  });

  it("keeps looking past the first hundred titles and never asserts absence after a bounded scan", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 198 }), async position => {
      const repo = await library();
      const target = { tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 2, episodeNumber: 11 };
      const provider = new FakeResourceProvider({ keywordResults: { [title.title]: Array.from({ length: position + 1 },
        (_, i) => ({ title: i === position ? "limited-edition" : "filler-" + i })) } });
      const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => ({
        content: [{ type: "text", text: JSON.stringify(prompt).includes("limited-edition") ? JSON.stringify([position - 99]) : "[]" }],
        finishReason: { unified: "stop", raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      }) });
      const reserve = vi.spyOn(repo, "reserveWorkflowRun");
      expect(await checkCueResources({ repo, accountId, target, provider, model })).toMatchObject({ status: "found", count: 1 });
      expect(model.doGenerateCalls).toHaveLength(2);
      const long = new FakeResourceProvider({ keywordResults: { [title.title]: Array.from({ length: 301 }, (_, i) => ({ title: "row-" + i })) } });
      expect(await checkCueResources({ repo, accountId, target, provider: long, model })).toMatchObject({ status: "inconclusive", count: 0 });
      expect(model.doGenerateCalls).toHaveLength(5);
      expect(reserve).not.toHaveBeenCalled();
    }), { numRuns: 6 });
  });

  it.each(["found", "empty", "unconfigured", "unavailable", "unverified"] as const)(
    "distinguishes %s from what has aired and what plays without writing anything", async state => {
      const repo = await library();
      await setVirtualEmbyEnabled(repo, true);
      vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
      const before = await repo.listTrackedSeasonStates(scope);
      const provider = new FakeResourceProvider({ keywordResults: { [title.title]: state === "empty" ? [] :
        [{ title: "同名电影" }, { title: "冰之城墙 第 2 季 01-11" }] } });
      const search = vi.spyOn(provider, "search");
      if (state === "unavailable") search.mockRejectedValueOnce(new Error("private URL"));
      if (state === "unconfigured") search.mockResolvedValueOnce({ id: "x", createdAt, keyword: title.title, provider: "unconfigured", candidates: [] });
      const reserve = vi.spyOn(repo, "reserveWorkflowRun");
      const create = vi.spyOn(repo, "createUserMessage");
      const model = new MockLanguageModelV3({ doGenerate: async () => ({
        content: [{ type: "text", text: state === "unverified" ? "[55]" : "[2]" }],
        finishReason: { unified: "stop", raw: undefined }, warnings: [],
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      }) });
      const result = await checkCueResources({ repo, accountId, provider, model,
        target: { tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 2 } });
      expect(search).toHaveBeenCalledWith({ keyword: title.title, episode: 11, mediaContext: { tmdbId: title.tmdbId, mediaType: title.type, season: 2, year: title.year } });
      expect(result).toMatchObject({ status: state === "unverified" ? "unavailable" : state,
        count: state === "found" ? 1 : 0, episodeNumber: 11, aired: true, obtained: true, playable: true, busy: false });
      expect(JSON.stringify(result)).not.toMatch(/同名电影|private URL|original-|providerPayload/);
      expect(reserve).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(await repo.listTrackedSeasonStates(scope)).toEqual(before);
    });
});
describe("Cue episode replacement", () => {
  it("an explicit fill can restore a deleted episode, while an inquiry and a late copy never dispatch", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 11 }), fc.boolean(), async (episodeNumber, restored) => {
      const repo = await library();
      const code = episodeCode(2, episodeNumber);
      const trackedSeasonId = title.id + "_s2";
      const target = { tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 2, episodeNumber };
      await repo.setEpisodeCopyFileStatus({ trackedSeasonId, storageId: "cs_2", episodeCode: code,
        verifiedAt: createdAt, fileStatus: "missing_on_drive" });
      const provider = new FakeResourceProvider({ keywordResults: { [title.title]: [] } });
      expect(await checkCueResources({ repo, accountId, target, provider })).toMatchObject({ obtained: false, playable: false });
      expect(await repo.listActiveWorkflowRuns(scope)).toHaveLength(0);
      if (restored) {
        await repo.upsertEpisodeCopies([{ storageId: "cs_2", trackedSeasonId, episodeCode: code, fileIds: ["restored"],
          fileStatus: "present", quality: null, sizeBytes: 100, runId: "restore", recordedAt: createdAt }]);
      }
      const action = await executeCueAction({ accountId, scope, input: { ...input, ...target, fillMissing: true } });
      expect(action.status).toBe(restored ? "already_tracked" : "queued");
      const messages = await repo.listUserMessages({ accountId, drive: "cs_2", titleKey: title.id });
      expect(messages).toMatchObject(restored ? [] : [{ id: expect.stringMatching(/^msg_cue_fill_/), episodeTags: [code] }]);
      const episode = (await repo.getTrackedSeasonState(trackedSeasonId, scope))?.episodes.find(e => e.episodeCode === code);
      expect(episode?.obtained).toBe(true);
    }), { examples: [[2, false], [2, true]], numRuns: 8 });
  });

  it("keeps season identity across drives and retries, without changing inventory", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 11 }), async episodeNumber => {
      const repo = await library();
      const before = await repo.listTrackedSeasonStates(scope);
      const target = { accountId, scope, toolCallId: "turn-1", input: { ...input, seasonNumber: 2, episodeNumber } };
      const first = await executeCueAction(target);
      expect(first.status).toBe("queued");
      expect((await executeCueAction(target)).deduplicated).toBe(true);
      expect(await repo.listUserMessages({ accountId, drive: "cs_1", titleKey: title.id })).toEqual([]);
      const messages = await repo.listUserMessages({ accountId, drive: "cs_2", titleKey: title.id });
      expect(messages).toMatchObject([{ episodeTags: [episodeCode(2, episodeNumber)], urgent: true }]);
      expect(first.message).toContain("第 2 季第 " + episodeNumber + " 集");
      const inventory = (rows: typeof before) => rows.map(row => row.episodes);
      expect(inventory(await repo.listTrackedSeasonStates(scope))).toEqual(inventory(before));
    }), { examples: [[1]], numRuns: 12 });
  });

  it.each([{ episodeNumber: 1 }, { seasonNumber: 2, episodeNumber: 15 },
    { seasonNumber: 3, episodeNumber: 1 }, { seasonNumber: 2, episodeNumber: 1, storageId: "cs_1" },
  ])("never widens an invalid target %j to the whole work", async target => {
    const repo = await library();
    const createMessage = vi.spyOn(repo, "createUserMessage");
    const reserve = vi.spyOn(repo, "reserveWorkflowRun");
    expect((await executeCueAction({ accountId, scope, input: { ...input, ...target } })).ok).toBe(false);
    expect(createMessage).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });
});
