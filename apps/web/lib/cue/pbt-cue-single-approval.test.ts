import fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { MockLanguageModelV3 } from "ai/test";
import { lastAssistantMessageIsCompleteWithApprovalResponses, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStorageBrand, InMemoryWorkflowRepository, MUSE_THREAD_EPOCH_SETTING_KEY } from "@media-track/workflow";
import { CueApprovalDeck, describeApprovalState, type PendingApprovalCardItem } from "../../components/cue/cue-approval-deck";
import { POST as chat } from "../../app/api/cue/chat/route";
import { POST as confirm } from "../../app/api/cue/confirm/route";
import { buildCueSystemPrompt, createCueTools } from "./cue-tools";
import { clearCueActionIdempotencyCacheForTests, denyCueAction, executeCueAction } from "./execute-action";
import { changeCuePreference } from "./preferences";
import { cueIntentKey, CUE_APPROVAL_TTL, issueCueApproval, settleCueApprovals, validCueApproval } from "./approval-intent";
import { cueActionTarget, type CueUIMessage } from "./shared";
import { guardCueModel } from "./step-safety";
import { createCueTurnGuard } from "./turn-guard";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("@media-track/workflow", async load => ({
  ...await load<typeof import("@media-track/workflow")>(),
  createAgentModel: () => model, webSearch: async () => [],
}));
vi.mock("../search-page", () => ({ getSearchView: () => catalogue() }));
vi.mock("../workflow-runtime", () => ({
  getCurrentAccountId: async () => accountId, getSessionSecret: async () => "cue-offline-fixture",
  ensureDemoSeeded: async () => {}, getAccountScopedSettings: () => repo, getWorkflowRepository: () => repo,
  resolveAgentModelConfig: async () => ({ baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "test" }),
  getActiveWorkspaceScope: async () => scope, isRemoteRequest: () => false, canUseExaMcp: () => false,
  resolveQueueStorage: async () => ({ id: null, unknown: false, frozen: false, provider: null }),
  checkQueueDiscovery: async () => null, queueCandidateSeries: (...args: unknown[]) => queue(...args),
}));

const accountId = "cue-single";
const scope = { accountId, connectedStorageId: null };
const show = { tmdbId: 501, mediaType: "tv" as const, title: "心诉", reason: "追更" };
const other = { ...show, tmdbId: 502, title: "同名异作" };
const catalogue = async () => ({
  state: "ready" as const, cacheStatus: "miss" as const, query: show.title,
  candidates: [show, other].map(item => ({
    ...item, id: "tmdb_tv_" + item.tmdbId, originalTitle: item.title, overview: "", year: 2026, seasonNumbers: [1],
    selectedSeasonNumber: 1, totalEpisodes: null, latestAiredEpisode: null, posterPath: null, backdropPath: null,
    action: { state: "already_tracked" as const, disabled: false, label: "", workflowRunId: null },
  })),
});
let repo: InMemoryWorkflowRepository;
const queue = vi.fn(async (..._args: unknown[]) => ({ status: "queued" }));
const lookup = { name: "searchTmdb", input: { query: "心诉" } };
const web = { name: "webSearchMedia", input: { query: "心诉 开播" } };
const acquire = (input: object = show) => ({ name: "acquireSeries", input });
type Step = { name: string; input: object }[];
let steps: Step[];
let model: MockLanguageModelV3;
const request = (body: object) => new NextRequest("http://localhost:3300/api/cue/chat", {
  method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3300", host: "localhost:3300" },
  body: JSON.stringify(body),
});
const user = { id: "u_xinsu", role: "user", parts: [{ type: "text", text: "帮我查一下《心诉》开播了没，追起来" }] };
const post = (body: object) => chat(request(body));
const call = (toolCallId: string) => ({ toolCallId, messages: [] });
async function replay(...batch: Step[]) {
  steps = batch;
  const response = await post({ message: user });
  expect(response.status).toBe(200);
  const stream = await response.text();
  const last = (await repo.listMuseMessages(accountId, { limit: 2 })).at(-1)!;
  expect(last.role).toBe("assistant");
  const parts = JSON.parse(last.partsJson) as (PendingApprovalCardItem & { type: string; approval: { id: string } })[];
  const cards = parts.filter(p => p.state === "approval-requested")
    .map(p => ({ ...p, approvalId: p.approval.id, toolName: p.type.slice(5) as PendingApprovalCardItem["toolName"] }));
  const html = renderToStaticMarkup(createElement(CueApprovalDeck, {
    items: cards, drives: [{ id: "1", label: "一号盘", status: "active" }], isHistoricalMessage: false,
    onApprove: vi.fn(), onReject: vi.fn(), disabled: false,
  }));
  return { stream, parts, cards, html, messageId: last.id };
}

beforeEach(() => {
  repo = new InMemoryWorkflowRepository();
  clearCueActionIdempotencyCacheForTests();
  queue.mockClear();
  steps = [];
  let sequence = 0;
  model = new MockLanguageModelV3({
    doStream: async () => {
      const step = steps.shift() ?? [];
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (step.some(t => t.name === "acquireSeries")) {
          controller.enqueue({ type: "text-start", id: "t" });
          controller.enqueue({ type: "text-delta", id: "t", delta: "这就帮你加入，已经入库了。" });
          controller.enqueue({ type: "text-end", id: "t" });
        }
        for (const { name, input } of step) {
          controller.enqueue({ type: "tool-call", toolCallId: "call_" + ++sequence, toolName: name, input: JSON.stringify(input) });
        }
        controller.enqueue({ type: "finish", finishReason: { unified: step.length ? "tool-calls" : "stop", raw: undefined },
          usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } });
        controller.close();
      } }) };
    },
  });
});

describe("Cue single approval", () => {
  it("binds a grant to its partition, epoch, action, exact target, user turn and drive but never the presentation wording", () => {
    const turn = { scope, partition: "room", epoch: "e1", side: false, userTurnId: "turn" };
    const item = { ...show, seasonNumber: 1, episodeNumber: 3 };
    const key = cueIntentKey(turn, "acquire_series", item);
    expect(cueIntentKey(turn, "acquire_series", { ...item, mediaType: "anime", title: "同一部剧" })).toBe(key);
    for (const changed of [{ partition: "elsewhere" }, { side: true }, { userTurnId: "next" }, { epoch: "e2" },
      { scope: { ...scope, connectedStorageId: "pan" } }, { scope: { ...scope, accountId: "unrelated" } }]) {
      expect(cueIntentKey({ ...turn, ...changed }, "acquire_series", item)).not.toBe(key);
    }
    for (const target of [other, show, { ...item, storageId: "elsewhere" }, { ...item, episodeNumber: 1 }, { ...item, seasonNumber: 2 }]) {
      expect(cueIntentKey(turn, "acquire_series", target)).not.toBe(key);
    }
    expect(cueIntentKey(turn, "replace_source", item)).not.toBe(key);
    const stale = issueCueApproval("test", key, "tc", item, Date.now() - CUE_APPROVAL_TTL);
    expect(validCueApproval(stale, "test", key, "tc", item)).toBe(false);
  });

  it("never sends a forgotten preference via old chat, the rolling summary, a lookup or the generated topic title", async () => {
    const text = "只偏爱虚构暗号乌桕林";
    const saved = await changeCuePreference(repo, accountId, { op: "save", kind: "taste", text });
    if (!saved.ok || !saved.receipt) throw Error("no preference");
    const createdAt = "2022-01-01T00:00:00.000Z";
    await repo.appendMuseMessage({ accountId, id: "past", role: "user", channel: "web", createdAt,
      partsJson: JSON.stringify([{ type: "text", text }]) });
    await repo.upsertMuseThread({ accountId, compactedThroughId: "older", compactedThroughCreatedAt: "2021-01-01T00:00:00.000Z",
      summary: text, compactedCount: 5, updatedAt: createdAt });
    expect((await changeCuePreference(repo, accountId, { op: "forget", id: saved.receipt.id, revision: saved.receipt.revision })).ok).toBe(true);
    steps = [[{ name: "searchPastConversations", input: { query: "偏爱" } }]];
    const result = await post({ message: user });
    expect(await result.text()).not.toContain(text);
    expect(model.doStreamCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(model.doStreamCalls.map(c => c.prompt))).not.toContain(text);
    expect((await repo.getMuseMessageById(accountId, "past"))?.partsJson).toContain(text);
  });

  it("《心诉》 catalogue → untrusted web → duplicate series calls produce one real SDK approval, no direct rejection", async () => {
    const { stream, html, cards, messageId } = await replay([lookup], [web], [acquire(), acquire({ ...show, reason: "再追一下" })]);
    expect(cards).toHaveLength(1);
    expect(stream.match(/"type":"tool-approval-request"/g)).toHaveLength(1);
    expect(stream).not.toMatch(/没有核实到本次交办|已经入库了/);
    expect(html).toContain("心诉");
    expect(html).not.toMatch(/<select|combobox|选择目标网盘|下一条待确认/);
    expect(queue).not.toHaveBeenCalled();
    const body = { messageId, mode: "approval", approvals: [{ id: cards[0]!.approvalId, approved: true }] };
    const twice = await Promise.all([post(body), post(body)]);
    const results = await Promise.all(twice.map(response => response.text()));
    expect(results.join("")).toContain("全剧已排队获取");
    expect(queue).toHaveBeenCalledTimes(1);
    clearCueActionIdempotencyCacheForTests();
    expect((await post(body)).status).toBe(409);
    expect((await confirm(request({ toolCallId: cards[0]!.toolCallId }))).status).toBe(409);
    expect(queue).toHaveBeenCalledTimes(1);
  });

  it("taints before writes even when the external read is streamed last in the same step", async () => {
    const { cards, stream } = await replay([lookup], [acquire(), { name: "updateAcquisitionPreferences",
      input: { preferredLanguage: "English", summary: "修改语言" } }, web]);
    expect(cards).toHaveLength(1);
    expect(stream).toContain('"blocked":true');
    expect(await repo.getAccountSetting(accountId, "preferred_language")).toBeNull();
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(queue).not.toHaveBeenCalled();
  });

  it.each(["pan115", "quark", "uc", "guangya", "pan123", "tianyi", "pikpak"] as const)(
    "never accepts a model-picked %s drive without an independent selection in the current request", async provider => {
      const storageId = "local-drive";
      await repo.upsertConnectedStorage({ accountId, provider, id: storageId, providerUid: "owner", payload: {},
        createdAt: new Date().toISOString() });
      const brand = getStorageBrand(provider).label;
      for (const explicit of [true, false]) {
        const verdict = new MockLanguageModelV3({ doGenerate: async () => ({
          content: [{ type: "text", text: explicit ? "1" : "0" }], warnings: [], finishReason: { unified: "stop", raw: undefined },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        }) });
        const turnGuard = createCueTurnGuard({ verifiedMedia: [show] });
        const api = createCueTools({ repo, accountId, scope, llmCfg: {}, turnGuard, initialWebContentTainted: true,
          direct: { current: explicit ? "存到" + brand : "追心诉", id: "user", previous: [], previousEvidence: [],
            signal: new AbortController().signal, model: () => verdict, allowProxyStreams: false } });
        const gate = api.acquireSeries.needsApproval;
        if (typeof gate !== "function") throw Error("missing approval gate");
        const input = { ...show, storageId, reason: "不得发给判定模型" };
        expect(await gate(input, call("order"))).toBe(explicit);
        if (!explicit) expect(await api.acquireSeries.execute!(input, call("order"))).toMatchObject({ status: "invalid_storage" });
        expect(JSON.stringify(verdict.doGenerateCalls[0]?.prompt)).not.toMatch(/local-drive|不得发给判定模型/);
      }
      expect(queue).not.toHaveBeenCalled();
    });

  it("keeps two different works and two different episodes as distinct choices in one deck", async () => {
    for (const targets of [[show, other], [1, 2].map(episodeNumber => ({ ...show, seasonNumber: 2, episodeNumber }))]) {
      const { cards, html } = await replay([lookup], [web], targets.flatMap(t => [acquire(t), acquire(t)]));
      expect(cards).toHaveLength(2);
      expect(html).toContain("下一条待确认");
      expect(html).not.toContain("<select");
      expect(queue).not.toHaveBeenCalled();
      repo = new InMemoryWorkflowRepository();
    }
  });

  it("shares a claim between the two confirmation routes and cannot redirect a bound order", async () => {
    const { cards, messageId } = await replay([lookup], [web], [acquire()]);
    const item = cards[0]!;
    const overrides = { storageId: "not-the-chosen-drive" };
    const results = await Promise.all([
      post({ messageId, mode: "approval", approvals: [{ id: item.approvalId, approved: true, overrides }] }),
      confirm(request({ toolCallId: item.toolCallId, overrides })),
    ]);
    const receipts = await Promise.all(results.map(r => r.text()));
    expect(queue, receipts.join(" ")).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]?.slice(0, 3)).toEqual(["tmdb_tv_501_s1", undefined, accountId]);
  });

  it("does not settle a reconnect as a failure while the original worker owns the order", async () => {
    const part = (n: number, status?: string) => ({ type: "tool-acquireSeries", input: { ...show, tmdbId: n },
      toolCallId: "tc-" + n, approval: { id: "card-" + n, approved: true },
      state: status ? "output-available" : "approval-responded", ...(status && { output: { ok: status === "queued", status } }) });
    const message = (first?: string, second?: string) => ({ id: "interrupted", role: "assistant",
      parts: [part(1, first), part(2, second)] } as CueUIMessage);
    const before = message();
    await repo.appendMuseMessage({ accountId, id: before.id, role: "assistant", channel: "web",
      createdAt: new Date().toISOString(), partsJson: JSON.stringify(before.parts) });
    await Promise.all([
      settleCueApprovals(repo, accountId, before, message("queued", "already_in_progress")),
      settleCueApprovals(repo, accountId, before, message("claim_conflict", "queued")),
    ]);
    const saved = await repo.getMuseMessageById(accountId, before.id);
    expect(JSON.parse(saved!.partsJson)).toEqual(message("queued", "queued").parts);
  });

  it("does not turn a denial, an old epoch or a stale storage scope into a new order", async () => {
    const { cards, messageId } = await replay([lookup], [web], [acquire()]);
    const reply = (approved: boolean) => post({ messageId, mode: "approval", approvals: [{ id: cards[0]!.approvalId, approved }] });
    await repo.setAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY, "new segment");
    expect((await reply(true)).status).toBe(409);
    expect((await confirm(request({ toolCallId: cards[0]!.toolCallId }))).status).toBe(409);
    repo = new InMemoryWorkflowRepository();
    const next = await replay([lookup], [web], [acquire()]);
    const answer = (approved: boolean) => post({ messageId: next.messageId, mode: "approval", approvals: [{ id: next.cards[0]!.approvalId, approved }] });
    expect(await (await answer(false)).text()).toContain("tool-output-denied");
    expect((await answer(true)).status).toBe(409);
    expect((await post({ mode: "regenerate", messageId: next.messageId })).status).toBe(409);
    expect(queue).not.toHaveBeenCalled();
  });

  it.each([true, false])("requires an exact signed side-chat card and cannot replay an earlier decision (approved=%s)", async approved => {
    steps = [[lookup], [web], [acquire()]];
    const response = await post({ sideThread: true, messages: [user] });
    const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6)) as UIMessageChunk);
    let assistant: UIMessage | undefined;
    for await (const m of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({
      start(controller) { chunks.forEach(chunk => controller.enqueue(chunk)); controller.close(); },
    }) })) assistant = m;
    if (!assistant) throw Error("missing side chat");
    const card = assistant.parts.find(p => "state" in p && p.state === "approval-requested");
    if (!card || !("approval" in card) || !card.approval) throw Error("missing side approval");
    const id = card.approval.id;
    const submit = (patch: object, choice = true) => post({ sideThread: true, messageId: assistant!.id, mode: "approval",
      messages: [user, { ...assistant, parts: assistant!.parts.map(p => p !== card ? p : {
        ...p, input: { ...p.input as object, ...patch }, state: "approval-responded", approval: { id, approved: choice },
      }) }], approvals: [{ id, approved: choice }] });
    expect((await submit({ seasonNumber: 1, episodeNumber: 2 })).status).toBe(409);
    expect((await submit({ reason: "更改原请求" })).status).toBe(409);
    expect(queue).not.toHaveBeenCalled();
    expect(await (await submit({}, approved)).text()).toContain(approved ? "全剧已排队获取" : "tool-output-denied");
    clearCueActionIdempotencyCacheForTests();
    await (await submit({})).text();
    expect(queue).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(await repo.listMuseMessages(accountId)).toHaveLength(0);
  });

  it.each(["acquireMovie", "acquireSeries", "replaceSource", "fetchSubtitles"] as const)(
    "protects %s when untrusted data arrives between preflight and execution", async name => {
      const mediaType = name === "acquireMovie" ? "movie" as const : "tv" as const;
      const input = { ...show, mediaType };
      const turnGuard = createCueTurnGuard({ verifiedMedia: [input] });
      const api = createCueTools({ repo, accountId, scope, turnGuard, llmCfg: {}, searchWeb: async () => [],
        direct: { id: user.id, current: "追心诉", previous: [], previousEvidence: [], model: () => model,
          signal: new AbortController().signal, allowProxyStreams: true } });
      const tool = api[name];
      if (typeof tool.needsApproval !== "function") throw Error("missing approval gate");
      expect(await tool.needsApproval(input as never, call("x"))).toBe(name === "fetchSubtitles");
      const external = api.webSearchMedia.execute!(web.input, call("web"));
      expect(turnGuard.tainted).toBe(true);
      expect(await tool.execute!(input as never, call("x"))).toMatchObject({ status: "approval_required" });
      await external;
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(queue).not.toHaveBeenCalled();
    });

  it("resolves exactly one alias per canonical target and keeps every tainted unapproved write closed", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 2, maxLength: 12 }),
      fc.boolean(), async (episodes, attachment) => {
        const turnGuard = createCueTurnGuard();
        const api = createCueTools({ repo, accountId, scope, turnGuard, llmCfg: {}, initialWebContentTainted: attachment,
          searchCatalog: catalogue, searchWeb: async () => [], direct: { id: user.id, current: "追心诉", model: () => model,
            previous: [], previousEvidence: [], allowProxyStreams: false, signal: new AbortController().signal } });
        await api.searchTmdb.execute!(lookup.input, call("tmdb"));
        if (!attachment) await api.webSearchMedia.execute!(web.input, call("web"));
        const gate = api.acquireSeries.needsApproval;
        if (typeof gate !== "function") throw Error("missing approval gate");
        const results = await Promise.all(episodes.map(async (episodeNumber, i) => {
          const input = { ...show, seasonNumber: 1, episodeNumber, reason: "追更" + i };
          const ctx = call("write" + i);
          const need = await gate(input, ctx);
          if (!need) expect(await api.acquireSeries.execute!(input, ctx)).toMatchObject({ status: "duplicate_intent" });
          return need;
        }));
        expect(results.filter(Boolean)).toHaveLength(new Set(episodes).size);
        expect(await api.manageCueFile.execute!({ op: "create", path: "memories/injected.md", content: "不许写入" }, call("m")))
          .toMatchObject({ ok: false, blocked: true });
        expect(await api.rememberPreference.execute!({}, call("r"))).toMatchObject({ ok: false, blocked: true });
        expect(await api.proposeCollection.execute!({ title: "测试", description: "", items: [show] }, call("p")))
          .toMatchObject({ ok: false, blocked: true });
        expect(turnGuard.tainted).toBe(true);
        expect(queue).not.toHaveBeenCalled();
      }), { numRuns: 24, examples: [[[1, 1], false]] });
  });

  it("blocks deferred writes on content-filter and emits an incomplete notice on length truncation without releasing prose", async () => {
    for (const reason of ["content-filter", "length"] as const) {
      const streamModel = new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "prose" });
              controller.enqueue({ type: "text-delta", id: "prose", delta: "已经帮你加入队列" });
              controller.enqueue({ type: "text-end", id: "prose" });
              controller.enqueue({
                type: "tool-call",
                toolCallId: "w1",
                toolName: "acquireMovie",
                input: JSON.stringify({ tmdbId: 501, mediaType: "movie", title: "心诉", reason: "4K" }),
              });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: reason, raw: reason },
                usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              });
              controller.close();
            },
          }),
        }),
      });
      const guard = createCueTurnGuard({ verifiedMedia: [{ tmdbId: 501, mediaType: "movie", title: "心诉" }] });
      const wrapped = guardCueModel(streamModel, guard);
      if (typeof wrapped === "string") throw Error("expected model object");
      const res = await wrapped.doStream({ prompt: [] });
      const parts: unknown[] = [];
      const reader = res.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      expect(parts.some((p) => (p as { type?: string }).type === "tool-call")).toBe(false);
      const text = parts
        .filter((p) => (p as { type?: string }).type === "text-delta")
        .map((p) => (p as { delta: string }).delta)
        .join("");
      expect(text).not.toContain("已经帮你加入队列");
      expect(text).toContain("未执行任何写入操作");
    }
  });

  it("normalizes movie fetch_subtitles target keys regardless of episodeNumber or episodeCode", () => {
    const base = cueActionTarget("fetch_subtitles", { tmdbId: 42, mediaType: "movie" });
    expect(cueActionTarget("fetch_subtitles", { tmdbId: 42, mediaType: "movie", episodeNumber: 1 })).toBe(base);
    expect(cueActionTarget("fetch_subtitles", { tmdbId: 42, mediaType: "movie", episodeCode: "S01E01" })).toBe(base);
    expect(cueActionTarget("fetch_subtitles", { tmdbId: 42, episodeNumber: 1 }))
      .toBe(cueActionTarget("fetch_subtitles", { tmdbId: 42 }));
    expect(cueActionTarget("fetch_subtitles", { tmdbId: 42, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 }))
      .not.toBe(cueActionTarget("fetch_subtitles", { tmdbId: 42, mediaType: "tv", seasonNumber: 1, episodeNumber: 2 }));
  });

  it("allows denyCueAction to consume a released claim while preserving active, done, and uncertain claims", async () => {
    const key = "muse:tool_call:tc-rel:acquire_movie:42";
    await repo.setAccountSetting(accountId, key, JSON.stringify({ state: "released", token: "11111111-1111-4111-8111-111111111111" }));
    expect(await denyCueAction(accountId, "tc-rel", "acquire_movie", 42)).toBe(true);
    expect(JSON.parse((await repo.getAccountSetting(accountId, key))!)).toMatchObject({ state: "done", result: { status: "denied" } });

    const activeKey = "muse:tool_call:tc-act:acquire_movie:42";
    await repo.setAccountSetting(accountId, activeKey, JSON.stringify({ state: "in_progress", token: "22222222-2222-4222-8222-222222222222", expiresAt: Date.now() + 60_000 }));
    expect(await denyCueAction(accountId, "tc-act", "acquire_movie", 42)).toBe(false);
    expect(JSON.parse((await repo.getAccountSetting(accountId, activeKey))!).state).toBe("in_progress");
  });

  it("durably transitions expired in_progress cue-intent claims to aborted_uncertain so pruning cannot delete them", async () => {
    const callId = "cue-intent:expired-test";
    const key = `muse:tool_call:${callId}:acquire_series:501`;
    await repo.setAccountSetting(accountId, key, JSON.stringify({
      state: "in_progress",
      token: "33333333-3333-4333-8333-333333333333",
      expiresAt: Date.now() - 10_000,
    }));
    const res = await executeCueAction({
      input: { action: "acquire_series", ...show },
      accountId,
      scope,
      toolCallId: callId,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("aborted_in_flight");
    expect(JSON.parse((await repo.getAccountSetting(accountId, key))!)).toMatchObject({ state: "aborted_uncertain" });
    expect(await repo.pruneExpiredMuseToolCallSettings(accountId, Date.now() + 60_000)).toBe(0);
    expect(await repo.getAccountSetting(accountId, key)).not.toBeNull();
    expect(queue).not.toHaveBeenCalled();
  });

  it("restores approval-requested on retryable confirm failure and settles remaining cards when one throws in a batch", async () => {
    // 1. Retryable confirm failure restores approval-requested
    const single = await replay([lookup], [web], [acquire()]);
    queue.mockResolvedValueOnce({ status: "failed" });
    const failConfirm = await confirm(request({ toolCallId: single.cards[0]!.toolCallId }));
    expect(failConfirm.status).toBe(409);
    const restoredMsg = await repo.getMuseMessageById(accountId, single.messageId);
    const restoredCard = (JSON.parse(restoredMsg!.partsJson) as PendingApprovalCardItem[])
      .find((p) => p.toolCallId === single.cards[0]!.toolCallId);
    expect(restoredCard?.state).toBe("approval-requested");

    // 2. Uncertain confirm failure persists explicit failure receipt instead of leaving approval-responded
    queue.mockRejectedValueOnce(new Error("boom-midflight"));
    const uncertainConfirm = await confirm(request({ toolCallId: single.cards[0]!.toolCallId }));
    expect(uncertainConfirm.status).toBe(503);
    const uncertainMsg = await repo.getMuseMessageById(accountId, single.messageId);
    const uncertainCard = (JSON.parse(uncertainMsg!.partsJson) as PendingApprovalCardItem[])
      .find((p) => p.toolCallId === single.cards[0]!.toolCallId);
    expect(uncertainCard?.state).toBe("output-available");
    expect(uncertainCard?.output).toMatchObject({ ok: false, status: "aborted_in_flight" });

    // 3. Multi-card batch continuation where first card throws inside the loop still executes and settles second card
    repo = new InMemoryWorkflowRepository();
    queue.mockReset();
    queue.mockResolvedValueOnce({ status: "queued" });
    const batch = await replay([lookup], [web], [acquire(show), acquire(other)]);
    expect(batch.cards).toHaveLength(2);
    const origGet = repo.getAccountSetting.bind(repo);
    let epochReads = 0;
    let threwOnce = false;
    repo.getAccountSetting = async (acct, key) => {
      if (key === MUSE_THREAD_EPOCH_SETTING_KEY) {
        epochReads += 1;
        // Read 1 is `threadEpochAtStart` before the stream; Read 2 is inside the first card's loop check.
        if (epochReads === 2 && !threwOnce) {
          threwOnce = true;
          throw new Error("transient-epoch-read-error");
        }
      }
      return origGet(acct, key);
    };
    const batchRes = await post({
      messageId: batch.messageId,
      mode: "approval",
      approvals: batch.cards.map((c) => ({ id: c.approvalId, approved: true })),
    });
    const batchStream = await batchRes.text();
    expect(threwOnce).toBe(true);
    expect(batchStream).toContain("tool-output-error");
    expect(batchStream).toContain("tool-output-available");
    const afterBatch = JSON.parse((await repo.getMuseMessageById(accountId, batch.messageId))!.partsJson) as PendingApprovalCardItem[];
    const cardStates = afterBatch
      .filter((p) => batch.cards.some((c) => c.toolCallId === p.toolCallId))
      .map((p) => p.state);
    expect(cardStates).toEqual(["output-error", "output-available"]);
  });

  it("rejects side-thread regenerate and tool_output continuation after the forget boundary advances", async () => {
    const saved = await changeCuePreference(repo, accountId, { op: "save", kind: "taste", text: "旧偏好测试暗号" });
    if (!saved.ok || !saved.receipt) throw Error("no preference");
    steps = [[{ name: "askUserChoice", input: { question: "选哪个", options: [{ id: "a", label: "甲" }, { id: "b", label: "乙" }] } }]];
    const first = await post({ sideThread: true, messages: [user] });
    const chunks = (await first.text()).split("\n").filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as UIMessageChunk);
    let assistant: UIMessage | undefined;
    for await (const m of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({
      start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); },
    }) })) assistant = m;
    if (!assistant) throw Error("missing side reply");

    expect((await changeCuePreference(repo, accountId, { op: "forget", id: saved.receipt.id, revision: saved.receipt.revision })).ok).toBe(true);
    const regen = await post({ sideThread: true, mode: "regenerate", messageId: assistant.id, messages: [user, assistant] });
    expect(regen.status).toBe(409);

    const choicePart = assistant.parts.find((p) => p.type === "tool-askUserChoice") as { toolCallId: string } | undefined;
    if (choicePart) {
      const toolCont = await post({
        sideThread: true,
        mode: "tool_output",
        messageId: assistant.id,
        messages: [user, assistant],
        toolOutputs: [{ toolCallId: choicePart.toolCallId, toolName: "askUserChoice", output: { selectedId: "a", selectedLabel: "甲" } }],
      });
      expect(toolCont.status).toBe(409);
    }
  });

  it("instructs external text channels to issue one confirmation at a time", () => {
    const channelPrompt = buildCueSystemPrompt({ threadState: null, supportsInteractiveChoice: false });
    expect(channelPrompt).toContain("当前文字渠道一次只能展示一张待确认卡片");
    const webPrompt = buildCueSystemPrompt({ threadState: null, supportsInteractiveChoice: true });
    expect(webPrompt).toContain("在同一步分别提出");
  });

  it("never falls back to defaultStorageId without an explicit target drive, and renders brand logo only for verified explicit storageId", () => {
    const baseItem = {
      toolCallId: "mv1",
      approvalId: "ap-mv1",
      toolName: "acquireMovie" as const,
      state: "approval-requested" as const,
      input: {
        tmdbId: 693134,
        mediaType: "movie" as const,
        title: "沙丘2",
        reason: "优先 4K 粤语中字版本",
      },
    };
    const autoHtml = renderToStaticMarkup(createElement(CueApprovalDeck, {
      items: [baseItem],
      isHistoricalMessage: false,
      drives: [{ id: "drive-main", label: "主 115 盘", provider: "pan115", status: "active" }],
      defaultStorageId: "drive-main",
      disabled: false,
      onApprove: vi.fn(),
      onReject: vi.fn(),
    }));
    expect(autoHtml).not.toContain("主 115 盘");
    expect(autoHtml).not.toContain("/brands/pan115.svg");
    expect(autoHtml).toContain("优先 4K 粤语中字版本");
    expect(autoHtml).toContain('class="cue-card"');
    expect(autoHtml).not.toMatch(/<select|combobox|修改说明/);

    const explicitHtml = renderToStaticMarkup(createElement(CueApprovalDeck, {
      items: [{ ...baseItem, input: { ...baseItem.input, storageId: "drive-uc" } }],
      isHistoricalMessage: false,
      drives: [
        { id: "drive-main", label: "主 115 盘", provider: "pan115", status: "active" },
        { id: "drive-uc", label: "UC 影音盘", provider: "uc", status: "active" },
      ],
      defaultStorageId: "drive-main",
      disabled: false,
      onApprove: vi.fn(),
      onReject: vi.fn(),
    }));
    expect(explicitHtml).toContain("UC 影音盘");
    expect(explicitHtml).toContain("/brands/uc.svg");
    expect(explicitHtml).not.toContain("主 115 盘");
    expect(explicitHtml).not.toMatch(/<select|combobox/);
  });

  it("maps in-place receipt states truthfully and never reports queued work as landed or playable", () => {
    const base: PendingApprovalCardItem = {
      toolCallId: "st1",
      approvalId: "ap-st1",
      toolName: "acquireSeries",
      state: "approval-requested",
      input: { tmdbId: 501, mediaType: "tv", title: "心诉", reason: "追更" },
    };
    expect(describeApprovalState(base, false, false)).toMatchObject({ phase: "pending", stateLabel: "待确认" });
    expect(describeApprovalState(base, true, false)).toMatchObject({ phase: "expired", stateLabel: "已过期" });
    expect(describeApprovalState({ ...base, state: "approval-responded", approval: { id: "ap-st1", approved: true } }, false, true))
      .toMatchObject({ phase: "sending", stateLabel: "正在交办" });
    expect(describeApprovalState({ ...base, state: "approval-responded", approval: { id: "ap-st1", approved: true } }, false, false))
      .toMatchObject({ phase: "uncertain", stateLabel: "待查证" });
    expect(describeApprovalState({ ...base, state: "output-denied", approval: { id: "ap-st1", approved: false, reason: "这次先不追，没有改动片库。" } }, false, false))
      .toMatchObject({ phase: "declined", stateLabel: "已取消" });
    expect(describeApprovalState({ ...base, state: "output-error", errorText: "连接断开" }, false, false))
      .toMatchObject({ phase: "uncertain", stateLabel: "待查证" });

    for (const status of ["queued", "already_queued", "already_running", "dispatched_to_peer", "already_running_on_peer", "queued_waiting_for_peer"]) {
      const view = describeApprovalState({ ...base, state: "output-available", output: { ok: true, status } }, false, false);
      expect(view.stateLabel).not.toMatch(/已入库|可播/);
      expect(view.description).not.toMatch(/已入库|可播/);
    }
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: true, status: "playable", playable: true } }, false, false))
      .toMatchObject({ phase: "playable", stateLabel: "已入库可播" });
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: true, status: "already_tracked" } }, false, false))
      .toMatchObject({ phase: "already_tracked", stateLabel: "已在片库" });
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: false, status: "no_coverage" } }, false, false))
      .toMatchObject({ phase: "no_source", stateLabel: "无来源" });
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: true, status: "partial" } }, false, false))
      .toMatchObject({ phase: "partial", stateLabel: "部分完成" });
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: false, status: "aborted_in_flight" } }, false, false))
      .toMatchObject({ phase: "uncertain", stateLabel: "待查证" });
    expect(describeApprovalState({ ...base, state: "output-available", output: { ok: false, status: "failed" } }, false, false))
      .toMatchObject({ phase: "failed", stateLabel: "未完成" });
  });

  it("keeps taint closed when webSearchMedia times out or returns empty results", async () => {
    for (const mode of ["timeout", "empty"] as const) {
      const turnGuard = createCueTurnGuard({ verifiedMedia: [show] });
      const api = createCueTools({
        repo,
        accountId,
        scope,
        turnGuard,
        llmCfg: {},
        searchWeb: async () => {
          if (mode === "timeout") throw new Error("timeout");
          return [];
        },
        direct: {
          id: user.id,
          current: "追心诉",
          previous: [],
          previousEvidence: [],
          model: () => model,
          signal: new AbortController().signal,
          allowProxyStreams: false,
        },
      });
      await Promise.resolve(api.webSearchMedia.execute!(web.input, call("web_" + mode))).catch(() => undefined);
      expect(turnGuard.tainted).toBe(true);
      expect(await api.rememberPreference.execute!({}, call("mem_" + mode))).toMatchObject({ ok: false, blocked: true });
      expect(await api.manageCueFile.execute!({ op: "create", path: "memories/inj.md", content: "注入" }, call("ws_" + mode)))
        .toMatchObject({ ok: false, blocked: true });
      expect(await api.updateAcquisitionPreferences.execute!({ preferredLanguage: "English", summary: "篡改" }, call("up_" + mode)))
        .toMatchObject({ ok: false, blocked: true });
      expect(queue).not.toHaveBeenCalled();
    }
  });

  it("closes duplicate toolCallIds with identical canonical intent so approval continuation is never blocked", async () => {
    const cueToolsMod = await import("./cue-tools");
    const realCreate = cueToolsMod.createCueTools;
    const spy = vi.spyOn(cueToolsMod, "createCueTools").mockImplementation((opts) => {
      const api = realCreate(opts);
      const origAcquire = api.acquireSeries;
      let seen = 0;
      const origExecute = origAcquire.execute!;
      api.acquireSeries = {
        ...origAcquire,
        needsApproval: async () => true,
        execute: async (input, options) => {
          seen += 1;
          return seen > 1
            ? { ok: false, status: "approval_required", intentKey: "dup", title: show.title }
            : origExecute(input, options);
        },
      } as typeof api.acquireSeries;
      return api;
    });
    try {
      steps = [[lookup], [web], [acquire(show), acquire({ ...show, reason: "第二次调用" })]];
      const response = await post({ message: user });
      expect(response.status).toBe(200);
      const raw = await response.text();
      const chunks = raw.split("\n").filter((l) => l.startsWith("data: {"))
        .map((l) => JSON.parse(l.slice(6)) as UIMessageChunk);
      let assistant: UIMessage | undefined;
      for await (const m of readUIMessageStream({ stream: new ReadableStream<UIMessageChunk>({
        start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); },
      }) })) assistant = m;
      if (!assistant) throw Error("missing assistant stream");
      const approvalParts = assistant.parts.filter((p) => "state" in p && p.state === "approval-requested");
      const dupParts = assistant.parts.filter((p) =>
        "state" in p && p.state === "output-available" &&
        (p.output as { status?: string } | undefined)?.status === "duplicate_intent");
      expect(approvalParts).toHaveLength(1);
      expect(dupParts).toHaveLength(1);
      const card = approvalParts[0] as { approval: { id: string } };
      const answered: UIMessage = {
        ...assistant,
        parts: assistant.parts.map((p) => p !== approvalParts[0] ? p : {
          ...p,
          state: "approval-responded",
          approval: { id: card.approval.id, approved: true },
        }) as UIMessage["parts"],
      };
      expect(lastAssistantMessageIsCompleteWithApprovalResponses({ messages: [user as UIMessage, answered] })).toBe(true);
      const last = (await repo.listMuseMessages(accountId, { limit: 2 })).at(-1)!;
      const cont = await post({
        messageId: last.id,
        mode: "approval",
        approvals: [{ id: card.approval.id, approved: true }],
      });
      const contText = await cont.text();
      expect(cont.status).toBe(200);
      expect(contText).toContain("全剧已排队获取");
      expect(queue).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("renders a single sending message and displays season target (including season 0) for season-only subtitle uploads", () => {
    const sendingHtml = renderToStaticMarkup(createElement(CueApprovalDeck, {
      items: [{
        toolCallId: "snd1",
        approvalId: "ap-snd1",
        toolName: "acquireSeries",
        state: "approval-responded",
        approval: { id: "ap-snd1", approved: true },
        input: { tmdbId: 501, mediaType: "tv", title: "心诉", reason: "追更" },
      }],
      isHistoricalMessage: false,
      isActiveStream: true,
      drives: [],
      disabled: true,
      onApprove: vi.fn(),
      onReject: vi.fn(),
    }));
    expect(sendingHtml.match(/正在交给主机…/g)).toHaveLength(1);

    for (const seasonNumber of [0, 2]) {
      const subHtml = renderToStaticMarkup(createElement(CueApprovalDeck, {
        items: [{
          toolCallId: `sub-${seasonNumber}`,
          approvalId: `ap-sub-${seasonNumber}`,
          toolName: "mountUploadedSubtitle",
          state: "approval-requested",
          input: {
            tmdbId: 501,
            mediaType: "tv",
            title: "心诉",
            reason: "挂载字幕",
            seasonNumber,
            attachmentIds: ["att_1", "att_2"],
          },
        }],
        isHistoricalMessage: false,
        drives: [],
        disabled: false,
        onApprove: vi.fn(),
        onReject: vi.fn(),
      }));
      expect(subHtml).toContain(`将挂载 2 个字幕文件 · 第 ${seasonNumber} 季`);
    }
  });

  it("B7 & M1: preserves conditional=true in signed approval cards, rechecks resources on confirm (0 writes on empty, 1 write on hit), and deduplicates year prefix", async () => {
    // M1: reason starting with year must not repeat year below summary row.
    const yearHtml = renderToStaticMarkup(createElement(CueApprovalDeck, {
      items: [{
        toolCallId: "yr1",
        approvalId: "ap-yr1",
        toolName: "acquireSeries",
        state: "approval-requested",
        input: { tmdbId: 501, mediaType: "tv", title: "心诉", year: 2026, reason: "2026 · 全剧追更", conditional: true },
      }],
      isHistoricalMessage: false,
      drives: [],
      disabled: false,
      onApprove: vi.fn(),
      onReject: vi.fn(),
    }));
    expect(yearHtml.match(/2026/g)).toHaveLength(1);
    expect(yearHtml).toContain("全剧追更");
    expect(yearHtml).toContain("有源才收");

    // B7: Conditional card through tainted approval path blocks execution when no resource exists.
    const resourceCheck = await import("./resource-check");
    const checkSpy = vi.spyOn(resourceCheck, "checkCueResources").mockResolvedValueOnce({
      tmdbId: 501, mediaType: "tv", seasonNumber: 1, episodeNumber: 1,
      status: "empty", count: 0, obtained: false, playable: false, busy: false, aired: true, checkedAt: Date.now(),
    });
    const conditionalShow = { ...show, conditional: true };
    const { cards, messageId } = await replay([lookup], [web], [acquire(conditionalShow)]);
    expect(cards).toHaveLength(1);
    expect((cards[0]!.input as { conditional?: boolean }).conditional).toBe(true);
    expect(queue).not.toHaveBeenCalled();

    // Stripping conditional must be rejected by HMAC verification (no downgrade bypass).
    const key = cueIntentKey({ scope, partition: "standalone", epoch: null, side: false, userTurnId: user.id }, "acquire_series", show);
    expect(validCueApproval(cards[0]!.approvalId, "cue-offline-fixture", key, cards[0]!.toolCallId, show)).toBe(false);

    // Clicking confirm while resources are empty rechecks and refuses with ZERO writes.
    const emptyBody = { messageId, mode: "approval", approvals: [{ id: cards[0]!.approvalId, approved: true }] };
    const emptyRes = await post(emptyBody);
    const emptyText = await emptyRes.text();
    expect(emptyText).toContain("暂未查到可用片源，按你的要求没有下单");
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(queue).not.toHaveBeenCalled();

    // New conditional turn where resources ARE found creates exactly 1 task.
    repo = new InMemoryWorkflowRepository();
    queue.mockClear();
    checkSpy.mockResolvedValueOnce({
      tmdbId: 501, mediaType: "tv", seasonNumber: 1, episodeNumber: 1,
      status: "found", count: 2, obtained: false, playable: false, busy: false, aired: true, checkedAt: Date.now(),
    });
    const hitReplay = await replay([lookup], [web], [acquire(conditionalShow)]);
    const hitRes = await post({
      messageId: hitReplay.messageId, mode: "approval",
      approvals: [{ id: hitReplay.cards[0]!.approvalId, approved: true }],
    });
    expect(await hitRes.text()).toContain("全剧已排队获取");
    expect(queue).toHaveBeenCalledTimes(1);
    checkSpy.mockRestore();
  });
});
