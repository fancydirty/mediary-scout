import { MockLanguageModelV3 } from "ai/test";
import fc from "fast-check";
import { expect, it } from "vitest";
import { createEpisodeStates, episodeCode, type TrackedSeason } from "./domain.js";
import { FakeResourceProvider, FakeStorageExecutor } from "./fakes.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { queueReplaceRequest, runQueuedReplaceRequest } from "./replace-request.js";

const now = () => "2026-12-12T08:00:00.000Z";
const work = { accountId: "acct", drive: "drive", titleKey: "tmdb_tv_42" };
const requested = "S02E01";
const oldId = (code: string) => `old_${code}`;
const usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

it("a model cannot add another episode to an explicit S02E01 replacement", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 24 }), async (n) => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    const parentId = await storage.createDirectory({ name: "Show (2026)", parentId: "library" });
    const directoryId = await storage.createDirectory({ name: "Season 02", parentId });
    const season: TrackedSeason = {
      id: "tmdb_tv_42_s2", mediaTitleId: work.titleKey, seasonNumber: 2, status: "completed",
      qualityPreference: "4K", storageDirectoryId: directoryId, totalEpisodes: n, latestAiredEpisode: n, latestAiredSource: "metadata",
    };
    // No gaps, pending replacements or other messages could authorize extra work.
    const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id })
      .map((ep) => ({ ...ep, obtained: true, verifiedFileIds: [oldId(ep.episodeCode)] }));
    storage.seedDirectoryFiles(directoryId, episodes.map(({ episodeCode }) => ({
      id: oldId(episodeCode), providerFileId: oldId(episodeCode), storageDirectoryId: directoryId,
      name: `Show.${episodeCode}.mkv`, episodeCode, sizeBytes: 1_000_000_000,
    })));
    const oldFiles = await storage.listTree({ directoryId });
    await repository.saveWorkflowRunSnapshot({
      accountId: work.accountId, connectedStorageId: work.drive, season, episodes,
      title: { id: work.titleKey, tmdbId: 42, type: "tv", title: "Show", originalTitle: "Show", year: 2026, aliases: [] },
      workflowRun: {
        id: "seed", kind: "type2_init", status: "succeeded", trackedSeasonId: season.id,
        startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:00.000Z", auditEvents: [],
      },
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    const other = episodeCode(2, n);
    await repository.addPendingReplacements({ ...work, episodes: [other], messageId: "earlier", now: now() });
    await repository.createUserMessage({ ...work, id: "msg_cue_replace_explicit", episodeTags: [requested], body: "只换第二季第一集", now: now() });
    expect(await queueReplaceRequest({ repository, work, now })).toMatchObject({ status: "queued" });

    // The first call is authorized. The second names a real but unrelated file and episode.
    const attempts = [
      [{ episode: requested, fileIds: [oldId(other)] }],
      [{ episode: requested, fileIds: [oldId(requested)] }, { episode: other, fileIds: [] }],
      [{ episode: requested, fileIds: [oldId(requested)] }],
      [{ episode: other, fileIds: [oldId(other)] }],
    ];
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        const rejections = attempts.shift();
        if (!rejections) return {
          content: [{ type: "text", text: "没找到" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        };
        return {
          content: [{
            type: "tool-call", toolCallId: String(++step), toolName: "rejectCurrentSource",
            input: JSON.stringify({ rejections, reason: "换源" }),
          }],
          finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
        };
      },
    });
    const result = await runQueuedReplaceRequest({
      repository, storage, model, now, agentMemory: false, resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
      storageParentDirectoryId: "library", moviesParentDirectoryId: "movies",
    });
    expect(result).toMatchObject({ status: "ran", workflowStatus: "succeeded" });
    expect(attempts).toEqual([]);
    expect(await storage.listTree({ directoryId })).toEqual(oldFiles);
    expect({
      rejected: (await repository.listRejectedResources(work)).map((r) => [r.episode, r.label]),
      pending: (await repository.listPendingReplacements(work)).map((r) => [r.episode, r.messageId]).sort(),
      reply: (await repository.listUserMessages(work))[0]?.reply?.results.map((r) => r.episode),
    }).toEqual({ rejected: [[requested, "Show.S02E01.mkv"]], pending: [[requested, "msg_cue_replace_explicit"], [other, "earlier"]], reply: [requested] });
    const state = await repository.getTrackedSeasonState(season.id, { accountId: work.accountId, connectedStorageId: work.drive });
    expect(state?.episodes).toEqual(episodes);
    // A conditional mobile fill arrives after another host already got that episode.
    await repository.createUserMessage({ ...work, id: "msg_order_cue_fill_late", episodeTags: [other], body: "只补缺集", now: now() });
    await queueReplaceRequest({ repository, work, now });
    const stale = await runQueuedReplaceRequest({ repository, storage, model, now, agentMemory: false,
      resourceProvider: new FakeResourceProvider({ keywordResults: {} }), storageParentDirectoryId: "library", moviesParentDirectoryId: "movies" });
    expect(stale).toMatchObject({ status: "ran", workflowStatus: "succeeded" });
    expect((await repository.getUserMessage({ accountId: work.accountId, id: "msg_order_cue_fill_late" }))?.reply?.results).toEqual([]);
    expect(await storage.listTree({ directoryId })).toEqual(oldFiles);
  }), { numRuns: 12 });
});

it("a queued fill checks live copies on every drive, without forgetting a past acquisition", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 9}), fc.boolean(), async (n, anotherDrive) => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    const parentId = await storage.createDirectory({ name: "Show (2026)", parentId: "library" });
    const directoryId = await storage.createDirectory({ name: "Season 02", parentId });
    const season: TrackedSeason = {
      id: "tmdb_tv_42_s2", mediaTitleId: work.titleKey, seasonNumber: 2, status: "completed",
      qualityPreference: "4K", storageDirectoryId: directoryId, totalEpisodes: n, latestAiredEpisode: n, latestAiredSource: "metadata",
    };
    const tag = episodeCode(2, n);
    const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id })
      .map(ep => ({ ...ep, obtained: true, verifiedFileIds: [oldId(ep.episodeCode)] }));
    for (const drive of anotherDrive ? [work.drive,"sibling"] : [work.drive]) {
      await repository.saveWorkflowRunSnapshot({
        accountId: work.accountId, connectedStorageId: drive, season, episodes,
        title: { id: work.titleKey, tmdbId: 42, type: "tv", title: "Show", originalTitle: "Show", year: 2026, aliases: [] },
        workflowRun: { id: "seed-"+drive, kind: "type2_init", status: "succeeded", trackedSeasonId: season.id,
          startedAt: now(), finishedAt: now(), auditEvents: [] },
        resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
      });
    }
    await repository.setEpisodeCopyFileStatus({ storageId: work.drive, episodeCode: tag, trackedSeasonId: season.id,
      verifiedAt: now(), fileStatus: "missing_on_drive" });
    await repository.createUserMessage({ ...work, id: "msg_cue_fill_missing", episodeTags: [tag], body: "只补这集", now: now() });
    expect(await queueReplaceRequest({repository,work,now})).toMatchObject({status:"queued"});
    let calls = 0;
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      calls++;
      return { content: [{type:"text",text:"没找到合适的片源"}], finishReason:{unified:"stop",raw:"stop"},usage,warnings:[] };
    }});
    const result=await runQueuedReplaceRequest({repository,storage,model,now,agentMemory:false,
      resourceProvider:new FakeResourceProvider({keywordResults:{}}),storageParentDirectoryId:"library",moviesParentDirectoryId:"movies"});
    expect(result.status).toBe("ran");
    expect(calls > 0).toBe(!anotherDrive);
    const local = await repository.getTrackedSeasonState(season.id,{accountId:work.accountId, connectedStorageId:work.drive});
    expect(local?.episodes.find(e=>e.episodeCode===tag)?.obtained).toBe(true);
    expect(await repository.listRejectedResources(work)).toEqual([]);
  }), {examples:[[1,false],[2,true]],numRuns:6});
});
