import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearModelCatalogCache, DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository } from "@media-track/workflow";
import { GET as models } from "./models/route";
import { POST as discover } from "./discover/route";
import { POST as probe } from "./probe/route";
import { updateModelCenterAction, restoreFreeLlmAction, saveLlmConfigAction } from "../../actions";
import { readAgentConfig, writeAgentConfig } from "../../../lib/agent-api/config-io";
import { setLlmEndpointTestHooksForTests } from "../../../lib/llm-endpoint-guard";
import { getAccountScopedSettings, resolveAgentModelConfig } from "../../../lib/workflow-runtime";
import type { ModelCenterView } from "../../../lib/llm-providers";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
const fixture = vi.hoisted(() => ({ repo: null as InMemoryWorkflowRepository | null, managed: false }));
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
