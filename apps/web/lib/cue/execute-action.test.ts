import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryWorkflowRepository,
  SYNC_LOCAL_CONFIG_KEY,
  buildTitleIntentNoteSettingKey,
  createEpisodeStates,
  reserveMovie,
} from "@media-track/workflow";

const queueCandidateTrackingMock = vi.fn();
const queueCandidateSeriesMock = vi.fn();
const createSubtitleProviderMock = vi.fn();
const ingestSubtitleMock = vi.fn();
const ingestUploadedSubtitleMock = vi.fn();
const rankSubtitleCandidatesMock = vi.fn();
const state = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null }));

vi.mock("server-only", () => ({}));
vi.mock("@media-track/workflow", async () => {
  const actual = await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow");
  return {
    ...actual,
    createSubtitleProviderFromConfig: (...args: unknown[]) => createSubtitleProviderMock(...args),
    ingestAssrtSubtitlePackage: (...args: unknown[]) => ingestSubtitleMock(...args),
    ingestUploadedSubtitlePayload: (...args: Parameters<typeof actual.ingestUploadedSubtitlePayload>) =>
      ingestUploadedSubtitleMock(...args),
  };
});

vi.mock("./subtitle-pick", async () => {
  const actual = await vi.importActual<typeof import("./subtitle-pick")>("./subtitle-pick");
  return {
    ...actual,
    rankSubtitleCandidates: (...args: Parameters<typeof actual.rankSubtitleCandidates>) =>
      rankSubtitleCandidatesMock(...args),
  };
});

vi.mock("../workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
  return {
    ...actual,
    getWorkflowRepository: () => state.repo!,
    queueCandidateTracking: (...args: unknown[]) => queueCandidateTrackingMock(...args),
    queueCandidateSeries: (...args: unknown[]) => queueCandidateSeriesMock(...args),
    resolveAgentModelConfig: async () => ({ baseURL: "", modelId: "", apiKey: "" }),
  };
});

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { saveMuseAttachment } from "./attachments-store";
import {
  buildMuseActionToolCallKey,
  clearMuseActionIdempotencyCacheForTests,
  executeMuseAction,
} from "./execute-action";

const SAMPLE_INPUT = {
  action: "acquire_movie" as const,
  tmdbId: 693134,
  mediaType: "movie" as const,
  title: "沙丘2",
};

describe("executeMuseAction single-key durable CAS lock", () => {
  beforeEach(() => {
    clearMuseActionIdempotencyCacheForTests();
    queueCandidateTrackingMock.mockReset();
    queueCandidateSeriesMock.mockReset();
    createSubtitleProviderMock.mockReset();
    ingestSubtitleMock.mockReset();
    ingestUploadedSubtitleMock.mockReset();
    rankSubtitleCandidatesMock.mockReset();
    state.repo = new InMemoryWorkflowRepository();
  });

  it.each(["acquire_movie", "acquire_series", "replace_source"] as const)("blocks %s without any search route before recording intents or queueing", async (action) => {
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
    vi.stubEnv("MEDIA_TRACK_EXA_MCP", "0");
    for (const key of ["PANSOU_BASE_URL", "HAISOU_API_KEY", "PROWLARR_BASE_URL", "PROWLARR_API_KEY"]) vi.stubEnv(key, undefined);
    try {
      const repo = state.repo!;
      const accountId = "acct_discovery";
      const connectedStorageId = "cs_1";
      const scope = { accountId, connectedStorageId };
      await repo.upsertConnectedStorage({ id: connectedStorageId, accountId, provider: "pan115", providerUid: "1", payload: { cookie: "fake" }, createdAt: "2026-01-01T00:00:00Z" });
      if (action === "replace_source") {
        await reserveMovie({ ...scope, repository: repo, title: {
          id: `tmdb_movie_${SAMPLE_INPUT.tmdbId}`, tmdbId: SAMPLE_INPUT.tmdbId, type: "movie", title: "沙丘2", originalTitle: "Dune", year: 2024, aliases: [],
        } });
      }
      const reserve = vi.spyOn(repo, "reserveWorkflowRun");
      const createMessage = vi.spyOn(repo, "createUserMessage");
      const mediaType = action === "acquire_series" ? "tv" : "movie";
      const result = await executeMuseAction({ accountId, scope, input: { ...SAMPLE_INPUT, action, mediaType, reason: "找更清晰的版本" } });
      expect(result).toEqual({ ok: false, status: "failed", httpStatus: 409, sourceSetup: "configure", message: expect.stringContaining("设置 → 网盘与片源") });
      expect(await repo.getAccountSetting(accountId, buildTitleIntentNoteSettingKey(mediaType, SAMPLE_INPUT.tmdbId))).toBeNull();
      expect(createMessage).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(queueCandidateTrackingMock).not.toHaveBeenCalled();
      expect(queueCandidateSeriesMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([["primary", "configure"], ["follower", "managed"]] as const)(
    "routes missing group sources to the responsible device (%s)", async (role, sourceSetup) => {
      const accountId = "acct_sync";
      const repo = state.repo!;
      const connectedStorageId = "sync-drive";
      await repo.upsertConnectedStorage({ id: connectedStorageId, provider: "quark", providerUid: "user", accountId,
        payload: { cookie: "local" }, createdAt: "2026-12-17T00:00:00Z" });
      await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role, deviceId: "pc" }));
      queueCandidateTrackingMock.mockResolvedValueOnce({ status: "unsupported", code: "no_connector_in_group", message: "主设备未配置。" });
      const result = await executeMuseAction({ accountId, scope: { accountId, connectedStorageId }, input: SAMPLE_INPUT });
      expect(result).toMatchObject({ ok: false, sourceSetup });
    });

  it("keeps the actual group refusal if a later diagnostic read fails", async () => {
    const accountId = "acct_sync";
    const repo = state.repo!;
    await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ enabled: true, role: "primary", deviceId: "pc" }));
    queueCandidateTrackingMock.mockImplementationOnce(async () => {
      vi.spyOn(repo, "listConnectedStorages").mockRejectedValueOnce(new Error("private details"));
      return { status: "unsupported", code: "no_connector_in_group", message: "主设备未配置。" };
    });
    const result = await executeMuseAction({ accountId, scope: { accountId, connectedStorageId: null }, input: SAMPLE_INPUT });
    expect(result).toEqual({ ok: false, status: "unsupported", httpStatus: 409, message: "主设备未配置。" });
  });

  it("blocks a racing retry across worker settlement of aborted_uncertain via single-key CAS", async () => {
    const baseRepo = state.repo!;
    const accountId = "acct_race";
    const toolCallId = "tc_aborted_race";
    const key = `muse:tool_call:${buildMuseActionToolCallKey(toolCallId, SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`;

    const ac1 = new AbortController();
    let releaseSideEffect1!: () => void;
    const sideEffect1Started = new Promise<void>((resolve) => {
      queueCandidateTrackingMock.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseSideEffect1 = r;
        });
        return { status: "unsupported", message: "aborted" };
      });
    });

    const worker1Promise = executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
      signal: ac1.signal,
    });

    await sideEffect1Started;

    // Simulate a second worker racing while Worker 1 is still active -> 409 already_in_progress
    clearMuseActionIdempotencyCacheForTests();
    const midFlight = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(midFlight.ok).toBe(false);
    expect(midFlight.status).toBe("already_in_progress");
    expect(midFlight.httpStatus).toBe(409);

    // Worker 1 aborts in flight -> permanently locks the single key as `aborted_uncertain`
    ac1.abort(new Error("lease_lost"));
    releaseSideEffect1();
    const res1 = await worker1Promise;
    expect(res1.ok).toBe(false);
    expect(res1.status).toBe("aborted_in_flight");
    expect(res1.httpStatus).toBe(503);

    // Subsequent retry on another worker permanently observes `aborted_uncertain` (never expires!)
    clearMuseActionIdempotencyCacheForTests();
    const res2 = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("aborted_in_flight");
    expect(res2.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);

    const stored = await baseRepo.getAccountSetting(accountId, key);
    expect(stored).toContain('"state":"aborted_uncertain"');
  });

  it("fails closed on empty string and malformed persisted lock records", async () => {
    const repo = state.repo!;
    const accountId = "acct_malformed";

    // Empty string "" is a present malformed lock (not absent null!)
    await repo.setAccountSetting(
      accountId,
      `muse:tool_call:${buildMuseActionToolCallKey("tc_empty", SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`,
      "",
    );
    const resEmpty = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: "tc_empty",
    });
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.status).toBe("aborted_in_flight");
    expect(resEmpty.httpStatus).toBe(503);

    // Malformed JSON missing ok/httpStatus also fails closed
    await repo.setAccountSetting(
      accountId,
      `muse:tool_call:${buildMuseActionToolCallKey("tc_bad_json", SAMPLE_INPUT.action, SAMPLE_INPUT.tmdbId)}`,
      JSON.stringify({ state: "aborted_uncertain", result: { status: "wrong" } }),
    );
    const resBad = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: "tc_bad_json",
    });
    expect(resBad.ok).toBe(false);
    expect(resBad.status).toBe("aborted_in_flight");
    expect(resBad.httpStatus).toBe(503);
    expect(queueCandidateTrackingMock).not.toHaveBeenCalled();
  });

  it("binds idempotency to (toolCallId, action, tmdbId) so reused toolCallIds never suppress a different title", async () => {
    const accountId = "acct_reused_id";
    const reusedToolCallId = "call_reused_1";

    queueCandidateTrackingMock.mockResolvedValue({ status: "queued" });

    // 1. Movie A executes
    const rA1 = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 693134, mediaType: "movie", title: "沙丘2" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rA1.ok).toBe(true);
    expect(rA1.deduplicated).toBeUndefined();

    // 2. Same (toolCallId, action, tmdbId) -> deduplicated
    const rA2 = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 693134, mediaType: "movie", title: "沙丘2" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rA2.ok).toBe(true);
    expect(rA2.deduplicated).toBe(true);
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);

    // 3. Same toolCallId & action, DIFFERENT movie (tmdbId 157336) -> MUST NOT be suppressed!
    const rB = await executeMuseAction({
      input: { action: "acquire_movie", tmdbId: 157336, mediaType: "movie", title: "星际穿越" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId: reusedToolCallId,
    });
    expect(rB.ok).toBe(true);
    expect(rB.deduplicated).toBeUndefined();
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(2);
  });

  it("allows clean retry after pre-side-effect failure releases lock to `released` state", async () => {
    const accountId = "acct_release";
    const toolCallId = "tc_retry_ok";

    // First attempt fails BEFORE any side effect (invalid storageId)
    const first = await executeMuseAction({
      input: { ...SAMPLE_INPUT, storageId: "nonexistent_drive" },
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(first.ok).toBe(false);
    expect(first.status).toBe("invalid_storage");

    // Second attempt succeeds cleanly because lock transitioned to `released`
    clearMuseActionIdempotencyCacheForTests();
    queueCandidateTrackingMock.mockResolvedValueOnce({ status: "queued" });
    const second = await executeMuseAction({
      input: SAMPLE_INPUT,
      accountId,
      scope: { accountId, connectedStorageId: null },
      toolCallId,
    });
    expect(second.ok).toBe(true);
    expect(second.status).toBe("queued");
    expect(queueCandidateTrackingMock).toHaveBeenCalledTimes(1);
  });

  it("forwards a normalized title intent to the acquisition router without writing it on the ordering device", async () => {
    const repo = state.repo!;
    const accountId = "acct_intent_note";
    queueCandidateTrackingMock.mockResolvedValueOnce({ status: "dispatched_to_peer", peer: { label: "客厅电脑", deviceId: "pc" }, ticketKey: "order" });

    const movieRes = await executeMuseAction({
      input: {
        action: "acquire_movie",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        reason: "  要 4K HDR10\n不要国配  ",
      },
      accountId,
      scope: { accountId, connectedStorageId: null },
    });
    expect(movieRes).toMatchObject({ ok: true, status: "dispatched_to_peer", httpStatus: 202, message: expect.stringContaining("客厅电脑") });
    expect(queueCandidateTrackingMock).toHaveBeenLastCalledWith("tmdb_movie_693134", undefined, accountId, { title: "沙丘2", note: "要 4K HDR10 不要国配" });
    expect(await repo.getAccountSetting(accountId, "title_intent_note:movie:693134")).toBeNull();

    queueCandidateSeriesMock.mockResolvedValueOnce({ status: "unsupported", message: "网盘掉线" });
    const unsupportedRes = await executeMuseAction({
      input: {
        action: "acquire_series",
        tmdbId: 95479,
        mediaType: "anime",
        title: "咒术回战",
        reason: "只要 1080p 简日双语",
      },
      accountId,
      scope: { accountId, connectedStorageId: null },
    });
    expect(unsupportedRes.ok).toBe(false);
    expect(queueCandidateSeriesMock).toHaveBeenLastCalledWith("tmdb_tv_95479_s1", undefined, accountId,
      { title: "咒术回战", mediaType: "anime", note: "只要 1080p 简日双语" });
    expect(await repo.getAccountSetting(accountId, "title_intent_note:anime:95479")).toBeNull();
    queueCandidateTrackingMock.mockResolvedValueOnce({ status: "queued" });
    await executeMuseAction({
      input: {
        action: "acquire_movie",
        tmdbId: 157336,
        mediaType: "movie",
        title: "星际穿越",
        reason: "   ",
      },
      accountId,
      scope: { accountId, connectedStorageId: null },
    });
    expect(queueCandidateTrackingMock).toHaveBeenLastCalledWith("tmdb_movie_157336", undefined, accountId, { title: "星际穿越" });
    expect(await repo.getAccountSetting(accountId, "title_intent_note:movie:157336")).toBeNull();
  });

  it.each(["tv", "anime"] as const)("requires a season for an episode of %s", async (mediaType) => {
    const input = { action: "fetch_subtitles" as const, tmdbId: 123, mediaType, title: "Test", episodeNumber: 1 };
    const accountId = "acct_sub_pick";
    await expect(executeMuseAction({ input, accountId, scope: { accountId, connectedStorageId: null } }))
      .resolves.toMatchObject({ ok: false, status: "invalid_subtitle_scope", httpStatus: 400 });
    expect(createSubtitleProviderMock).not.toHaveBeenCalled();
  });

  it.each(["movie", "tv"] as const)("fetch_subtitles sends %s context and tries ranked candidates in sequence", async (mediaType) => {
    const repo = state.repo!;
    const accountId = "acct_sub_pick";
    await repo.setAccountSetting(accountId, "assrt_token", "tok_test");
    await repo.upsertUserMemory({
      id: "m_lang",
      accountId,
      key: "language:bilingual",
      content: "偏好繁体双语 ASS 字幕",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await repo.upsertUserMemory({
      id: "m_taste",
      accountId,
      key: "taste:scifi",
      content: "喜欢硬科幻",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const detailOrder: number[] = [];
    createSubtitleProviderMock.mockReturnValue({
      search: async () => [
        { id: 101, title: "First.srt", lang: "简体", source: "assrt", voteScore: 10 },
        { id: 202, title: "[TS字幕组] Second.ass", lang: "繁体双语", source: "assrt", voteScore: 20 },
        { id: 303, title: "Third.ass", lang: "繁体双语", source: "assrt", voteScore: 15 },
      ],
      detail: async (id: number) => {
        detailOrder.push(id);
        return [{ fileName: `sub_${id}.ass`, url: `https://example.com/${id}.ass` }];
      },
    });

    rankSubtitleCandidatesMock.mockResolvedValue({
      orderedIds: ["202", "303"],
      usedLlm: true,
      rationale: "匹配繁体双语",
    });

    // First candidate (202) fails ingest -> falls back to second candidate (303) which succeeds
    ingestSubtitleMock
      .mockResolvedValueOnce({ status: "failed", landedCount: 0, deduplicatedCount: 0, error: "bad archive" })
      .mockResolvedValueOnce({ status: "succeeded", landedCount: 1, deduplicatedCount: 0 });

    const res = await executeMuseAction({
      input: {
        action: "fetch_subtitles",
        tmdbId: 693134,
        mediaType,
        title: "沙丘2",
        reason: "请找繁体双语特效字幕",
        ...(mediaType === "tv" ? { seasonNumber: 2, episodeNumber: 4 } : {}),
      },
      accountId,
      scope: { accountId, connectedStorageId: null },
    });

    expect(res.ok).toBe(true);
    expect(res.landedCount).toBe(1);
    expect(createSubtitleProviderMock).toHaveBeenCalledWith(expect.objectContaining({
      tmdbId: 693134, mediaType, ...(mediaType === "tv" ? { seasonNumber: 2, episodeNumber: 4 } : {}),
    }));
    if (mediaType === "tv") {
      expect(ingestSubtitleMock).toHaveBeenCalledWith(expect.objectContaining({ matchEpisodeCode: "S02E04" }));
      expect(ingestSubtitleMock.mock.calls[0]?.[0]).not.toHaveProperty("targetEpisodeCode");
    }
    expect(rankSubtitleCandidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "沙丘2",
        mediaType,
        reason: "请找繁体双语特效字幕",
        ...(mediaType === "tv" ? { seasonNumber: 2, episodeNumber: 4 } : {}),
        languageMemories: expect.arrayContaining(["- 偏好繁体双语 ASS 字幕"]),
      }),
    );
    expect(detailOrder).toEqual([202, 303]);
  });

  it("wires title_intent_note strictly to matching (mediaType, tmdbId) in buildAccountContextResolver and clears on full untrackTrackedTitle", async () => {
    const prevSqlite = process.env.MEDIA_TRACK_SQLITE_PATH;
    const prevPg = process.env.MEDIA_TRACK_POSTGRES_URL;
    process.env.MEDIA_TRACK_SQLITE_PATH = ":memory:";
    delete process.env.MEDIA_TRACK_POSTGRES_URL;
    try {
      const actualRt = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
      const sqliteRepo = actualRt.getWorkflowRepository();
      const accountId = "acct_default";

      await sqliteRepo.setAccountSetting(accountId, "selection_preference", "全局优先 1080p");
      await sqliteRepo.setAccountSetting(
        accountId,
        "title_intent_note:tv:95479",
        JSON.stringify({
          v: 1,
          note: "本片要 4K HDR、不要国配",
          createdAt: "2026-12-02T00:00:00.000Z",
          source: "muse_approval",
        }),
      );

      const resolverFor95479 = actualRt.buildAccountContextResolver(() => ({
        mediaType: "anime",
        tmdbId: 95479,
      }));
      const ctx95479 = await resolverFor95479(accountId, null);
      expect(ctx95479.selectionPreference).toContain("全局优先 1080p");
      expect(ctx95479.selectionPreference).toContain("本片要 4K HDR、不要国配");

      // Different tmdbId or movie with same numeric id MUST NOT inherit tv:95479's note!
      const resolverForMovieSameId = actualRt.buildAccountContextResolver(() => ({
        mediaType: "movie",
        tmdbId: 95479,
      }));
      const ctxMovieSameId = await resolverForMovieSameId(accountId, null);
      expect(ctxMovieSameId.selectionPreference).toBe("全局优先 1080p");

      // Seed two tracked seasons for tv:95479 -> untracking a single season preserves note; untracking whole title clears it!
      for (const sNum of [1, 2]) {
        const seasonId = `tmdb_tv_95479_s${sNum}`;
        await sqliteRepo.saveWorkflowRunSnapshot({
          accountId,
          connectedStorageId: null,
          title: {
            id: "tmdb_tv_95479",
            tmdbId: 95479,
            type: "anime",
            title: "咒术回战",
            originalTitle: "Jujutsu Kaisen",
            year: 2020,
            aliases: [],
          },
          season: {
            id: seasonId,
            mediaTitleId: "tmdb_tv_95479",
            seasonNumber: sNum,
            status: "active",
            qualityPreference: "1080p",
            storageDirectoryId: `dir_s${sNum}`,
            totalEpisodes: 12,
            latestAiredEpisode: 12,
            latestAiredSource: "metadata",
          },
          workflowRun: {
            id: `run_seed_s${sNum}`,
            kind: "type2_init",
            status: "succeeded",
            trackedSeasonId: seasonId,
            startedAt: "2026-12-01T00:00:00.000Z",
            finishedAt: "2026-12-01T00:01:00.000Z",
            auditEvents: [],
          },
          episodes: createEpisodeStates({
            trackedSeasonId: seasonId,
            seasonNumber: sNum,
            totalEpisodes: 12,
            latestAiredEpisode: 12,
          }),
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }

      // Single-season untrack (seasonNumber = 2) -> note stays intact
      const partialUntrack = await actualRt.untrackTrackedTitle(95479, undefined, "tv", 2);
      expect(partialUntrack.status).toBe("untracked");
      expect(await sqliteRepo.getAccountSetting(accountId, "title_intent_note:tv:95479")).toContain("本片要 4K HDR");

      // Whole-title untrack (seasonNumber = undefined) -> clears note to ""
      const fullUntrack = await actualRt.untrackTrackedTitle(95479, undefined, "tv");
      expect(fullUntrack.status).toBe("untracked");
      expect(await sqliteRepo.getAccountSetting(accountId, "title_intent_note:tv:95479")).toBe("");
    } finally {
      if (prevSqlite === undefined) delete process.env.MEDIA_TRACK_SQLITE_PATH;
      else process.env.MEDIA_TRACK_SQLITE_PATH = prevSqlite;
      if (prevPg === undefined) delete process.env.MEDIA_TRACK_POSTGRES_URL;
      else process.env.MEDIA_TRACK_POSTGRES_URL = prevPg;
    }
  });

  it("propagates title_intent_note into selection_preference_applied audit event across queued run and scheduled patrol without leaking to other shows", async () => {
    const prevSqlite = process.env.MEDIA_TRACK_SQLITE_PATH;
    const prevPg = process.env.MEDIA_TRACK_POSTGRES_URL;
    const prevAdapter = process.env.MEDIA_TRACK_AGENT_ADAPTER;
    const prevStorage = process.env.MEDIA_TRACK_STORAGE_ADAPTER;
    process.env.MEDIA_TRACK_SQLITE_PATH = ":memory:";
    delete process.env.MEDIA_TRACK_POSTGRES_URL;
    process.env.MEDIA_TRACK_AGENT_ADAPTER = "fake";
    process.env.MEDIA_TRACK_STORAGE_ADAPTER = "fake";
    try {
      vi.resetModules();
      const actualRt = await vi.importActual<typeof import("../workflow-runtime")>("../workflow-runtime");
      const sqliteRepo = actualRt.getWorkflowRepository();
      const accountId = "acct_default";

      await sqliteRepo.setAccountSetting(accountId, "selection_preference", "全局默认偏好");
      await sqliteRepo.setAccountSetting(
        accountId,
        "title_intent_note:tv:1001",
        JSON.stringify({
          v: 1,
          note: "只收 4K HDR、不要国配",
          createdAt: "2026-12-02T00:00:00.000Z",
          source: "muse_approval",
        }),
      );

      // Seed Show A (tmdbId 1001, with note) as queued type2_init + Show B (tmdbId 2002, no note) as active tracked season with missing episode
      await sqliteRepo.saveWorkflowRunSnapshot({
        accountId,
        connectedStorageId: null,
        title: {
          id: "tmdb_tv_1001",
          tmdbId: 1001,
          type: "tv",
          title: "测试剧集甲",
          originalTitle: "Show A",
          year: 2025,
          aliases: [],
        },
        season: {
          id: "tmdb_tv_1001_s1",
          mediaTitleId: "tmdb_tv_1001",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "4K",
          storageDirectoryId: "",
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: "run_queued_1001",
          kind: "type2_init",
          status: "queued",
          trackedSeasonId: "tmdb_tv_1001_s1",
          startedAt: "2026-12-02T01:00:00.000Z",
          finishedAt: null,
          auditEvents: [],
        },
        episodes: createEpisodeStates({
          trackedSeasonId: "tmdb_tv_1001_s1",
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
        }),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });

      const queuedOutcome = await actualRt.runNextQueuedWorkflow();
      expect(queuedOutcome.status).toBe("ran");
      const snap1001 = await sqliteRepo.getWorkflowRunSnapshot("run_queued_1001", {
        accountId,
        connectedStorageId: null,
      });
      const prefEvent1001 = snap1001?.workflowRun.auditEvents.find(
        (e) => e.type === "selection_preference_applied",
      );
      expect(String(prefEvent1001?.data?.["preference"] ?? "")).toContain("只收 4K HDR、不要国配");

      // Now seed Show A (missing E02) and Show B (missing E01, no note) for scheduled patrol
      await sqliteRepo.saveWorkflowRunSnapshot({
        accountId,
        connectedStorageId: null,
        title: {
          id: "tmdb_tv_1001",
          tmdbId: 1001,
          type: "tv",
          title: "测试剧集甲",
          originalTitle: "Show A",
          year: 2025,
          aliases: [],
        },
        season: {
          id: "tmdb_tv_1001_s1",
          mediaTitleId: "tmdb_tv_1001",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "4K",
          storageDirectoryId: "dir_a",
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: "run_reset_a",
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: "tmdb_tv_1001_s1",
          startedAt: "2026-12-02T01:05:00.000Z",
          finishedAt: "2026-12-02T01:06:00.000Z",
          auditEvents: [],
        },
        episodes: createEpisodeStates({
          trackedSeasonId: "tmdb_tv_1001_s1",
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
        }),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });

      await sqliteRepo.saveWorkflowRunSnapshot({
        accountId,
        connectedStorageId: null,
        title: {
          id: "tmdb_tv_2002",
          tmdbId: 2002,
          type: "tv",
          title: "测试剧集乙",
          originalTitle: "Show B",
          year: 2025,
          aliases: [],
        },
        season: {
          id: "tmdb_tv_2002_s1",
          mediaTitleId: "tmdb_tv_2002",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "4K",
          storageDirectoryId: "dir_b",
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: "run_seed_b",
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: "tmdb_tv_2002_s1",
          startedAt: "2026-12-02T01:05:00.000Z",
          finishedAt: "2026-12-02T01:06:00.000Z",
          auditEvents: [],
        },
        episodes: createEpisodeStates({
          trackedSeasonId: "tmdb_tv_2002_s1",
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
        }),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });

      const sweep = await actualRt.runScheduledType3({ force: true });
      const outA = sweep.outcomes.find((o) => o.trackedSeasonId === "tmdb_tv_1001_s1");
      const outB = sweep.outcomes.find((o) => o.trackedSeasonId === "tmdb_tv_2002_s1");
      expect(outA?.status).toBe("ran");
      expect(outB?.status).toBe("ran");
      if (outA?.status === "ran" && outB?.status === "ran") {
        const patrolSnapA = await sqliteRepo.getWorkflowRunSnapshot(outA.workflowRunId, {
          accountId,
          connectedStorageId: null,
        });
        const patrolSnapB = await sqliteRepo.getWorkflowRunSnapshot(outB.workflowRunId, {
          accountId,
          connectedStorageId: null,
        });
        const prefA = patrolSnapA?.workflowRun.auditEvents.find(
          (e) => e.type === "selection_preference_applied",
        )?.data?.["preference"];
        const prefB = patrolSnapB?.workflowRun.auditEvents.find(
          (e) => e.type === "selection_preference_applied",
        )?.data?.["preference"];
        expect(String(prefA ?? "")).toContain("只收 4K HDR、不要国配");
        expect(prefB).toBe("全局默认偏好");
      }
    } finally {
      if (prevSqlite === undefined) delete process.env.MEDIA_TRACK_SQLITE_PATH;
      else process.env.MEDIA_TRACK_SQLITE_PATH = prevSqlite;
      if (prevPg === undefined) delete process.env.MEDIA_TRACK_POSTGRES_URL;
      else process.env.MEDIA_TRACK_POSTGRES_URL = prevPg;
      if (prevAdapter === undefined) delete process.env.MEDIA_TRACK_AGENT_ADAPTER;
      else process.env.MEDIA_TRACK_AGENT_ADAPTER = prevAdapter;
      if (prevStorage === undefined) delete process.env.MEDIA_TRACK_STORAGE_ADAPTER;
      else process.env.MEDIA_TRACK_STORAGE_ADAPTER = prevStorage;
    }
  }, 25_000);

  it("mount_subtitle checks library membership, attachment ownership/kind, passes season/episode params to ingestUploadedSubtitlePayload, and surfaces ambiguous/unmatched counts honestly", async () => {
    const tmpDataDir = await mkdtemp(path.join(os.tmpdir(), "muse-mount-sub-"));
    const prevDataDir = process.env.MEDIA_TRACK_DATA_DIR;
    process.env.MEDIA_TRACK_DATA_DIR = tmpDataDir;

    try {
      const accountId = "acct_mount";
      const scope = { accountId, connectedStorageId: null };

      const savedSub = await saveMuseAttachment({
        accountId,
        fileName: "Gundam00.S01E01.chs.ass",
        bytes: Buffer.from(
          "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,目标驱逐\n",
        ),
      });
      const savedSub2 = await saveMuseAttachment({
        accountId,
        fileName: "Gundam00.unknown.ass",
        bytes: Buffer.from(
          "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,未标集数\n",
        ),
      });
      expect(savedSub.ok && savedSub2.ok).toBe(true);
      if (!savedSub.ok || !savedSub2.ok) return;

      // 1) Title NOT in library -> not_in_library
      const notTracked = await executeMuseAction({
        input: {
          action: "mount_subtitle",
          tmdbId: 1425,
          mediaType: "anime",
          title: "机动战士高达00",
          seasonNumber: 1,
          attachmentIds: [savedSub.descriptor.id],
        },
        accountId,
        scope,
        toolCallId: "tc_mount_not_in_lib",
      });
      expect(notTracked.ok).toBe(false);
      expect(notTracked.status).toBe("not_in_library");
      expect(notTracked.message).toContain("《机动战士高达00》还不在片库中");

      // Seed tracked anime in library
      await state.repo!.saveWorkflowRunSnapshot({
        accountId,
        connectedStorageId: "cs_1",
        title: {
          id: "tmdb_tv_1425",
          tmdbId: 1425,
          type: "anime",
          title: "机动战士高达00",
          originalTitle: "Mobile Suit Gundam 00",
          year: 2007,
          aliases: [],
        },
        season: {
          id: "tmdb_tv_1425_s1",
          mediaTitleId: "tmdb_tv_1425",
          seasonNumber: 1,
          status: "active",
          qualityPreference: "1080p",
          storageDirectoryId: "dir_g00_s1",
          totalEpisodes: 25,
          latestAiredEpisode: 25,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: "run_g00_seed",
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: "tmdb_tv_1425_s1",
          startedAt: "2026-12-02T00:00:00.000Z",
          finishedAt: "2026-12-02T00:01:00.000Z",
          auditEvents: [],
        },
        episodes: createEpisodeStates({
          trackedSeasonId: "tmdb_tv_1425_s1",
          seasonNumber: 1,
          totalEpisodes: 25,
          latestAiredEpisode: 25,
        }),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });

      // 2) Missing / another account's attachment ID -> invalid_attachment
      const badAtt = await executeMuseAction({
        input: {
          action: "mount_subtitle",
          tmdbId: 1425,
          mediaType: "tv",
          title: "机动战士高达00",
          seasonNumber: 1,
          attachmentIds: ["matt_ffffffffffffffffffffffff"],
        },
        accountId,
        scope,
        toolCallId: "tc_mount_bad_att",
      });
      expect(badAtt.ok).toBe(false);
      expect(badAtt.status).toBe("invalid_attachment");

      // 3) Success + ambiguous/unmatched files reported honestly without claiming guessed episodes
      ingestUploadedSubtitleMock
        .mockResolvedValueOnce({
          status: "succeeded",
          landedCount: 1,
          deduplicatedCount: 0,
          skippedCount: 0,
          landedFilenames: ["Gundam00.S01E01.chs.ass"],
          episodes: ["S01E01"],
          savedSubtitles: [],
        })
        .mockResolvedValueOnce({
          status: "failed",
          landedCount: 0,
          deduplicatedCount: 0,
          skippedCount: 1,
          landedFilenames: [],
          episodes: [],
          savedSubtitles: [],
          unmatched: [{ fileName: "Gundam00.unknown.ass", reason: "无法从文件名确定所属集数" }],
        });

      const okRes = await executeMuseAction({
        input: {
          action: "mount_subtitle",
          tmdbId: 1425,
          mediaType: "tv",
          title: "机动战士高达00",
          seasonNumber: 1,
          episodeCode: "S01E01",
          attachmentIds: [savedSub.descriptor.id, savedSub2.descriptor.id],
        },
        accountId,
        scope,
        toolCallId: "tc_mount_ok",
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.landedCount).toBe(1);
      expect(okRes.message).toContain("挂载 1 个字幕");
      expect(okRes.message).toContain("1 个文件无法确定是哪一集，已跳过");
      expect(ingestUploadedSubtitleMock).toHaveBeenCalledTimes(2);
      expect(ingestUploadedSubtitleMock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          accountId,
          tmdbId: 1425,
          mediaType: "anime",
          fileName: "Gundam00.S01E01.chs.ass",
          defaultSeasonNumber: 1,
          targetSeasonNumber: 1,
          targetEpisodeCode: "S01E01",
        }),
      );
    } finally {
      if (prevDataDir === undefined) delete process.env.MEDIA_TRACK_DATA_DIR;
      else process.env.MEDIA_TRACK_DATA_DIR = prevDataDir;
      await rm(tmpDataDir, { recursive: true, force: true });
    }
  });
});
