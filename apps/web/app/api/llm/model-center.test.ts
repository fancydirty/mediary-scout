import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateText } from "ai";
import {
  clearModelCatalogCache, createAgentModel, createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository, type WorkflowRepository,
} from "@media-track/workflow";
import { parseMobileSyncedLlm } from "@media-track/workflow/sync";
import { GET as models } from "./models/route";
import { POST as discover } from "./discover/route";
import { POST as probe } from "./probe/route";
import { updateModelCenterAction, restoreFreeLlmAction, saveLlmConfigAction } from "../../actions";
import { readAgentConfig, writeAgentConfig } from "../../../lib/agent-api/config-io";
import { setLlmEndpointTestHooksForTests } from "../../../lib/llm-endpoint-guard";
import { getAccountScopedSettings, resolveAgentModelConfig } from "../../../lib/workflow-runtime";
import { buildMobileLlm } from "../../../lib/sync/mobile-snapshots";
import { CENTER_SETTING, SECRET_PREFIX } from "../../../lib/llm-vault";
import { LLM_PROVIDER_PRESETS, type ModelCenterView } from "../../../lib/llm-providers";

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
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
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
  expect(body).not.toMatch(/secretRef|sealedSecret|keyDigest|llm_vault|shareWithMobile/);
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
    lookupImpl: publicDns,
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
  const draft = { expectedRevision: 0, baseURL: url, apiKey: token, credential: "replace" as const };
  const response = await probe(req("probe", { ...draft, modelId: "mine" }));
  const probeBody = await response.json();
  expect(probeBody).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
  expect(JSON.stringify(probeBody)).not.toContain(token);
  expect(calls).toHaveLength(2);
  const saved = await updateModelCenterAction({
    ...draft, op: "save", presetId: "custom", displayName: "私人网关",
    models: [{ modelId: "mine", source: "manual", enabled: true, proof: probeBody.proof }],
  });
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
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns, fetchImpl: upstream });
  const draft = { expectedRevision: 0, baseURL: url, apiKey: token, credential: "replace" };
  expect((await probe(req("probe", { ...draft, modelId: "deepseek-r1" }))).status).toBe(400);
  expect((await probe(req("probe", { ...draft, modelId: "test", expectedRevision: 1 }))).status).toBe(409);
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
  const result = await probe(req("probe", { ...draft, modelId: "test" }));
  expect(result.status).toBe(400);
  expect((await result.json()).error).toContain("保险箱");
  expect(upstream).not.toHaveBeenCalled();
});

it("encrypts customHeaders, binds probe proofs to them, allows User-Agent/x-*, blocks routing headers, and activates in one CAS", async () => {
  const path = join(root, "custom-headers.sqlite");
  let db = createSqliteWorkflowRepository({ path });
  fixture.repo = db;
  const customHeaders = { "User-Agent": "MyGateway/3.0", "x-custom-secret": "hdr-secret-987654" };
  const gatewayUrl = "https://api.kimi.com/coding/v1";
  const modelId = "k3.2-flash";
  try {
    const seen: Array<{ url: string; ua: string | null; xSecret: string | null; host: string | null; auth: string | null }> = [];
    setLlmEndpointTestHooksForTests({
      lookupImpl: publicDns,
      fetchImpl: async (input, init) => {
        const h = new Headers(init?.headers);
        seen.push({
          url: String(input),
          ua: h.get("user-agent"),
          xSecret: h.get("x-custom-secret"),
          host: h.get("host"),
          auth: h.get("authorization"),
        });
        if (init?.method === "GET") {
          return Response.json({ data: [{ id: modelId }] });
        }
        const { messages } = JSON.parse(String(init?.body));
        if (messages.at(-1).role === "tool") {
          return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
        }
        const nonce = /nonce="([^"]+)"/.exec(messages[1].content)?.[1];
        return Response.json({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              tool_calls: [{
                id: "call_1", type: "function",
                function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
              }],
            },
          }],
        });
      },
    });

    const draft = {
      expectedRevision: 0,
      presetId: "custom",
      baseURL: gatewayUrl,
      credential: "replace" as const,
      apiKey: token,
      customHeadersIntent: "replace" as const,
      customHeaders,
    };

    // Forbidden routing headers rejected before any upstream call.
    for (const badHeader of [{ Host: "evil.example" }, { "X-Forwarded-For": "1.2.3.4" }, { Authorization: "Bearer spoof" }]) {
      const blocked = await probe(req("probe", { ...draft, customHeaders: badHeader, modelId }));
      expect(blocked.status).toBe(400);
    }
    expect(seen).toHaveLength(0);

    const disc = await discover(req("discover", draft));
    expect(disc.status).toBe(200);
    const probed = await (await probe(req("probe", { ...draft, modelId }))).json();
    expect(probed).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
    expect(JSON.stringify(probed)).not.toContain("hdr-secret-987654");
    expect(seen).toEqual([
      { url: gatewayUrl + "/models", ua: "MyGateway/3.0", xSecret: "hdr-secret-987654", host: null, auth: "Bearer " + token },
      { url: gatewayUrl + "/chat/completions", ua: "MyGateway/3.0", xSecret: "hdr-secret-987654", host: null, auth: "Bearer " + token },
      { url: gatewayUrl + "/chat/completions", ua: "MyGateway/3.0", xSecret: "hdr-secret-987654", host: null, auth: "Bearer " + token },
    ]);

    // Modifying a custom header invalidates the probe proof.
    const tampered = await updateModelCenterAction({
      ...draft,
      op: "save",
      displayName: "我的 Kimi",
      activate: true,
      customHeaders: { "User-Agent": "Other/1.0" },
      models: [{ modelId, source: "discovered", enabled: true, proof: probed.proof }],
    });
    expect(tampered.success).toBe(false);

    // Valid one-step "测试并使用" saves, enables, and switches routing.defaultRef atomically in ONE revision!
    const saved = await updateModelCenterAction({
      ...draft,
      op: "save",
      displayName: "我的 Kimi",
      activate: true,
      models: [{ modelId, source: "discovered", enabled: true, proof: probed.proof }],
    });
    if (!saved.success) throw new Error(saved.message);
    expect(saved.center.revision).toBe(1);
    const conn = saved.center.connections[0]!;
    expect(saved.center.routing.defaultRef).toEqual({ connectionId: conn.connectionId, modelId });
    expect(conn.customHeaderNames).toEqual(["User-Agent", "x-custom-secret"]);
    expect(JSON.stringify(saved)).not.toContain("hdr-secret-987654");
    expect(JSON.stringify(saved)).not.toContain("MyGateway/3.0");

    // Raw index and ciphertext never contain plaintext header values.
    const rawIndex = await db.getAccountSetting(user, CENTER_SETTING);
    expect(rawIndex).not.toContain("hdr-secret-987654");
    expect(rawIndex).not.toContain("MyGateway/3.0");
    const secretRef = JSON.parse(rawIndex!).connections[0].secretRef;
    const rawCipher = await db.getAccountSetting(user, SECRET_PREFIX + secretRef);
    expect(rawCipher).toBeTruthy();
    expect(rawCipher).not.toContain("hdr-secret-987654");

    // Default public HTTPS sharing includes optional validated headers.
    const mobile = parseMobileSyncedLlm(await buildMobileLlm(db, user));
    expect(mobile).toMatchObject({
      v: 1,
      mode: "synced_primary",
      baseUrl: gatewayUrl,
      model: modelId,
      apiKey: token,
      headers: customHeaders,
    });

    // Reopen SQLite and verify customHeaders round-trip cleanly into runtime calls.
    await db.close();
    db = createSqliteWorkflowRepository({ path });
    fixture.repo = db;
    const resolved = await resolveAgentModelConfig(getAccountScopedSettings(user, db), "cue");
    expect(resolved.customHeaders).toEqual(customHeaders);
    const runtimeHeaders: Array<{ ua: string | null; xSecret: string | null }> = [];
    const model = createAgentModel({
      ...resolved,
      ssrfPolicy: { lookupImpl: publicDns },
      fetchImpl: async (_input, init) => {
        const h = new Headers(init?.headers);
        runtimeHeaders.push({ ua: h.get("user-agent"), xSecret: h.get("x-custom-secret") });
        return Response.json({
          id: "1", model: modelId,
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });
    const reply = await generateText({ model, prompt: "ping", maxRetries: 0 });
    expect(reply.text).toBe("OK");
    expect(runtimeHeaders).toEqual([{ ua: "MyGateway/3.0", xSecret: "hdr-secret-987654" }]);

    // Saved headers can be retained by discover/probe with customHeadersIntent: "keep".
    const keepDisc = await discover(req("discover", {
      expectedRevision: 1, connectionId: conn.connectionId, credential: "keep", customHeadersIntent: "keep",
    }));
    expect(keepDisc.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ ua: "MyGateway/3.0", xSecret: "hdr-secret-987654" });
  } finally {
    await db.close();
  }
});

it("validates qualityPreference and selectionPreference before mutating the model center", async () => {
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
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
    lookupImpl: publicDns,
    fetchImpl: async () => Response.json({ data: [{ id: "llama-3" }, { id: "a" }] }),
  });
  const list = await discover(req("discover", {
    expectedRevision: 0, baseURL: "https://relay.example.com/v1", apiKey: "a", credential: "replace",
  }));
  expect(list.status).toBe(200);
  expect((await list.json()).models.map((m: { id: string }) => m.id)).toEqual(["llama-3"]);
  const bad = await probe(req("probe", {
    expectedRevision: 0, baseURL: "https://relay.example.com/v1", apiKey: "a", credential: "replace", modelId: "bad\nmodel",
  }));
  expect(bad.status).toBe(400);
});

it("returns JSON 503 when catalog throws and keeps keylessKilo probes clean", async () => {
  await writeAgentConfig(user, { llm: { baseURL: "https://api.anthropic.com/v1", modelId: "claude-sonnet-5-5", apiKey: token } });
  const seenUrls: string[] = [];
  setLlmEndpointTestHooksForTests({
    lookupImpl: publicDns,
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

it("rejects forged or expired probe proofs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setLlmEndpointTestHooksForTests({
    lookupImpl: publicDns,
    fetchImpl: async (_input, init) => {
      const { messages } = JSON.parse(String(init?.body));
      if (messages.at(-1).role === "tool") return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
      const nonce = /nonce="([^"]+)"/.exec(messages[1].content)?.[1];
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
        id: "t0", type: "function", function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
      }] } }] });
    },
  });
  const draft = { expectedRevision: 0, baseURL: url, apiKey: token, credential: "replace" as const };
  const { proof } = await (await probe(req("probe", { ...draft, modelId: "mine" }))).json();
  const save = { ...draft, op: "save" as const, presetId: "custom", displayName: "测试",
    models: [{ modelId: "mine", source: "manual" as const, enabled: true, proof }] };
  for (const patch of [{ apiKey: "changed-key" }, { baseURL: url + "/v1" },
    { models: [{ ...save.models[0]!, modelId: "new-model" }] }, { models: [{ ...save.models[0]!, proof: "invalid" }] }]) {
    expect((await updateModelCenterAction({ ...save, ...patch })).success).toBe(false);
  }
  vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
  expect((await updateModelCenterAction(save)).success).toBe(false);
  expect((await read()).revision).toBe(0);
});

it.each(LLM_PROVIDER_PRESETS)("exercises the real $id catalog and both Chat Completions probe requests on its isolated transport", async preset => {
  const baseURL = preset.baseURL || url;
  const modelId = preset.defaultModel || "custom-model";
  const draft = {
    expectedRevision: 0,
    presetId: preset.id,
    baseURL,
    credential: preset.keyOptional ? "clear" as const : "replace" as const,
    ...(preset.keyOptional ? {} : { apiKey: token }),
    keylessKilo: !!preset.noApiKey,
  };
  const seen: { url: string; authorized: boolean; redirect: boolean; correctId: boolean; noSpoofUa: boolean }[] = [];
  setLlmEndpointTestHooksForTests({
    lookupImpl: publicDns,
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const keyless = !auth && !headers.has("api-key") && !headers.has("x-api-key");
      const authorized = preset.keyOptional ? keyless : auth === "Bearer " + token;
      const readReq = init?.method === "GET";
      const request = readReq ? null : JSON.parse(String(init?.body));
      seen.push({
        url: String(input),
        authorized,
        redirect: init?.redirect === "error",
        correctId: readReq || request.model === modelId,
        noSpoofUa: !(headers.get("user-agent") ?? "").includes("claude-cli"),
      });
      if (readReq) return Response.json({ data: [{ id: modelId }, { id: modelId }] });
      const last = request.messages.at(-1);
      if (last.tool_call_id === "one") {
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      }
      const nonce = /nonce="([^"]+)"/.exec(last.content)?.[1];
      return Response.json({
        choices: [{
          message: {
            tool_calls: [{
              id: "one", type: "function",
              function: { name: "ping_mediary_probe", arguments: JSON.stringify({ nonce, ok: true }) },
            }],
          },
        }],
      });
    },
  });
  const catalog = await (await discover(req("discover", draft))).json();
  expect(catalog).toMatchObject({ ok: true, count: 1, models: [{ id: modelId }] });
  const result = await (await probe(req("probe", { ...draft, modelId }))).json();
  expect(result).toMatchObject({ probe: { ok: true }, proof: expect.any(String) });
  expect(seen).toEqual(["/models", "/chat/completions", "/chat/completions"].map(path => ({
    url: baseURL + path, authorized: true, redirect: true, correctId: true, noSpoofUa: true,
  })));
  const saved = await updateModelCenterAction({
    ...draft, op: "save", displayName: preset.label,
    models: [{ modelId, source: "discovered", proof: result.proof, enabled: true }],
  });
  expect(saved).toMatchObject({ success: true, center: { routing: { defaultRef: null }, connections: [{ presetId: preset.id }] } });
  expect(JSON.stringify([catalog, result, saved])).not.toContain(token);
});

it("counts memory preferences consistently", async () => {
  const { countCueMemoryPreferences } = await import("../../../lib/cue/shared");
  expect(countCueMemoryPreferences([
    { kind: "taste" },
    { kind: "taste", reminder: { mediaType: "movie", tmdbId: 1, title: "X", seasonNumber: 0, condition: "hd" } },
    { kind: "avoid" },
    { kind: "profile" },
  ])).toEqual({ taste: 1, avoid: 1 });
});
