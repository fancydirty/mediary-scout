import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runMovieAcquisitionV2 } from "../src/movie-workflow-v2.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { ResourceProvider } from "../src/ports.js";
import type { MediaTitle, ResourceSnapshot } from "../src/domain.js";
import type { JevJudge, JevJudgeInput } from "../src/jev-judge.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function emptyProvider(): ResourceProvider {
  return {
    search: async ({ keyword }): Promise<ResourceSnapshot> => ({
      id: "snap_empty",
      provider: "pansou",
      keyword,
      candidates: [],
      createdAt: "2026-06-14T00:00:00.000Z",
    }),
  };
}

/** Build a MockLanguageModelV3 that emits the given tool calls in order, then stops. */
function scriptModel(steps: Array<{ tool: string; input: unknown }>) {
  let i = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      if (i < steps.length) {
        const step = steps[i]!;
        i += 1;
        return {
          content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: step.tool, input: JSON.stringify(step.input) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
          usage: USAGE,
          warnings: [],
        };
      }
      return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
    },
  });
}

/** Records every createDirectory call so a test can assert NO separate staging dir is made. */
class RecordingExecutor extends FakeStorageExecutor {
  readonly createdDirs: Array<{ name: string; parentId: string }> = [];
  override async createDirectory(input: { name: string; parentId: string }): Promise<string> {
    this.createdDirs.push(input);
    return super.createDirectory(input);
  }
}

const title = {
  id: "tmdb_movie_27205",
  tmdbId: 27205,
  title: "盗梦空间",
  year: 2010,
  aliases: ["Inception"],
  type: "movie",
} as unknown as MediaTitle;

describe("runMovieAcquisitionV2 — obtained comes from the AGENT'S coverage, never a mechanical file count", () => {
  it("no coverage → status no_coverage, the synthetic movie episode is not obtained", async () => {
    const executor = new FakeStorageExecutor();
    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "reportNoCoverage", input: { reason: "no candidates" } },
      ]),
      workflowRunId: "run-m1",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("no_coverage");
    expect(result.episodes).toHaveLength(1);
    expect(result.episodes[0]!.obtained).toBe(false);
    expect(result.notification.kind).toBe("no_coverage");
    expect(result.season.storageDirectoryId).toContain("movies_root"); // movie dir verify-or-created
    // 病4: the movie path's bridged auditEvents carry the honest report — parity
    // with the TV e2e (sandbox → orchestrator → movie workflow persistence).
    expect(result.auditEvents.some((e) => e.type === "no_coverage_reported")).toBe(true);
  });

  it("transfers systemically BLOCKED (配额不足) → honest 转存失败 report, NOT 暂未找到资源 (别甩锅)", async () => {
    // The resource EXISTS (a candidate is found + transfer attempted) but the
    // account can't materialize it (115 云下载配额不足). The report must say so,
    // not blame the resource — mirrors the real 心灵奇旅-on-free-account incident.
    const candidateId = "cand_q";
    const executor = new FakeStorageExecutor({
      transferOutcomes: {
        [candidateId]: { status: "failed", providerMessage: "云下载配额不足，请升级VIP获得赠送配额或购买云下载配额！", files: [] },
      },
    });
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: "snap_q",
        provider: "pansou",
        keyword,
        candidates: [
          {
            id: candidateId,
            snapshotId: "snap_q",
            index: 0,
            title: "心灵奇旅 2020 1080p",
            type: "magnet",
            source: "pansou",
            providerPayload: { url: "magnet:?xt=urn:btih:deadbeef" },
          },
        ],
        createdAt: "2026-06-14T00:00:00.000Z",
      }),
    };

    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: provider,
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        // The agent addresses candidates by the short run-local alias it was shown.
        { tool: "transferCandidate", input: { snapshotId: "s1", candidateId: "s1-1" } },
        { tool: "reportNoCoverage", input: { reason: "nothing landed" } },
      ]),
      workflowRunId: "run-blocked",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.episodes[0]!.obtained).toBe(false);
    expect(result.notification.report?.status).toBe("failed");
    expect(result.notification.body).toContain("转存失败");
    expect(result.notification.body).toContain("配额");
    expect(result.notification.body).not.toContain("暂未找到");
    expect(result.notification.kind).toBe("transfer_failed");
  });

  it("obtained TRUE when the agent declares MOVIE coverage over a landed target video", async () => {
    const executor = new FakeStorageExecutor();
    const movieDir = await executor.createDirectory({ name: "盗梦空间 (2010)", parentId: "movies_root" });
    executor.seedDirectoryFiles(movieDir, [
      { id: "inc_v", storageDirectoryId: movieDir, name: "Inception.2010.mkv", sizeBytes: 8_000_000_000, episodeCode: null, providerFileId: "inc_v" },
    ]);
    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "markObtained", input: { codes: ["MOVIE"] } },
        { tool: "finish", input: {} },
      ]),
      workflowRunId: "run-m2",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("succeeded");
    expect(result.episodes[0]!.obtained).toBe(true);
    expect(result.landedVideoFiles?.map((f) => f.id)).toEqual(["inc_v"]);
  });

  it("refuses 0-video fake MOVIE markObtained and settles cleanly as no_coverage (#381 / #342-B)", async () => {
    const executor = new FakeStorageExecutor();
    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "markObtained", input: { codes: ["MOVIE"] } },
        { tool: "reportNoCoverage", input: { reason: "target dir held no playable video" } },
      ]),
      workflowRunId: "run-m-zero-video",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("no_coverage");
    expect(result.episodes[0]!.obtained).toBe(false);
  });

  it("downgrades movie obtained to false when target directory holds only a 0-byte .mkv stub even if sandbox returns coverageMet", async () => {
    const executor = new FakeStorageExecutor();
    const movieDir = await executor.createDirectory({ name: "盗梦空间 (2010)", parentId: "movies_root" });
    const realFile = {
      id: "tmp_v",
      storageDirectoryId: movieDir,
      name: "Inception.2010.mkv",
      sizeBytes: 5_000_000_000,
      episodeCode: null,
      providerFileId: "tmp_v",
    };
    const zeroStub = {
      id: "zero_stub",
      storageDirectoryId: movieDir,
      name: "0byte_stub.mkv",
      sizeBytes: 0,
      episodeCode: null,
      providerFileId: "zero_stub",
    };
    executor.seedDirectoryFiles(movieDir, [realFile]);
    // Simulate a drive whose post-run listVideoFiles returns only a 0-byte stub (real file vanished/corrupted)
    executor.listVideoFiles = async () => [zeroStub];

    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "markObtained", input: { codes: ["MOVIE"] } },
        { tool: "finish", input: {} },
      ]),
      workflowRunId: "run-m-zero-stub-guard",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("no_coverage");
    expect(result.episodes[0]!.obtained).toBe(false);
    expect(result.landedVideoFiles).toBeUndefined();
  });

  it("中文字幕软兜底: markObtained({subtitleFallback:true}) flags 可能无中文字幕 in the notification (环太平洋)", async () => {
    const executor = new FakeStorageExecutor();
    const movieDir = await executor.createDirectory({ name: "盗梦空间 (2010)", parentId: "movies_root" });
    executor.seedDirectoryFiles(movieDir, [
      { id: "inc_raw", storageDirectoryId: movieDir, name: "Inception.2010.RAW.mkv", sizeBytes: 8_000_000_000, episodeCode: null, providerFileId: "inc_raw" },
    ]);
    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      // The agent exhausted its 中字 budget and landed a raw-name match of the correct
      // film — declaring the subtitle fallback. The thread markObtained→finish→
      // coverage→buildResult→buildMovieReport must surface it.
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "markObtained", input: { codes: ["MOVIE"], subtitleFallback: true } },
        { tool: "finish", input: {} },
      ]),
      workflowRunId: "run-m-fb",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("succeeded");
    expect(result.notification.report?.lines.some((l) => l.includes("可能无中文字幕"))).toBe(true);
    expect(result.notification.body).toContain("可能无中文字幕");
  });

  it("obtained reflects agent coverage, NOT a file sitting in the dir (the mechanical bug)", async () => {
    // A stray file is present in the movie dir, but the agent judged no coverage and
    // never marked. The old code did `listVideoFiles().length > 0` → wrongly obtained.
    const executor = new FakeStorageExecutor();
    const movieDir = await executor.createDirectory({ name: "盗梦空间 (2010)", parentId: "movies_root" });
    executor.seedDirectoryFiles(movieDir, [
      { id: "stray", storageDirectoryId: movieDir, name: "随便.mkv", sizeBytes: 1, episodeCode: null, providerFileId: "stray" },
    ]);

    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "reportNoCoverage", input: { reason: "the stray file is not the film" } },
      ]),
      workflowRunId: "run-m3",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(result.status).toBe("no_coverage");
    expect(result.episodes[0]!.obtained).toBe(false); // file present, but agent did not mark → not obtained
  });

  it("uses NO separate staging directory — staging IS the movie dir (flatten in place)", async () => {
    const executor = new RecordingExecutor();
    await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "reportNoCoverage", input: { reason: "no candidates" } },
      ]),
      workflowRunId: "run-m4",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-06-14T00:00:00.000Z",
    });

    // Exactly one directory is created — the movie dir. No `staging-*` sibling.
    expect(executor.createdDirs).toEqual([
      { name: "盗梦空间 (2010) {tmdb-27205}", parentId: "movies_root" },
    ]);
  });
});


describe("runMovieAcquisitionV2 forwards jevJudge to the orchestrator", () => {
  it("the judge is invoked for the movie search, asked the MOVIE question", async () => {
    // Threading test. The tv path has the same guard in v2-workflow.test.ts; the kind
    // is what makes it worth its own case — a movie judged with the tv question would
    // keep sequels and remakes (the movie rules are symmetric on year, tv's are not).
    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = { judgeCandidates: async (input) => { seen.push(input); return { scores: {}, model: "m" }; } };
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: "snap_jev",
        provider: "pansou",
        keyword,
        candidates: [
          { id: "cand_jev", snapshotId: "snap_jev", index: 0, title: "盗梦空间 2010 1080p", type: "magnet", source: "pansou", providerPayload: { url: "magnet:?xt=urn:btih:abc" } },
        ],
        createdAt: "2026-06-14T00:00:00.000Z",
      }),
    };

    await runMovieAcquisitionV2({
      title,
      resourceProvider: provider,
      storage: new FakeStorageExecutor(),
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "reportNoCoverage", input: { reason: "threading test" } },
      ]),
      workflowRunId: "run-jev-movie",
      moviesParentDirectoryId: "movies_root",
      jevJudge,
      now: () => "2026-06-14T00:00:00.000Z",
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.target).toMatchObject({ kind: "movie", title: "盗梦空间", aliases: ["Inception"] });
  });
});

describe("runMovieAcquisitionV2 forwards rejectedLookup to the orchestrator", () => {
  it("an ordinary movie run reads the rejected list on search", async () => {
    let reads = 0;
    await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间 Inception" } },
        { tool: "reportNoCoverage", input: { reason: "threading test" } },
      ]),
      workflowRunId: "run-rejected-movie",
      moviesParentDirectoryId: "movies_root",
      rejectedLookup: {
        list: async () => {
          reads += 1;
          return [];
        },
      },
      now: () => "2026-06-14T00:00:00.000Z",
    });
    expect(reads).toBeGreaterThan(0);
  });
});

describe("runMovieAcquisitionV2 — user request (replace_request run)", () => {
  it("the old film stays obtained when it is not replaced; the request reaches the prompt and the tools", async () => {
    const executor = new FakeStorageExecutor();
    const movieDir = await executor.createDirectory({ name: "盗梦空间 (2010) {tmdb-27205}", parentId: "movies_root" });
    executor.seedDirectoryFiles(movieDir, [
      { id: "oldfilm", storageDirectoryId: movieDir, name: "Inception.2010.KnockOff.mkv", sizeBytes: 4_000_000_000, episodeCode: null, providerFileId: "oldfilm" },
    ]);
    let system = "";
    let tools: string[] = [];
    let calls = 0;
    const tool = (name: string, input: unknown) => ({
      content: [{ type: "tool-call" as const, toolCallId: `c${calls}`, toolName: name, input: JSON.stringify(input) }],
      finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
      usage: USAGE,
      warnings: [],
    });
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        calls += 1;
        if (calls === 1) {
          system = JSON.stringify(options.prompt.find((m) => m.role === "system") ?? "");
          tools = (options.tools ?? []).map((t) => t.name);
          return tool("rejectCurrentSource", { rejections: [{ fileIds: ["oldfilm"] }], reason: "假片" });
        }
        if (calls === 2) return tool("reportReplacement", { results: [{ episode: "MOVIE", outcome: "not_found", note: "没有正版" }] });
        return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
      },
    });

    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: executor,
      model,
      workflowRunId: "run-m-ur",
      moviesParentDirectoryId: "movies_root",
      userRequest: {
        requestedEpisodes: ["MOVIE"],
        prompt: { messages: [{ body: "这是假片", episodeTags: ["MOVIE"], createdAt: "2026-09-26T08:00:00.000Z" }], rejected: [], pending: [] },
        rejectedStore: { list: async () => [], add: async () => undefined },
      },
      // The film was obtained before this run (the knock-off is in the library).
      priorObtained: true,
      now: () => "2026-09-26T08:00:00.000Z",
    });

    expect(system).toContain("USER REQUESTS");
    expect(system).toContain("这是假片");
    expect(tools).toEqual(expect.arrayContaining(["rejectCurrentSource", "reportReplacement"]));
    expect(result.episodes[0]!.obtained).toBe(true);
    expect(result.replacement).toEqual({
      results: [{ episode: "MOVIE", outcome: "not_found", note: "没有正版" }],
      rejected: [expect.objectContaining({ episode: "MOVIE", label: "Inception.2010.KnockOff.mkv" })],
      oldFiles: ["Inception.2010.KnockOff.mkv"],
      identified: true,
    });
    expect((await executor.listTree({ directoryId: movieDir })).map((f) => f.providerFileId)).toContain("oldfilm");
  });

  it("no user request → no replacement on the result", async () => {
    const result = await runMovieAcquisitionV2({
      title,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: scriptModel([
        { tool: "searchResources", input: { keyword: "盗梦空间" } },
        { tool: "reportNoCoverage", input: { reason: "no candidates" } },
      ]),
      workflowRunId: "run-m-plain",
      moviesParentDirectoryId: "movies_root",
      now: () => "2026-09-26T08:00:00.000Z",
    });
    expect(result.replacement).toBeUndefined();
    expect(result.episodes[0]!.obtained).toBe(false);
  });
});
