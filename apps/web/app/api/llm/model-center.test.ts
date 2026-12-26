import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateText } from "ai";
import {
  clearModelCatalogCache, createAgentModel, createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository, isKimiCodingBaseUrl, type WorkflowRepository,
} from "@media-track/workflow";
import { GET as models } from "./models/route";
import { POST as discover } from "./discover/route";
import { POST as probe } from "./probe/route";
import { updateModelCenterAction, restoreFreeLlmAction, saveLlmConfigAction } from "../../actions";
import { readAgentConfig, writeAgentConfig } from "../../../lib/agent-api/config-io";
import { setLlmEndpointTestHooksForTests } from "../../../lib/llm-endpoint-guard";
import { getAccountScopedSettings, resolveAgentModelConfig } from "../../../lib/workflow-runtime";
import { buildMobileLlm } from "../../../lib/sync/mobile-snapshots";
import { CENTER_SETTING } from "../../../lib/llm-vault";
import { LLM_PROVIDER_PRESETS, detectLlmProviderPreset, type ModelCenterView } from "../../../lib/llm-providers";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
const fixture = vi.hoisted(() => ({ repo: null as WorkflowRepository | null, managed: false }));
vi.mock("../../../lib/workflow-runtime", async load => ({
  ...await load<typeof import("../../../lib/workflow-runtime")>(),
  getWorkflowRepository: () => fixture.repo!,
  getCurrentAccountId: async () => DEFAULT_ACCOUNT_ID,
  requireAuthenticatedAccountId: async () => DEFAULT_ACCOUNT_ID,
}));
vi.mock("../../../lib/sync/access", async load => ({
  ...await load<typeof import("../../../lib/sync/access")>(),
  canManageCinema: async () => !fixture.managed,
}));
const user = DEFAULT_ACCOUNT_ID;
const origin = "http://localhost:3000";
const url = "https://relay.example.com/tenant/a";
const token = "fixture-auth-123456789";
let root: string;
const req = (path: string, body?: unknown) => new NextRequest(origin + "/api/llm/" + path, {
  headers: { origin, host: "localhost:3000", "Content-Type": "application/json" },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});
const read = async (): Promise<ModelCenterView> => {
  const response = await models(req("models?center=1"));
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain(token);
  expect(body).not.toMatch(/secretRef|sealedSecret|keyDigest|llm_vault/);
  return JSON.parse(body);
};

beforeEach(() => {
  fixture.repo = new InMemoryWorkflowRepository();
  fixture.managed = false;
  clearModelCatalogCache();
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  return mkdtemp(join(process.cwd(), "node_modules", ".llm-route-")).then(path => {
    root = path;
    vi.stubEnv("MEDIA_TRACK_DATA_DIR", root);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setLlmEndpointTestHooksForTests(null);
  await rm(root, { recursive: true, force: true });
});

it("keeps the real saved secret off all HTTP, action and Agent API projections and never probes on read", async () => {
  const calls: Array<{ url: string; key: string | null }> = [];
  setLlmEndpointTestHooksForTests({
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), key: new Headers(init?.headers).get("authorization") });
      if (String(input).endsWith("/models")) return Response.json({ data: [{ id: "mine", name: token }, { id: token }] });
      const { messages } = JSON.parse(String(init?.body));
      expect(String(init?.body)).not.toContain(token);
      if (messages.at(-1).role === "tool") return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
      const nonce = /nonce="([^"]+)"/.exec(messages[1].content)?.[1];
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
        id: "t0", type: "function", function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
      }] } }] });
    },
  });
  expect(await read()).toMatchObject({ revision: 0, connections: [] });
  expect(calls).toEqual([]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  const draft = { expectedRevision: 0, baseURL: url, apiKey: token, credential: "replace" as const, protocol: "openai-compatible" as const };
  const response = await probe(req("probe", { ...draft, modelId: "mine" }));
  const probeBody = await response.json();
  expect(probeBody).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
  expect(JSON.stringify(probeBody)).not.toContain(token);
  expect(calls).toHaveLength(2);
  const saved = await updateModelCenterAction({ ...draft, op: "save", presetId: "custom", displayName: "私人网关",
    shareWithMobile: false, models: [{ modelId: "mine", source: "manual", enabled: true, proof: probeBody.proof }] });
  expect(saved).toMatchObject({ success: true });
  expect(JSON.stringify(saved)).not.toContain(token);
  const view = await read();
  expect(view.routing.defaultRef).toBeNull();
  const connectionId = view.connections[0]!.connectionId;
  const savedDraft = { expectedRevision: 1, connectionId, credential: "keep" };
  const list = await discover(req("discover", savedDraft));
  const catalog = await list.json();
  expect(catalog).toMatchObject({ count: 1, models: [{ id: "mine", name: "mine" }] });
  expect(JSON.stringify(catalog)).not.toContain(token);
  expect(calls.map(call => call.key)).toEqual(Array(3).fill("Bearer " + token));
  expect((await discover(req("discover", { ...savedDraft, baseURL: url + "/other" }))).status).toBe(400);
  expect((await probe(req("probe", { ...savedDraft, modelId: "mine", expectedRevision: 0 }))).status).toBe(409);
  expect(calls).toHaveLength(3);
  await discover(req("discover", { ...savedDraft, credential: "clear" }));
  expect(calls.at(-1)?.key).toBeNull();
  const routing = { ...view.routing, defaultRef: { connectionId, modelId: "mine" } };
  expect(await writeAgentConfig(user, { modelCenter: { op: "route", expectedRevision: 1, routing } })).toMatchObject({ ok: true });
  const agent = await readAgentConfig(user);
  expect(agent.llm).toEqual({ baseURL: url, modelId: "mine", apiKey: "***6789" });
  expect(JSON.stringify(agent)).not.toContain(token);
  expect(await restoreFreeLlmAction(2)).toEqual({ success: true });
  expect((await read()).connections).toHaveLength(2);
  expect(await saveLlmConfigAction({ expectedRevision: 3, baseURL: url, apiKey: "separate-real-form-key", modelId: "other" }))
    .toMatchObject({ success: true });
  expect(await fixture.repo!.getAccountSetting(user, "llm_api_key")).toBe("");
  expect((await read()).connections).toHaveLength(3);
  expect(await updateModelCenterAction({ op: "route", expectedRevision: 4, routing })).toMatchObject({ success: true });
  expect((await resolveAgentModelConfig(getAccountScopedSettings(user, fixture.repo!))).apiKey).toBe(token);
});

it("denies all writes, reads and metered requests on a viewer before touching credentials", async () => {
  fixture.managed = true;
  const repo = fixture.repo!;
  const get = vi.spyOn(repo, "getAccountSetting");
  expect((await models(req("models?center=1"))).status).toBe(403);
  expect((await probe(req("probe", {}))).status).toBe(403);
  expect((await discover(req("discover", {}))).status).toBe(403);
  expect((await updateModelCenterAction({ op: "free", expectedRevision: 0 })).success).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("refuses an unsafe or stale modern probe before any billable provider request", async () => {
  const upstream = vi.fn(async () => Response.json({}));
  setLlmEndpointTestHooksForTests({
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }], fetchImpl: upstream,
  });
  const draft = { expectedRevision: 0, baseURL: url, apiKey: token, credential: "replace", protocol: "openai-compatible" };
  expect((await probe(req("probe", { ...draft, modelId: "deepseek-r1" }))).status).toBe(400);
  expect((await probe(req("probe", { ...draft, modelId: "test", expectedRevision: 1 }))).status).toBe(409);
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
  const result = await probe(req("probe", { ...draft, modelId: "test" }));
  expect(result.status).toBe(400);
  expect((await result.json()).error).toContain("保险箱");
  expect(upstream).not.toHaveBeenCalled();
});

it("validates qualityPreference and selectionPreference before mutating the model center", async () => {
  setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] });
  expect(await writeAgentConfig(user, { llm: { baseURL: url, modelId: "mine", apiKey: token } })).toMatchObject({ ok: true });
  const before = await read();
  const connectionId = before.connections[0]!.connectionId;
  await writeAgentConfig(user, { modelCenter: { op: "route", expectedRevision: before.revision,
    routing: { defaultRef: null, enabled: false, overrides: {}, fallbackRef: null } } });
  const routed = await read();
  const badQuality = await writeAgentConfig(user, {
    qualityPreference: "ultra-invalid",
    modelCenter: { op: "delete", expectedRevision: routed.revision, connectionId },
  });
  expect(badQuality).toMatchObject({ ok: false, field: "qualityPreference" });
  expect((await read()).revision).toBe(routed.revision);
  expect((await read()).connections).toHaveLength(1);
  const badSelection = await writeAgentConfig(user, {
    selectionPreference: "x".repeat(5000),
    modelCenter: { op: "delete", expectedRevision: routed.revision, connectionId },
  });
  expect(badSelection).toMatchObject({ ok: false, field: "selectionPreference" });
  expect((await read()).revision).toBe(routed.revision);
  expect((await read()).connections).toHaveLength(1);
});

it("keeps short placeholder keys from hiding llama on discover and rejects control characters in modelId", async () => {
  setLlmEndpointTestHooksForTests({
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => Response.json({ data: [{ id: "llama-3" }, { id: "a" }] }),
  });
  const list = await discover(req("discover", {
    expectedRevision: 0, baseURL: "https://relay.example.com/v1", apiKey: "a",
    credential: "replace", protocol: "openai-compatible",
  }));
  expect(list.status).toBe(200);
  expect((await list.json()).models.map((m: { id: string }) => m.id)).toEqual(["llama-3"]);
  const bad = await probe(req("probe", {
    expectedRevision: 0, baseURL: "https://relay.example.com/v1", apiKey: "a",
    credential: "replace", protocol: "openai-compatible", modelId: "bad\nmodel",
  }));
  expect(bad.status).toBe(400);
});

it("does not inherit anthropic protocol for legacy keylessKilo probes and returns JSON 503 when catalog throws", async () => {
  await writeAgentConfig(user, { llm: { baseURL: "https://api.anthropic.com/v1", modelId: "claude-sonnet-5-5", apiKey: token } });
  const seenUrls: string[] = [];
  setLlmEndpointTestHooksForTests({
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async input => {
      seenUrls.push(String(input));
      return Response.json({ data: [{ id: "kilo-auto/free" }] });
    },
  });
  const res = await discover(req("discover", { keylessKilo: true }));
  expect(res.status).toBe(200);
  expect(seenUrls[0]).toBe("https://api.kilo.ai/api/gateway/models");

  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
  const workflowMod = await import("@media-track/workflow");
  const spy = vi.spyOn(workflowMod, "fetchDistilledModelCatalogFull").mockRejectedValueOnce(new Error("catalog boom"));
  const catalogRes = await models(req("models"));
  expect(catalogRes.status).toBe(503);
  expect(await catalogRes.json()).toMatchObject({ error: expect.any(String) });
  spy.mockRestore();
});

const codingBase = "https://api.kimi.com/coding/v1";
const codingId = "verified-from-live-directory";
const codingDraft = { protocol: "anthropic" as const, baseURL: "https://api.kimi.com/coding",
  credential: "replace" as const, apiKey: token, expectedRevision: 0 };
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
const userAgent = "claude-cli/2.1.358 (external, cli)";
const codingSave = (proof: string, expectedRevision = 0) => ({
  ...codingDraft, expectedRevision, op: "save" as const, presetId: "kimi-coding", displayName: "Kimi Coding Plan",
  shareWithMobile: false, models: [{ modelId: codingId, source: "discovered" as const, enabled: true, proof }],
});
const wire = (headers?: HeadersInit) => {
  const h = new Headers(headers);
  return [h.get("user-agent"), h.get("x-app"), h.get("anthropic-version"), h.get("x-api-key") === token];
};
const expectedWire = [userAgent, "cli", "2023-06-01", true];

function codingUpstream(fail?: string) {
  const seen: { url: string; headers: unknown[]; model?: string; replay?: string; redirect?: RequestRedirect | undefined }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (fail === "missing-header") headers.delete("x-app");
    const row = { url, headers: wire(headers), redirect: init?.redirect };
    if (init?.method === "GET") {
      seen.push(row);
      return fail === "discovery-envelope" ? Response.json({ error: { code: 403, message: token }, data: [{ id: "stale" }] }) :
        Response.json({ data: [{ id: codingId, display_name: "verified test model" }] });
    }
    const { model, messages } = JSON.parse(String(init?.body));
    const result = messages[2]?.content[0];
    seen.push({ ...row, model, replay: result?.type === "tool_result" ? result.tool_use_id : undefined });
    if (url !== codingBase + "/messages" || row.headers.some((part, n) => part !== expectedWire[n])) return new Response(null, { status: 403 });
    if (fail === "timeout") throw new DOMException("request timeout", "TimeoutError");
    if (fail === "redirect") return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.com" } });
    if (fail && ["401", "403", "429", "envelope"].includes(fail)) return Response.json(
      { error: { code: 403, message: "refused " + token } }, { status: fail === "envelope" ? 200 : Number(fail), headers: { "retry-after": "60" } });
    if (messages.length === 3) {
      if (messages[1].content[0]?.id !== "tool-result-id" || result?.tool_use_id !== "tool-result-id" ||
          result.type !== "tool_result" || !result.content) return new Response(null, { status: 400 });
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: fail === "empty-reply" ? "   " : "已收到工具结果" }] });
    }
    const nonce = /nonce="([^"]+)"/.exec(messages[0].content)?.[1];
    if (!nonce) throw new Error("missing nonce");
    const tool = { type: "tool_use", id: fail === "blank-id" ? " " : "tool-result-id",
      name: fail === "wrong-name" ? "another_tool" : "ping_mediary_probe",
      input: { nonce: fail === "wrong-nonce" ? "different" : nonce, ok: fail !== "wrong-ok",
        ...(fail === "extra-argument" ? { unexpected: true } : {}) } };
    return Response.json({ stop_reason: "tool_use", content: fail === "double" ? [tool, tool] : [tool] });
  };
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns, fetchImpl });
  return seen;
}

it("R2.08 discovers, performs the two-turn tool handshake, saves separately, routes, reopens SQLite and runs all four SDK paths", async () => {
  const path = join(root, "kimi.sqlite");
  let db = createSqliteWorkflowRepository({ path });
  fixture.repo = db;
  try {
    const initial = await updateModelCenterAction({ op: "free", expectedRevision: 0 });
    if (!initial.success) throw new Error(initial.message);
    const kilo = initial.center.routing.defaultRef!;
    const before = await updateModelCenterAction({ op: "route", expectedRevision: initial.center.revision,
      routing: { defaultRef: kilo, enabled: true, overrides: { acquire: kilo, cue: kilo, fast: kilo }, fallbackRef: kilo } });
    if (!before.success) throw new Error(before.message);
    const draft = { ...codingDraft, expectedRevision: before.center.revision };
    const seen = codingUpstream();
    const list = await (await discover(req("discover", draft))).json();
    expect(list).toMatchObject({ count: 1, models: [{ id: codingId }] });
    const evidence = await (await probe(req("probe", { ...draft, modelId: list.models[0].id }))).json();
    expect(evidence).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
    expect(seen.map(item => item.url)).toEqual(["/models", "/messages", "/messages"].map(path => codingBase + path));
    expect(seen.every(item => item.redirect === "error")).toBe(true);
    expect(seen.map(item => item.headers)).toEqual([expectedWire, expectedWire, expectedWire]);
    expect(seen.at(-1)).toMatchObject({ replay: "tool-result-id", model: codingId });
    const saved = await updateModelCenterAction(codingSave(evidence.proof, draft.expectedRevision));
    if (!saved.success) throw new Error(saved.message);
    expect(saved.center.connections).toHaveLength(2);
    expect(saved.center.routing).toEqual(before.center.routing);
    const connection = saved.center.connections[1]!;
    expect(connection).toMatchObject({ presetId: "kimi-coding", baseURL: codingBase, protocol: "anthropic", shareWithMobile: false,
      models: [{ modelId: codingId, enabled: true, probe: { ok: true } }] });
    const ref = { connectionId: connection.connectionId, modelId: codingId };
    const route = { defaultRef: ref, enabled: false, overrides: {}, fallbackRef: null };
    const change = async (expectedRevision: number, defaultRef = ref) => {
      const result = await updateModelCenterAction({ op: "route", expectedRevision, routing: { ...route, defaultRef } });
      if (!result.success) throw new Error(result.message);
      return result.center;
    };
    const switched = await change(saved.center.revision);
    const oldTask = await resolveAgentModelConfig(getAccountScopedSettings(user, db), "acquire");
    const again = await change(switched.revision, kilo);
    expect((await resolveAgentModelConfig(getAccountScopedSettings(user, db), "acquire")).modelId).toBe(kilo.modelId);
    expect(oldTask.modelId).toBe(codingId);
    const final = await change(again.revision);
    await db.close();
    db = createSqliteWorkflowRepository({ path });
    fixture.repo = db;
    expect(await read()).toMatchObject({ revision: final.revision, routing: route });
    expect(await db.getAccountSetting(user, CENTER_SETTING)).not.toContain(token);
    expect(await db.getAccountSetting(user, "llm_api_key")).toBe("");
    expect((await buildMobileLlm(db, user)).apiKey).toBeUndefined();
    const requests: Array<{ url: string; model: string; headers: unknown[] }> = [];
    for (const purpose of ["default", "cue", "acquire", "fast"] as const) {
      const resolved = await resolveAgentModelConfig(getAccountScopedSettings(user, db), purpose);
      expect(resolved.fallback).toBeUndefined();
      const model = createAgentModel({ ...resolved, ssrfPolicy: { lookupImpl: publicDns }, fetchImpl: async (input, init) => {
        const { model } = JSON.parse(String(init?.body));
        requests.push({ url: String(input), model, headers: wire(init?.headers) });
        return Response.json({ id: "msg_test", type: "message", role: "assistant", model,
          stop_reason: "end_turn", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } });
      } });
      const reply = await generateText({ model, prompt: "ping", maxRetries: 0, maxOutputTokens: 16,
        headers: { "User-Agent": "override", "X-App": "override", "Anthropic-Version": "override" } });
      expect(reply.text).toBe("OK");
    }
    expect(requests).toEqual(Array(4).fill({ url: codingBase + "/messages", model: codingId, headers: expectedWire }));
  } finally { await db.close(); }
});

it.each(["missing-header", "401", "403", "429", "envelope", "timeout", "redirect", "wrong-name", "double",
  "wrong-nonce", "wrong-ok", "extra-argument", "blank-id", "empty-reply"])("R2.08 cannot activate a failed %s tool handshake", async fault => {
  codingUpstream(fault);
  const response = await probe(req("probe", { ...codingDraft, modelId: codingId }));
  const result = await response.json();
  expect(JSON.stringify(result)).not.toContain(token);
  expect(result.probe.ok).toBe(false);
  const saved = await updateModelCenterAction(codingSave(result.proof));
  expect(saved.success).toBe(false);
  expect((await read()).connections).toEqual([]);
});

it("R2.08 refuses creating or switching to Kimi Coding Plan via legacy write entrypoints without overwriting defaultRef", async () => {
  const { commitLegacyRoute, readModelCenter } = await import("../../../lib/llm-model-center");
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
  const init = await updateModelCenterAction({ op: "free", expectedRevision: 0 });
  if (!init.success) throw new Error(init.message);
  const originalDefault = init.center.routing.defaultRef;
  expect(originalDefault).not.toBeNull();

  for (const payload of [
    { baseURL: "https://api.kimi.com/coding", modelId: "k3.2-flash" },
    { baseURL: codingBase, modelId: "k3.2-flash", apiKey: token },
    { baseURL: codingBase, modelId: "wrong-unprobed-model", apiKey: token },
  ]) {
    const res = await writeAgentConfig(user, { llm: payload });
    expect(res).toMatchObject({ ok: false, field: "llm.baseURL" });
    if (!res.ok) expect(res.message).toContain("模型中心");
  }
  const after = await read();
  expect(after.routing.defaultRef).toEqual(originalDefault);
  expect(after.connections).toHaveLength(1);

  const snapshot = await readModelCenter(fixture.repo!, user);
  await expect(commitLegacyRoute(fixture.repo!, user, snapshot, {
    baseURL: codingBase, modelId: "k3.2-flash", apiKey: token, keep: false, keyless: false, protocol: "anthropic",
  })).rejects.toThrow("模型中心");
  expect((await read()).routing.defaultRef).toEqual(originalDefault);
});

it("rejects a gateway error inside a successful discovery response", async () => {
  codingUpstream("discovery-envelope");
  const response = await discover(req("discover", codingDraft));
  expect(response.ok).toBe(false);
  expect(await response.text()).not.toContain(token);
});

it("binds the receipt to the exact draft and refuses forged or expired proofs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  codingUpstream();
  const { proof } = await (await probe(req("probe", { ...codingDraft, modelId: codingId }))).json();
  const save = codingSave(proof);
  for (const patch of [{ apiKey: "changed-key" }, { baseURL: codingBase + "/v1" }, { protocol: "openai-compatible" as const },
    { models: [{ ...save.models[0]!, modelId: "new-model" }] }, { models: [{ ...save.models[0]!, proof: "invalid" }] }]) {
    expect((await updateModelCenterAction({ ...save, ...patch })).success).toBe(false);
  }
  vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
  expect((await updateModelCenterAction(save)).success).toBe(false);
  expect((await read()).revision).toBe(0);
});

it.each(["https://api.moonshot.cn/v1", "https://api.kimi.com.example.com/coding/v1", "https://api.kimi.com/coding/v1/v1",
  "https://api.kimi.com/coding/private", "https://api.kimi.com:8443/coding", "http://api.kimi.com/coding",
  "https://api.kimi.com/coding/v1?wrong=1"])("never identifies %s as the Coding Plan endpoint", raw => {
  expect(isKimiCodingBaseUrl(raw)).toBe(false);
  expect(detectLlmProviderPreset(raw).id).not.toBe("kimi-coding");
});

it.each(["https://api.kimi.com/coding/v1/v1", "https://api.kimi.com/coding/other", "https://api.kimi.com:8443/coding/v1"])(
  "rejects ambiguous subscription paths before probing %s", async baseURL => {
    const calls = codingUpstream();
    for (const [path, post] of [["probe", probe], ["discover", discover]] as const) {
      const response = await post(req(path, { ...codingDraft, baseURL, modelId: codingId }));
      expect(response.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

it.each(LLM_PROVIDER_PRESETS)("R2.03 exercises the real $id catalog and both probe requests on its isolated transport", async preset => {
  const baseURL = preset.baseURL || url;
  const modelId = preset.defaultModel || "custom-model";
  const protocol = preset.protocol ?? "openai-compatible";
  const native = protocol === "anthropic";
  const draft = { expectedRevision: 0, presetId: preset.id, baseURL, protocol,
    credential: preset.keyOptional ? "clear" as const : "replace" as const,
    ...(preset.keyOptional ? {} : { apiKey: token }), keylessKilo: !!preset.noApiKey };
  const seen: { url: string; authorized: boolean; redirect: boolean; correctId: boolean }[] = [];
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns, fetchImpl: async (input, init) => {
    const headers = new Headers(init?.headers);
    const auth = native ? headers.get("x-api-key") : headers.get("authorization");
    const keyless = !auth && !headers.has("api-key") && !headers.has("x-api-key") && !headers.has("authorization");
    const authorized = preset.keyOptional ? keyless : auth === (native ? token : "Bearer " + token);
    const read = init?.method === "GET";
    const request = read ? null : JSON.parse(String(init?.body));
    seen.push({ url: String(input), authorized, redirect: init?.redirect === "error", correctId: read || request.model === modelId });
    if (read) return Response.json({ data: [{ id: modelId }, { id: modelId }] });
    const last = request.messages.at(-1);
    const replay = native ? last.content[0]?.tool_use_id : last.tool_call_id;
    if (replay === "one") return Response.json(native ? { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
      : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    const nonce = /nonce="([^"]+)"/.exec(last.content)?.[1];
    const name = "ping_mediary_probe";
    return Response.json(native ? { content: [{ type: "tool_use", name, id: "one", input: { nonce, ok: true } }] } :
      { choices: [{ message: { tool_calls: [{ id: "one", type: "function",
        function: { name, arguments: JSON.stringify({ nonce, ok: true }) } }] } }] });
  } });
  const catalog = await (await discover(req("discover", draft))).json();
  expect(catalog).toMatchObject({ ok: true, count: 1, models: [{ id: modelId }] });
  const result = await (await probe(req("probe", { ...draft, modelId }))).json();
  expect(result).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
  const endpoint = native ? "/messages" : "/chat/completions";
  expect(seen).toEqual(["/models", endpoint, endpoint].map(path =>
    ({ url: baseURL + path, authorized: true, redirect: true, correctId: true })));
  const saved = await updateModelCenterAction({ ...draft, op: "save", displayName: preset.label,
    shareWithMobile: false, models: [{ modelId, source: "discovered", proof: result.proof, enabled: true }] });
  expect(saved).toMatchObject({ success: true, center: { routing: { defaultRef: null }, connections: [{ presetId: preset.id }] } });
  expect(JSON.stringify([catalog, result, saved])).not.toContain(token);
});

it("shares canonical Kimi Coding URL and Anthropic API version constants and counts memory preferences consistently", async () => {
  const { ANTHROPIC_API_VERSION, KIMI_CODING_BASE_URL } = await import("@media-track/workflow/model-gate-shared");
  const { countCueMemoryPreferences } = await import("../../../lib/cue/shared");
  expect(LLM_PROVIDER_PRESETS.find(p => p.id === "kimi-coding")?.baseURL).toBe(KIMI_CODING_BASE_URL);
  expect(ANTHROPIC_API_VERSION).toBe("2023-06-01");
  expect(countCueMemoryPreferences([
    { kind: "taste" },
    { kind: "taste", reminder: { mediaType: "movie", tmdbId: 1, title: "X", seasonNumber: 0, condition: "hd" } },
    { kind: "avoid" },
    { kind: "profile" },
  ])).toEqual({ taste: 1, avoid: 1 });
});
