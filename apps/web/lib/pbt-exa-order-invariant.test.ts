import fc from "fast-check";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, FakeStorageExecutor, type WorkflowRepository } from "@media-track/workflow";

const fixture = vi.hoisted(() => ({ model: null as MockLanguageModelV3 | null }));
vi.mock("server-only", () => ({}));
vi.mock("@media-track/workflow", async load => ({
  ...await load<typeof import("@media-track/workflow")>(),
  createAgentModel: () => fixture.model!,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const accountId = DEFAULT_ACCOUNT_ID;
let repo: WorkflowRepository;

afterEach(() => {
  (repo as WorkflowRepository & { close?: () => void })?.close?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

let rt: typeof import("./workflow-runtime");
const drive = "fixture";
beforeEach(async () => {
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  for (const key of ["MEDIA_TRACK_POSTGRES_URL", "MEDIA_TRACK_DEMO_MODE", "MEDIA_TRACK_EXA_MCP", "MEDIA_TRACK_PLATFORM_KIND", "PROWLARR_BASE_URL", "PROWLARR_API_KEY"]) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
  vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "vercel-ai");
  vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "fake");
  rt = await import("./workflow-runtime");
  repo = rt.getWorkflowRepository();
  await repo.upsertConnectedStorage({ id: drive, accountId, provider: "pan115", providerUid: drive,
    payload: { cookie: "private-cookie" }, createdAt: "2026-12-18T00:00:00Z" });
});

function scriptedModel(script: Array<[string, object]>) {
  let index = 0;
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 } };
  return fixture.model = new MockLanguageModelV3({ doGenerate: async () => {
    const next = script[index++];
    return next ? {
      content: [{ type: "tool-call", toolName: next[0], toolCallId: "c" + index, input: JSON.stringify(next[1]) }],
      finishReason: { unified: "tool-calls", raw: "tool-calls" }, warnings: [], usage,
    } : { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, warnings: [], usage };
  } });
}

it("carries a manual order from a real SQLite claim through an agent-selected Exa page and the ordinary file and memory evidence", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes("/external_ids")) return Response.json({ imdb_id: "tt9999999" });
    if (String(url) !== "https://mcp.exa.ai/mcp") throw Error("Unexpected network request");
    const rpc = JSON.parse(String(init?.body));
    calls.push(rpc.params.name);
    const text = rpc.params.name === "web_search_exa"
      ? "Title: 归档作品原版\nURL: https://film.example/works\nHighlights:\n影片发行目录"
      : "# 归档作品原版\nURL: https://film.example/works\n\n电影 2025 magnet:?xt=urn:btih:" + "e".repeat(40);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text }] } });
  }));
  const model = scriptedModel([
    ["viewResourceSnapshot", {}],
    ["searchWebResources", { pageIds: [1] }],
    ["transferCandidate", { snapshotId: "s2", candidateId: "s2-1" }],
    ["inspectStaging", {}], ["flattenMovie", {}],
    ["markObtained", { episodes: [{ code: "MOVIE", videoFileIds: ["video"], subtitleFileIds: [] }] }],
    ["finish", {}],
    ["writeMemory", { scope: "title", kind: "works", name: "evidence", description: "原版有可核实的正片", body: "实测文件提供了版本证据" }],
  ]);
  const transfer = vi.spyOn(FakeStorageExecutor.prototype, "transfer").mockImplementation(async function(this: FakeStorageExecutor, input) {
    this.seedDirectoryFiles(input.directoryId, [{ id: "video", storageDirectoryId: input.directoryId, providerFileId: "video",
      name: "Feature.2025.mp4", sizeBytes: 835000000, episodeCode: "MOVIE" }]);
    return { id: "attempt", workflowRunId: input.workflowRunId, candidateId: input.candidate.id, status: "succeeded",
      providerMessage: "fixture", materializedFileIds: ["video"] };
  });
  const queued = await rt.queueCandidateTracking("tmdb_movie_1311031", drive, accountId);
  if (queued.status !== "queued" || !queued.workflowRunId) throw Error("manual order refused");
  expect(calls).toEqual([]);
  expect(await rt.runNextQueuedWorkflow()).toMatchObject({ status: "ran" });
  const run = await repo.getWorkflowRunSnapshot(queued.workflowRunId, accountId);
  expect(calls).toEqual(["web_search_exa", "web_fetch_exa"]);
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(run?.workflowRun.status).toBe("succeeded");
  expect(run?.episodes).toMatchObject([{ obtained: true, verifiedFileIds: ["video"] }]);
  expect(run?.resourceSnapshots).toMatchObject([{ provider: "exa", candidates: [] }, {
    provider: "exa", candidates: [{ id: run?.transferAttempts[0]?.candidateId, type: "magnet", origins: [{ sourceId: "exa" }] }],
  }]);
  expect(run?.workflowRun.auditEvents).toContainEqual(expect.objectContaining({ type: "memory_written" }));
  expect(JSON.stringify(model.doGenerateCalls)).not.toMatch(/private-cookie|film\.example|magnet:\?xt=|eeeeeeeeeeeeee/);
  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("searchWebResources");
  expect(JSON.stringify(model.doGenerateCalls.at(-1)?.tools)).not.toContain("searchWebResources");
});

it.each(["search-limited", "page-limited", "empty"] as const)(
  "an Exa-only movie order distinguishes failed checks from misses and never promises unattended retries (%s)",
  async mode => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/external_ids")) return Response.json({ imdb_id: "tt9999999" });
      if (String(url) !== "https://mcp.exa.ai/mcp") throw Error("Unexpected request");
      const { id, params } = JSON.parse(String(init?.body));
      calls.push(params.name);
      if (mode === "search-limited" || params.name === "web_fetch_exa") return new Response(null, { status: 429 });
      const text = mode === "empty" ? "No results found." :
        "Title: 影片目录\nURL: https://film.example/listing\nHighlights:\n正片链接见详情页";
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    }));
    const steps: Array<[string, object]> = [["viewResourceSnapshot", {}]];
    if (mode === "page-limited") steps.push(["searchWebResources", { pageIds: [1] }]);
    // A model can end its turn after seeing the warning or try to report a miss.
    if (mode !== "search-limited") steps.push(["reportNoCoverage", { reason: "没有核实到正片" }]);
    scriptedModel(steps);
    expect(await rt.resolveDiscoveryEligibility(repo, accountId)).toMatchObject({ eligible: false, code: "no_connector_configured" });
    const queued = await rt.queueCandidateTracking("tmdb_movie_1311031", drive, accountId);
    if (queued.status !== "queued" || !queued.workflowRunId) throw Error("Manual order refused");
    expect(await rt.runNextQueuedWorkflow()).toMatchObject({ status: "ran" });
    const run = await repo.getWorkflowRunSnapshot(queued.workflowRunId, accountId);
    expect(calls).toEqual(mode === "page-limited" ? ["web_search_exa", "web_fetch_exa"] : ["web_search_exa"]);
    expect(run?.transferAttempts).toHaveLength(0);
    expect(run?.resourceSnapshots.at(-1)?.sourceHealth).toMatchObject(mode === "empty"
      ? { status: "healthy" } : { status: "unreachable", errorCode: "EXA_RATE_LIMIT" });
    expect(run?.workflowRun.status).toBe(mode === "empty" ? "no_coverage" : "failed");
    if (mode !== "empty") expect(run?.notifications[0]?.body).toContain("限流");
    expect(run?.notifications).toMatchObject([{ report: { status: mode === "empty" ? "no_coverage" : "failed" } }]);
    expect(run?.notifications[0]?.body).not.toContain("将持续尝试");
  },
);


it("never turns scheduled work into a public lookup after retries and crash recovery", async () => {
  const { isUserDiscoveryRun } = rt;
  await fc.assert(fc.property(
    fc.constantFrom(...(["type3_monitor", "movie_init", "replace_request", "staging_recovery"] as const)),
    fc.array(fc.constantFrom("orphan_requeued", "workflow_auto_requeued", "workflow_reserved"), { maxLength: 4 }),
    (kind, replay) => {
      const start = { type: kind === "replace_request" ? "replace_request_queued" : kind === "movie_init"
        ? "movie_patrol_scheduled" : "type3_scheduled", message: "", data: { origin: "patrol" } };
      const auditEvents = [start, ...replay.map(type => ({ type, message: "" }))];
      expect(isUserDiscoveryRun({ kind, auditEvents })).toBe(false);
      const manual = [...auditEvents, { type: "workflow_manual_retried", message: "" }];
      expect(isUserDiscoveryRun({ kind, auditEvents: manual })).toBe(kind === "movie_init" || kind === "replace_request");
    },
  ));
});
