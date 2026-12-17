import { createServer } from "node:http";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_ACCOUNT_ID, FakeResourceProvider, InMemoryWorkflowRepository, setVirtualEmbyEnabled, SYNC_LOCAL_CONFIG_KEY,
  type ResourceProvider,
} from "@media-track/workflow";
import { addOrUpdateConnector, CONNECTOR_REGISTRY_KEY, resetConnectorProbeRateLimitForTests } from "../connector-registry";
import { createCueTools } from "./cue-tools";
import { createCueTurnGuard, type VerifiedCueMedia } from "./turn-guard";

const state = vi.hoisted(() => ({
  repo: null as InMemoryWorkflowRepository | null, provider: null as ResourceProvider | null, providerCall: vi.fn(),
  dispatch: vi.fn(() => ({ ok: true, status: "queued" })),
}));
vi.mock("./execute-action", async load => ({
  ...await load<typeof import("./execute-action")>(), executeCueAction: state.dispatch,
}));
vi.mock("server-only", () => ({}));
vi.mock("../workflow-runtime", async load => {
  const actual = await load<typeof import("../workflow-runtime")>();
  return {
    ...actual, getWorkflowRepository: () => state.repo!,
    getWorkerResourceProvider: async (...args: Parameters<typeof actual.getWorkerResourceProvider>) => {
      state.providerCall(...args);
      return state.provider ?? actual.getWorkerResourceProvider(...args);
    },
  };
});
vi.mock("../sync", async load => ({
  ...await load<typeof import("../sync")>(), getSyncStatusSnapshot: async () => null,
}));

const accountId = DEFAULT_ACCOUNT_ID;
const scope = { accountId, connectedStorageId: null };
const movie = { tmdbId: 42, mediaType: "movie", title: "独立样片", year: 2025 } as const;
const call = { toolCallId: "ask", messages: [] };
const createdAt = "2026-12-17T07:00:00Z";
let repo: InMemoryWorkflowRepository;
async function drive(provider: string, id = provider, login = true) {
  await repo.upsertConnectedStorage({ id, accountId, provider, providerUid: id,
    payload: login ? { cookie: "private-drive-cookie" } : {}, createdAt });
}
function tools(reply: string | string[] = "[1]", verified: readonly VerifiedCueMedia[] = [movie], focus?: VerifiedCueMedia,
  storageId: string | null = null, allowProxyStreams = true, previousEvidence: VerifiedCueMedia[] = []) {
  const turnGuard = createCueTurnGuard({ verifiedMedia: verified });
  const model = new MockLanguageModelV3({ doGenerate: async () => ({
    content: [{ type: "text", text: typeof reply === "string" ? reply : reply.shift() ?? "" }],
    finishReason: { unified: "stop", raw: undefined }, warnings: [],
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
  }) });
  const signal = new AbortController().signal;
  const api = createCueTools({ repo, accountId, scope: { accountId, connectedStorageId: storageId }, llmCfg: {}, turnGuard, direct: {
    id: "lookup", current: previousEvidence.length ? "有就帮我收了" : "查查有没有资源，别帮我收。", previous: [], previousEvidence, model: () => model,
    signal, allowProxyStreams, focus,
  } });
  const lookup = () => api.checkMovieResources.execute!({ tmdbId: movie.tmdbId }, call);
  const inspect = () => api.inspectDrivesAndQueue.execute!({}, call);
  return { lookup, inspect, api, turnGuard, signal, model };
}

beforeEach(() => {
  state.repo = repo = new InMemoryWorkflowRepository();
  state.provider = null;
  state.providerCall.mockReset();
  state.dispatch.mockClear();
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "connector");
  for (const name of ["MEDIA_TRACK_PLATFORM_KIND", "MEDIA_TRACK_STORAGE_ADAPTER", "MEDIA_TRACK_DESKTOP", "PROWLARR_API_KEY", "PROWLARR_BASE_URL"]) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => vi.unstubAllEnvs());

it("uses the server-verified movie and the current drive for a semantic read, and collapses concurrent duplicates", async () => {
  await drive("quark");
  await drive("pan115");
  await drive("uc", "bad", false);
  const provider = state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [
    { title: "重名旧作", providerPayload: { url: "https://private.invalid/secret" } },
    { title: "合成候选", providerPayload: { password: "private-password" } },
  ] } });
  const search = vi.spyOn(provider, "search");
  const order = vi.spyOn(repo, "reserveWorkflowRun");
  const message = vi.spyOn(repo, "createUserMessage");
  const mutation = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
  const { lookup, signal, model, turnGuard } = tools("[2,2]", [movie], movie, "pan115");
  const [found, second] = await Promise.all([lookup(), lookup()]);
  expect(found).toMatchObject({ status: "found", title: movie.title, mediaType: "movie", count: 1,
    obtained: false, playable: false, busy: false, tmdbId: 42 });
  expect(second).toMatchObject({ duplicate: true });
  expect(state.providerCall).toHaveBeenCalledWith(expect.anything(), ["pan115"], accountId, repo, { readOnly: true, signal });
  expect(search).toHaveBeenCalledExactlyOnceWith({ keyword: movie.title, mediaContext: { tmdbId: 42, mediaType: "movie", year: 2025 } });
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(model.doGenerateCalls[0]?.tools?.length ?? 0).toBe(0);
  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("重名旧作");
  expect(JSON.stringify([found, second])).not.toMatch(/重名旧作|合成候选|private|password|providerPayload|seasonNumber|episodeNumber/);
  expect(JSON.stringify(model.doGenerateCalls)).not.toContain("private");
  expect(turnGuard.getApprovalMedia().some(m => m.lookup)).toBe(false);
  expect(order).not.toHaveBeenCalled();
  expect(message).not.toHaveBeenCalled();
  expect(mutation).not.toHaveBeenCalled();
});

it("does not turn a film lookup, another namespace or mismatched focus into evidence for an action", async () => {
  await drive("pan115");
  const show = { ...movie, mediaType: "tv" as const };
  for (const test of [tools("[]", [show]), tools("[]", [movie], show), tools("[]", [movie], { ...movie, tmdbId: 641 })]) {
    expect(await test.lookup()).toMatchObject({ status: "unverified_media" });
  }
  expect(state.providerCall).not.toHaveBeenCalled();
  state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [{ title: "独立样片 2025" }] } });
  const { api, lookup } = tools(["[1]", '{"action":"none"}']);
  const reserve = vi.spyOn(repo, "reserveWorkflowRun");
  expect(await lookup()).toMatchObject({ status: "found", count: 1 });
  expect(await api.acquireMovie.execute!({ title: "假名字", tmdbId: 42, reason: "询问" }, call)).toMatchObject({ ok: false, status: "none" });
  expect(reserve).not.toHaveBeenCalled();
});

it("does not claim a signed-out drive or a magnet-only manager can search a Quark workspace", async () => {
  await drive("quark", "q", false);
  expect(await tools().inspect()).toMatchObject({ sourceSetup: "connect_drive",
    drives: [{ sourceSetup: "connect_drive", status: "本机未登录" }] });
  await drive("quark", "q");
  await drive("pan115");
  vi.stubEnv("PROWLARR_BASE_URL", "https://fixture.invalid");
  vi.stubEnv("PROWLARR_API_KEY", "fixture-key");
  const { lookup, inspect } = tools("[]", [movie], movie, "q");
  expect(await inspect()).toMatchObject({ sourceSetup: "configure", drives: expect.arrayContaining([
    expect.objectContaining({ id: "q", sourceSetup: "configure" }),
    expect.objectContaining({ id: "pan115", sourceSetup: "ready" }),
  ]) });
  expect(await lookup()).toMatchObject({ sourceSetup: "configure", status: "unconfigured" });
});

it("keeps episode and movie source checks on the selected drive when another drive can use magnets", async () => {
  const show = { ...movie, mediaType: "tv" as const, seasonNumber: 1 };
  const title = { id: "tv42", tmdbId: 42, type: "tv" as const, title: show.title, originalTitle: "Fixture", year: 2025, aliases: [] };
  const season = { id: "tv42_s1", mediaTitleId: title.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1,
    latestAiredSource: "metadata" as const, status: "active" as const, qualityPreference: "4K" as const, storageDirectoryId: "fixture" };
  await drive("quark");
  await drive("pan115");
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "quark", title, season, episodes: [
    { trackedSeasonId: season.id, episodeCode: "S01E01", obtained: false, verifiedFileIds: [],
      airDate: "2025-01-01", title: "第一集", airStatus: "aired", metadataStatus: "confirmed" },
  ], workflowRun: { id: "show-seed", kind: "type2_init", status: "succeeded", trackedSeasonId: season.id,
    startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
    notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [] });
  state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [] } });
  const reserve = vi.spyOn(repo, "reserveWorkflowRun");
  const create = vi.spyOn(repo, "createUserMessage");
  await fc.assert(fc.asyncProperty(fc.constantFrom("quark", "pan115"), fc.boolean(), async (storageId, previous) => {
    state.providerCall.mockClear();
    state.dispatch.mockClear();
    await tools("[]", [movie], movie, storageId).lookup();
    const episode = { tmdbId: 42, mediaType: "tv" as const, seasonNumber: 1, episodeNumber: 1 };
    if (previous) {
      const before: VerifiedCueMedia = { ...show, lookup: { ...episode, status: "found", count: 1,
        obtained: false, playable: false, busy: false, aired: true, checkedAt: Date.now() } };
      const intent = JSON.stringify({ action: "acquire_episode", key: "tv:42", seasonNumber: 1, episodeNumber: 1, conditional: true });
      const { api } = tools(intent, [show], show, storageId, true, [before]);
      const action = await api.acquireSeries.execute!({ ...episode, title: show.title, reason: "补齐" }, call);
      expect(action).toMatchObject({ status: "empty", ok: false });
    } else {
      const { api } = tools("[]", [show], show, storageId);
      const lookup = await api.checkEpisodeResources.execute!({ tmdbId: 42, seasonNumber: 1, episodeNumber: 1 }, call);
      expect(lookup).toMatchObject({ status: "empty", obtained: false });
    }
    expect(state.providerCall.mock.calls.map(args => args[1])).toEqual([[storageId], [storageId]]);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  }), { examples: [["quark", true], ["quark", false], ["pan115", true], ["pan115", false]], numRuns: 8 });
});

it.each(["viewer", "standby", "quarantined"])("never opens a private movie route on a %s device", async role => {
  await drive("quark");
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(role === "quarantined"
    ? { enabled: false, evictionNotice: { quarantined: true } }
    : { enabled: true, role: "follower", deviceId: "mine", cinema: { hostId: "other", standbyIds: role === "standby" ? ["mine"] : [] } }));
  const { lookup, inspect, model } = tools();
  expect(await lookup()).toMatchObject({ status: "unavailable", sourceSetup: "managed", count: 0 });
  expect(await inspect()).toMatchObject({ sourceSetup: "managed" });
  expect(state.providerCall).not.toHaveBeenCalled();
  expect(model.doGenerateCalls).toHaveLength(0);
});

it("exposes per-drive setup facts without addresses or credentials, and does not misreport an unconfigured search as empty", async () => {
  expect(await tools().lookup()).toMatchObject({ status: "unconfigured", sourceSetup: "connect_drive" });
  await drive("quark");
  await drive("pan115");
  expect(await tools().lookup()).toMatchObject({ status: "unconfigured", sourceSetup: "configure" });
  const record = { id: "098182b3-d45e-4d9e-8540-047754b4cfc0", rev: 1, baseUrl: "https://private.invalid",
    origin: "https://private.invalid", networkClass: "public", enabled: false, hasToken: true, createdAt, updatedAt: createdAt,
    manifest: { protocol: "mediary-connector", protocolVersion: 1, name: "private-name", version: "1.0.0",
      capabilities: { media: ["quark"], subtitles: "none" } } };
  const save = async () => repo.setAccountSetting(accountId, CONNECTOR_REGISTRY_KEY, JSON.stringify({ v: 1, rev: 1, items: [record] }));
  await save();
  expect(await tools("[]", [movie], movie, "quark").lookup()).toMatchObject({ status: "unconfigured", sourceSetup: "disabled" });
  record.enabled = true;
  await save();
  const { lookup, inspect } = tools("[]", [movie], movie, "quark");
  expect(await lookup()).toMatchObject({ status: "unavailable", sourceSetup: "repair" });
  const checked = await inspect();
  expect(checked).toMatchObject({ sourceSetup: "configure", drives: expect.arrayContaining([
    expect.objectContaining({ id: "quark", sourceSetup: "repair" }),
    expect.objectContaining({ id: "pan115", sourceSetup: "configure" }),
  ]) });
  expect(JSON.stringify(checked)).not.toMatch(/private|invalid|cookie|Bearer/);
});

it("reports actual file availability separately from search and remote streaming restrictions", async () => {
  await drive("quark");
  await setVirtualEmbyEnabled(repo, true);
  const title = { id: "movie42", tmdbId: 42, type: "movie" as const, title: movie.title, originalTitle: "Fixture", year: 2025, aliases: [] };
  const season = { id: "movie42_s1", mediaTitleId: title.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1,
    latestAiredSource: "metadata" as const, status: "active" as const, qualityPreference: "4K" as const, storageDirectoryId: "fixture" };
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "quark", title, season, episodes: [
    { trackedSeasonId: season.id, episodeCode: "S01E01", obtained: true, verifiedFileIds: ["private-file"],
      airDate: "2025-01-01", title: "正片", airStatus: "aired", metadataStatus: "confirmed" },
  ], workflowRun: { id: "movie-seed", kind: "movie_init", status: "succeeded", trackedSeasonId: season.id,
    startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
    notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [] });
  expect(await tools().lookup()).toMatchObject({ status: "unconfigured", obtained: true, playable: true });
  state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [] } });
  expect(await tools("[]", [movie], movie, null, false).lookup()).toMatchObject({ status: "empty", obtained: true, playable: false });
  await setVirtualEmbyEnabled(repo, false);
  expect(await tools().lookup()).toMatchObject({ status: "empty", obtained: true, playable: false });
});

it("queries the configured connector through the read-only worker path and keeps private results out of Cue", async () => {
  await drive("quark");
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer local_test_only") return res.writeHead(401).end();
    if (req.url === "/fixture/manifest.json") return res.end(JSON.stringify({
      protocol: "mediary-connector", protocolVersion: 1, name: "本地测试", version: "1.0.0",
      capabilities: { media: ["quark", "magnet"], subtitles: "none" },
    }));
    if (req.url !== "/fixture/search") return res.writeHead(404).end();
    const body = [];
    for await (const part of req) body.push(part);
    requests.push(JSON.parse(Buffer.concat(body).toString()));
    res.end(JSON.stringify({ status: "ok", results: [
      { kind: "share", brand: "quark", url: "https://pan.quark.cn/s/private1", title: "另一部同名剧 2024" },
      { kind: "share", brand: "quark", url: "https://pan.quark.cn/s/private2", password: "p9x7",
        title: "独立样片 2025 https://pan.quark.cn/s/private2 p9x7" },
    ] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const socket = server.address();
    if (!socket || typeof socket === "string") throw new Error("Missing fixture");
    resetConnectorProbeRateLimitForTests();
    const installed = await addOrUpdateConnector(repo, accountId, {
      baseUrl: "http://127.0.0.1:" + socket.port + "/fixture", bearerToken: "local_test_only",
    });
    expect(installed.ok).toBe(true);
    const { lookup, inspect, model } = tools("[2]");
    const mutation = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
    const diagnostics = await inspect();
    expect(diagnostics).toMatchObject({ sourceSetup: "ready" });
    expect(requests).toEqual([]);
    const checked = await lookup();
    expect(checked).toMatchObject({ count: 1, status: "found", obtained: false, playable: false });
    expect(requests).toEqual([{ keyword: movie.title, channels: ["quark"], mediaContext: { tmdbId: 42, mediaType: "movie", year: 2025 } }]);
    expect(JSON.stringify([checked, diagnostics, model.doGenerateCalls])).not.toMatch(/127\.0\.0\.1|private|p9x7|local_test_only|pan\.quark\.cn/);
    expect(mutation).not.toHaveBeenCalled();
    expect(await repo.listActiveWorkflowRuns(scope)).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps matches from a partially completed search without reporting a complete result", async () => {
  await drive("quark");
  const provider = state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [{ title: "独立样片 2025" }] } });
  const healthy = await provider.search({ keyword: movie.title });
  vi.spyOn(provider, "search").mockResolvedValue({ ...healthy, sourceHealth: { status: "degraded", unhealthySources: ["other"] } });
  expect(await tools("[1]").lookup()).toMatchObject({ status: "found", count: 1, partial: true });
  expect(await tools("[]").lookup()).toMatchObject({ status: "inconclusive", count: 0 });
});

it.each([
  ["[]", "empty"], ["null", "inconclusive"], ["[47]", "unavailable"], ["invalid", "unavailable"],
] as const)("keeps uncertain or malformed semantic results apart from an honest miss (%s)", async (reply, status) => {
  await drive("pan115");
  state.provider = new FakeResourceProvider({ keywordResults: { [movie.title]: [{ title: "短片 2023" }] } });
  expect(await tools(reply).lookup()).toMatchObject({ status, count: 0, obtained: false, playable: false });
});
