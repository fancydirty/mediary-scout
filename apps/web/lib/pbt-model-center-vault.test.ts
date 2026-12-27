import { chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import { generateText } from "ai";
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MOBILE_SYNCED_LLM_SETTING_KEY, parseMobileSyncedLlm } from "@media-track/workflow/sync";
import { renderToStaticMarkup } from "react-dom/server";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID, FREE_LLM_PRESET, InMemoryWorkflowRepository, clearModelCatalogCache,
  createSqliteWorkflowRepository, createAgentModel, type WorkflowRepository,
} from "@media-track/workflow";
import { setLlmEndpointTestHooksForTests } from "./llm-endpoint-guard";
import {
  LLM_PROVIDER_PRESETS, sensitiveModelId, type LlmConnectionDraft, type ModelCenterChange, type ModelRef,
} from "./llm-providers";
import {
  LEGACY_MINIMAX_ANTHROPIC_BASE_URL, MINIMAX_CHAT_BASE_URL, getConnection, issueProbeProof, loadModelCenterView, modelCenterView,
  readModelCenter, resolveConnectionDraft, updateModelCenter,
} from "./llm-model-center";
import { CENTER_SETTING, LEGACY_BACKUP, SECRET_PREFIX, conflict, readCredential, unavailable } from "./llm-vault";
import { getAccountScopedSettings, getLlmConfig, resolveAgentModelConfig } from "./workflow-runtime";
import { buildMobileLlm, loadPrimaryMobileSettings } from "./sync/mobile-snapshots";
import { writeLlmConfig } from "./llm-legacy";
import { LlmConfigForm } from "../components/llm-config-form";

vi.mock("server-only", () => ({}));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const account = DEFAULT_ACCOUNT_ID;
const base = "https://relay.mediary.test/tenant-A/v1";
const other = "https://relay.mediary.test/tenant-B/v1";
const keyA = "fixture-key-for-tenant-A";
const keyB = "fixture-key-for-tenant-B";
const model = "vendor/test-tool-model";
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
let root: string;
let repo: WorkflowRepository & { close?: () => void | Promise<void> };
const load = () => readModelCenter(repo, account);
const change = (c: ModelCenterChange) => updateModelCenter(repo, account, c);
const settings = () => getAccountScopedSettings(account, repo);
const seed = async (baseURL = base, apiKey = keyA, modelId = model) => {
  await repo.setAccountSettingsBatch!(account, [
    { key: "llm_base_url", value: baseURL }, { key: "llm_model_id", value: modelId },
    { key: "llm_api_key", value: apiKey }, { key: "llm_kilo_key_binding", value: "" },
  ]);
};

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), "node_modules", ".model-center-"));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", root);
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
  for (const key of ["AGENT_MODEL_API_KEY", "AGENT_MODEL_ID", "AGENT_MODEL_BASE_URL", "XIAOMI_MIMO_BASE_URL", "XIAOMI_MIMO_API_KEY", "XIAOMI_MIMO_MODEL_ID"]) vi.stubEnv(key, "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  clearModelCatalogCache();
  setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
  repo = new InMemoryWorkflowRepository();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setLlmEndpointTestHooksForTests(null);
  await repo.close?.();
  await rm(root, { recursive: true, force: true });
});

async function verified(draft: LlmConnectionDraft, modelId = model) {
  const resolved = await resolveConnectionDraft(repo, account, draft);
  const proof = await issueProbeProof(repo, account, draft, resolved, modelId, { ok: true, latencyMs: 9, at: Date.now() });
  return { modelId, enabled: true, source: "manual" as const, proof };
}

async function add(baseURL: string, apiKey: string, displayName: string, modelId = model) {
  const draft: LlmConnectionDraft = {
    expectedRevision: (await load()).state.revision, baseURL,
    credential: apiKey ? "replace" : "clear", apiKey,
  };
  const view = await change({ ...draft, op: "save", presetId: "custom", displayName,
    models: [await verified(draft, modelId)] });
  return { connectionId: view.connections.at(-1)!.connectionId, modelId };
}

async function select(ref: ModelRef | null) {
  const { state } = await load();
  return change({ op: "route", expectedRevision: state.revision, routing: { ...state.routing, defaultRef: ref } });
}

describe("credential and connection isolation", () => {
  it("executes all 15 presets × keep / replace / clear / noApiKey without cross-connection key reuse", async () => {
    expect(LLM_PROVIDER_PRESETS).toHaveLength(15);
    const seen = new Set<string>();
    for (const preset of LLM_PROVIDER_PRESETS) {
      const baseURL = preset.baseURL || base;
      const modelId = preset.defaultModel || model;
      const keylessKilo = !!preset.noApiKey;
      const saved: LlmConnectionDraft = {
        expectedRevision: (await load()).state.revision, baseURL,
        credential: "replace", apiKey: keyA, keylessKilo,
      };
      const details = { op: "save" as const, presetId: preset.id, displayName: preset.label };
      const view = await change({ ...details, ...saved, models: [await verified(saved, modelId)] });
      const connectionId = view.connections.at(-1)!.connectionId;
      for (const mode of ["keep", "replace", "noApiKey", "clear"] as const) {
        const draft: LlmConnectionDraft = { ...saved, connectionId, expectedRevision: (await load()).state.revision,
          apiKey: keyB, credential: mode === "noApiKey" ? "replace" : mode, keylessKilo: keylessKilo || mode === "noApiKey" };
        const result = await resolveConnectionDraft(repo, account, draft);
        const expected = draft.keylessKilo || mode === "clear" ? "" : mode === "keep" ? keyA : keyB;
        expect(result.apiKey, preset.id + "/" + mode).toBe(expected);
        if (draft.keylessKilo) expect(result.baseURL).toBe(FREE_LLM_PRESET.baseURL);
        if (mode === "noApiKey" && !keylessKilo) {
          // The anonymous tab can never overwrite the original provider.
          await expect(change({ ...details, ...draft, models: [] })).rejects.toThrow("预设");
          expect(await readCredential(repo, account, result.previous!)).toBe(keyB);
        } else {
          const choice = mode === "replace" ? await verified(draft, modelId)
            : { modelId, enabled: mode !== "clear" || keylessKilo, source: "preset" as const };
          await change({ ...details, ...draft, models: [choice] });
          const c = getConnection((await load()).state, connectionId);
          expect(c.presetId).toBe(preset.id);
          expect(await readCredential(repo, account, c)).toBe(expected);
          expect(c.hasApiKey).toBe(!!expected);
        }
        seen.add(preset.id + "/" + mode);
      }
    }
    expect(seen.size).toBe(LLM_PROVIDER_PRESETS.length * 4);
  }, 15000);

  it("migrates once under concurrent readers and persists only bound ciphertext on a real SQLite profile", async () => {
    const path = join(root, "isolated.sqlite");
    repo = createSqliteWorkflowRepository({ path });
    await seed();
    const views = await Promise.all(Array.from({ length: 6 }, () => load()));
    expect(new Set(views.map(v => v.raw)).size).toBe(1);
    const { state } = views[0]!;
    const c = state.connections[0]!;
    expect(state.revision).toBe(1);
    expect(state.routing.defaultRef).toEqual({ connectionId: c.connectionId, modelId: model });
    expect(await repo.getAccountSetting(account, "llm_api_key")).toBe("");
    for (const name of [CENTER_SETTING, LEGACY_BACKUP, SECRET_PREFIX + c.secretRef]) {
      const value = await repo.getAccountSetting(account, name);
      expect(value).toBeTruthy();
      expect(value).not.toContain(keyA);
    }
    for (const name of ["baseURL", "connectionId", "credentialRev"] as const) {
      await expect(readCredential(repo, account, { ...c, [name]: name === "credentialRev" ? 2 : "changed" })).rejects.toThrow(unavailable);
    }
    await expect(readCredential(repo, "other-account", c)).rejects.toThrow(unavailable);
    const folder = join(root, ".model-center-keys");
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect((await stat(join(folder, files[0]!))).mode & 0o777).toBe(0o600);
    await repo.close?.();
    repo = createSqliteWorkflowRepository({ path });
    expect(await getLlmConfig(settings())).toMatchObject({ baseURL: base, apiKey: keyA, modelId: model });
    expect((await load()).state.connections).toHaveLength(1);
  });

  it("fails closed without protected storage, preserving the original slot", async () => {
    await seed();
    const dir = join(root, ".model-center-keys");
    await mkdir(dir);
    await chmod(dir, 0o755);
    await expect(load()).rejects.toThrow(unavailable);
    expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
    expect(await repo.getAccountSetting(account, "llm_api_key")).toBe(keyA);
  });

  it("keeps both tenant keys and connection IDs over arbitrary switches, including Kilo", async () => {
    await seed();
    const a = (await load()).state.routing.defaultRef!;
    const b = await add(other, keyB, "租户 B");
    const third = await add(base, "third-connection-key", "同服务另一账户");
    expect(new Set([a, b, third].map(r => r.connectionId)).size).toBe(3);
    expect((await load()).state.routing.defaultRef).toEqual(a);
    await fc.assert(fc.asyncProperty(fc.constantFrom(a, b, third, null), async ref => {
      if (!ref) await change({ op: "free", expectedRevision: (await load()).state.revision });
      else await select(ref);
      const resolved = await resolveAgentModelConfig(settings());
      expect(resolved.apiKey).toBe(ref === a ? keyA : ref === b ? keyB : ref === third ? "third-connection-key" : undefined);
      if (!ref) expect(resolved).toMatchObject(FREE_LLM_PRESET);
      const { state } = await load();
      expect(await readCredential(repo, account, getConnection(state, a.connectionId))).toBe(keyA);
      expect(await readCredential(repo, account, getConnection(state, b.connectionId))).toBe(keyB);
    }), { numRuns: 35 });
    const { state } = await load();
    const view = modelCenterView(state);
    const markup = renderToStaticMarkup(createElement(LlmConfigForm, {
      initialView: view, onBack: () => {},
    }));
    expect(markup).toContain("租户 B");
    expect(JSON.stringify([view, markup])).not.toMatch(/fixture-key-for-tenant|third-connection-key|secretRef|sealedSecret/);
  });

  it("rejects a kept credential or replayed probe across path, port, key and model changes", async () => {
    await seed();
    const { state } = await load();
    const draft: LlmConnectionDraft = { baseURL: base, credential: "keep",
      connectionId: state.connections[0]!.connectionId, expectedRevision: state.revision };
    const item = await verified(draft);
    for (const patch of [{ baseURL: other }, { baseURL: base.replace("https:", "http:") },
      { baseURL: base.replace(".test/", ".test:8443/") }, { baseURL: "https://unrelated.test/v1" }]) {
      await expect(resolveConnectionDraft(repo, account, { ...draft, ...patch })).rejects.toThrow("地址已改变");
      expect((await resolveConnectionDraft(repo, account, { ...draft, ...patch, credential: "clear" })).apiKey).toBe("");
      await expect(change({ ...draft, ...patch, op: "save", displayName: "测试", presetId: "custom", models: [item],
        credential: "replace", apiKey: keyB })).rejects.toThrow("失效");
    }
    await expect(change({ ...draft, op: "save", displayName: "测试", presetId: "custom", models: [{ ...item, modelId: "other" }] })).rejects.toThrow("失效");
    await expect(change({ op: "delete", expectedRevision: 1, connectionId: draft.connectionId! })).rejects.toThrow("请先切换");
  });
});

describe("profile CAS and usage routing", () => {
  it("publishes one winner under contention, clears the losing ciphertext, and never mixes profile and mounted data", async () => {
    await seed();
    const { state } = await load();
    const c = state.connections[0]!;
    const update = async (apiKey: string) => {
      const draft: LlmConnectionDraft = { expectedRevision: state.revision, connectionId: c.connectionId,
        baseURL: c.baseURL, credential: "replace", apiKey };
      const item = await verified(draft);
      return { ...draft, op: "save" as const, presetId: c.presetId, displayName: c.displayName,
        models: [item] };
    };
    const commands = await Promise.all([update("first-replacement"), update("second-replacement")]);
    const set = repo.compareAndSetAccountSettingsBatch!.bind(repo);
    const staged = vi.spyOn(repo, "compareAndSetAccountSetting");
    let count = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(repo, "compareAndSetAccountSettingsBatch").mockImplementation(async (...args) => {
      expect(args[1]).toBe(CENTER_SETTING);
      expect(args[3].every(e => e.key.startsWith("llm_"))).toBe(true);
      expect(JSON.stringify(args[3])).not.toContain("replacement");
      if (++count === 2) release();
      await gate;
      return set(...args);
    });
    const results = await Promise.allSettled(commands.map(change));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")?.reason.message).toBe(conflict);
    const winner = commands[results.findIndex(r => r.status === "fulfilled")]!;
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe(winner.apiKey);
    const stagedRows = staged.mock.calls.filter(([, key, prior]) => key.startsWith(SECRET_PREFIX) && prior === null);
    expect(stagedRows).toHaveLength(2);
    const survivors = await Promise.all(stagedRows.map(([, key]) => repo.getAccountSetting(account, key)));
    expect(survivors.filter(Boolean)).toHaveLength(1);
    expect(await repo.getAccountSetting(account, SECRET_PREFIX + c.secretRef)).toBe("");
    await expect(change({ op: "free", expectedRevision: state.revision })).rejects.toThrow(conflict);
  });

  it("preserves migrated credentials through both legacy writers and rejects stale Agent API revisions", async () => {
    await seed();
    const current = await resolveAgentModelConfig(settings());
    const a = (await load()).state.routing.defaultRef!;
    await writeLlmConfig(repo, account, { baseURL: other, modelId: model, apiKey: keyB }, "agent");
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe(keyB);
    await expect(writeLlmConfig(repo, account, { expectedRevision: 1, modelId: "late" }, "agent")).rejects.toThrow(conflict);
    await writeLlmConfig(repo, account, {}, "free");
    expect(await resolveAgentModelConfig(settings())).toMatchObject(FREE_LLM_PRESET);
    expect((await load()).state.connections).toHaveLength(3);
    await select(a);
    expect((await getLlmConfig(settings())).apiKey).toBe(keyA);
    expect(await repo.getAccountSetting(account, "llm_api_key")).toBe("");
    expect(current.apiKey).toBe(keyA);
  });

  it("resolves immutable per-task routes, preserves dormant drafts, and blocks removal of routed models", async () => {
    await seed();
    const a = (await load()).state.routing.defaultRef!;
    const b = await add(other, keyB, "Cue");
    const fast = await add(base, "fast-api-key", "摘要");
    const standby = await add(other, "fallback-key", "备用");
    const routing = { defaultRef: a, enabled: true, overrides: { cue: b, acquire: a, fast }, fallbackRef: standby };
    const view = await change({ op: "route", expectedRevision: 4, routing });
    const task = await resolveAgentModelConfig(settings(), "cue");
    expect(task).toMatchObject({ apiKey: keyB, fallback: { apiKey: "fallback-key" } });
    expect(Object.isFrozen(task)).toBe(true);
    expect(Object.isFrozen(task.fallback)).toBe(true);
    expect((await resolveAgentModelConfig(settings(), "acquire")).apiKey).toBe(keyA);
    expect((await resolveAgentModelConfig(settings(), "fast")).apiKey).toBe("fast-api-key");
    expect((await resolveAgentModelConfig(settings(), "fast", process.env, false)).fallback).toBeUndefined();
    await expect(change({ op: "delete", expectedRevision: view.revision, connectionId: b.connectionId })).rejects.toThrow("请先切换");
    await expect(change({ op: "route", expectedRevision: view.revision, routing: {
      ...routing, defaultRef: { ...a, modelId: "unregistered" },
    } })).rejects.toThrow("保持启用");
    const off = await change({ op: "route", expectedRevision: view.revision, routing: { ...routing, enabled: false } });
    for (const role of ["default", "cue", "acquire", "fast"] as const) {
      const next = await resolveAgentModelConfig(settings(), role);
      expect(next.apiKey).toBe(keyA);
      expect(next.fallback).toBeUndefined();
    }
    expect(off.routing.overrides).toEqual(routing.overrides);
    expect(task.apiKey).toBe(keyB);
    await change({ op: "route", expectedRevision: off.revision, routing: { ...off.routing, enabled: true } });
    expect((await resolveAgentModelConfig(settings(), "cue")).apiKey).toBe(keyB);
  });

  it("never enables an unprobed model, and a retained or failed proof cannot survive a key rotation", async () => {
    const ref = await add(base, keyA, "A");
    const command = { op: "save" as const, connectionId: ref.connectionId, expectedRevision: 1, presetId: "custom",
      baseURL: base, credential: "replace" as const, apiKey: keyB,
      displayName: "A", models: [{ modelId: model, source: "manual" as const, enabled: true }] };
    await expect(change(command)).rejects.toThrow("先实测");
    const cleared = await change({ ...command, credential: "clear", models: [{ ...command.models[0]!, enabled: false }] });
    expect(cleared.connections[0]).toMatchObject({ hasApiKey: false, credentialRev: 2, apiKeyMask: null });
    expect(cleared.connections[0]!.models[0]!.probe).toBeUndefined();
    const after = await change({ op: "delete", expectedRevision: cleared.revision, connectionId: ref.connectionId });
    expect(after.connections).toHaveLength(0);
    await expect(change({ ...command, expectedRevision: after.revision })).rejects.toThrow("找不到");
  });
});

const okResponse = () => Response.json({ id: "fixture", model: "success",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
const call: LanguageModelV3CallOptions = { prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] };
const routeModel = (fetch: typeof globalThis.fetch) => createAgentModel({
  baseURL: base, apiKey: keyA, modelId: model,
  fallback: { baseURL: other, apiKey: keyB, modelId: "standby", scope: "public" },
  ssrfPolicy: { lookupImpl: publicDns }, fetch,
}) as LanguageModelV3;

describe("one fallback before task output", () => {
  it.each([429, 502, 503, 504])("switches once for HTTP %s or a 200 envelope, using only the backup's key", async status => {
    for (const envelope of [true, false]) {
      const auth: (string | null)[] = [];
      const model = routeModel(async (url, init) => {
        auth.push(new Headers(init?.headers).get("authorization"));
        if (String(url).startsWith(base)) return Response.json({ error: { message: "busy", code: status } },
          { status: envelope ? 200 : status });
        expect(String(url)).toBe(other + "/chat/completions");
        expect(JSON.parse(String(init?.body)).model).toBe("standby");
        return okResponse();
      });
      expect((await generateText({ model, prompt: "ping", maxRetries: 0 })).text).toBe("ok");
      await model.doGenerate(call);
      expect(auth).toEqual(["Bearer " + keyA, "Bearer " + keyB, "Bearer " + keyB]);
    }
  });

  it.each([400, 401, 403, 408, 500, "policy_denied"])("does not switch after %s", async code => {
    const fetch = vi.fn(async () => Response.json({ error: { message: "blocked", code } },
      { status: typeof code === "string" ? 200 : code }));
    await expect(routeModel(fetch).doGenerate(call)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not switch on later tool steps, after a partial stream, or on backup failure", async () => {
    const busy = () => Response.json({ error: { code: 429, message: "busy" } }, { status: 429 });
    const first = vi.fn(async () => busy());
    await expect(routeModel(first).doGenerate({ prompt: [...call.prompt, { role: "tool", content: [] }] })).rejects.toThrow();
    expect(first).toHaveBeenCalledTimes(1);
    const both = vi.fn(async () => busy());
    await expect(routeModel(both).doGenerate(call)).rejects.toThrow();
    expect(both).toHaveBeenCalledTimes(2);
    const events = [{ choices: [{ index: 0, delta: { role: "assistant", content: "visible" } }] },
      { error: { code: 429, message: "busy" } }];
    const fetch = vi.fn(async () => new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } }));
    const result = await routeModel(fetch).doStream(call);
    const parts: string[] = [];
    await result.stream.pipeTo(new WritableStream({ write: part => { parts.push(part.type); } }));
    expect(parts).toContain("text-delta");
    expect(parts).toContain("error");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses private to public routes including re-resolved LAN addresses", async () => {
    for (const local of ["http://127.0.0.1:11434/v1", "https://intranet.mediary.test/v1"]) {
      const a = await add(local, "", local);
      const b = await add(other, keyB, "backup for " + local);
      setLlmEndpointTestHooksForTests({ lookupImpl: async name => name.startsWith("intranet")
        ? [{ address: "192.168.0.2", family: 4 }] : publicDns() });
      await change({ op: "route", expectedRevision: (await load()).state.revision,
        routing: { enabled: true, defaultRef: a, overrides: {}, fallbackRef: b } });
      expect((await resolveAgentModelConfig(settings(), "cue")).fallback).toBeUndefined();
    }
  });
});

describe("default cinema-wide sharing for public HTTPS models", () => {
  it("publishes exactly the active Cue public HTTPS credential by default and swaps/revokes on route change", async () => {
    const a = await add("https://api.example.com/a", keyA, "默认");
    const b = await add("https://api.example.com/b", keyB, "Cue");
    const standby = await add("https://api.example.com/fallback", "backup-only-key", "备用");
    const acquire = await add("https://api.example.com/patrol", "patrol-only-key", "找片");
    const localOnly = await add("http://127.0.0.1:11434/v1", "not-for-mobile", "本机");
    const routing = { defaultRef: a, overrides: { cue: b, acquire }, fallbackRef: standby, enabled: true };
    await change({ op: "route", expectedRevision: 5, routing });
    const values = await loadPrimaryMobileSettings(repo, account, null);
    const exported = values.get(MOBILE_SYNCED_LLM_SETTING_KEY)!;
    expect(parseMobileSyncedLlm(exported)).toMatchObject({ mode: "synced_primary", baseUrl: "https://api.example.com/b", apiKey: keyB });
    expect(exported).not.toMatch(/fixture-key-for-tenant-A|backup-only|patrol-only|not-for-mobile|connectionId|secretRef/);
    expect(exported.split(keyB)).toHaveLength(2);
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => {
      await change({ op: "route", expectedRevision: 6, routing: { ...routing, overrides: { cue: localOnly } } });
      return publicDns();
    } });
    const revoked = await buildMobileLlm(repo, account);
    expect(revoked).toMatchObject({ mode: "kilo_free" });
    expect(revoked.apiKey).toBeUndefined();
    setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
  });

  it.each([
    ["http://127.0.0.1:11434/v1", keyA, "private_primary_endpoint"],
    ["https://relay.example.com/v1", "k".repeat(4097), "incompatible_credential"],
  ])("publishes a safe v1 fallback for %s", async (url, key, reason) => {
    await select(await add(url, key, "主机"));
    const result = await buildMobileLlm(repo, account);
    expect(parseMobileSyncedLlm(result)).toMatchObject({ mode: "kilo_free", fallbackReason: reason });
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(url);
  });

  it("classifies LAN DNS before key limits, and refuses public IP literals without labeling them private", async () => {
    await select(await add("https://lan.example.com/v1", "x".repeat(4097), "局域网"));
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "192.168.2.10", family: 4 }] });
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    await select(await add("https://93.184.216.34/v1", keyA, "仅地址"));
    const denied = await buildMobileLlm(repo, account);
    expect(denied).toMatchObject({ mode: "kilo_free", fallbackReason: "incompatible_protocol" });
    expect(denied.apiKey).toBeUndefined();
    setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
    await select(await add("http://models.example.com/v1", keyB, "非加密地址"));
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "kilo_free", fallbackReason: "incompatible_protocol" });
  });

  it("shares official Anthropic HTTPS endpoint by default over Chat Completions", async () => {
    await select(await add("https://api.anthropic.com/v1", keyA, "Claude", "claude-sonnet-5-5"));
    const result = await buildMobileLlm(repo, account);
    expect(parseMobileSyncedLlm(result)).toMatchObject({
      mode: "synced_primary", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", apiKey: keyA,
    });
  });

  it("rejects mixed public/private DNS, environment secrets and unpaired residual keys", async () => {
    vi.stubEnv("AGENT_MODEL_BASE_URL", "https://api.example.com/env");
    vi.stubEnv("AGENT_MODEL_ID", model);
    vi.stubEnv("AGENT_MODEL_API_KEY", "environment-only");
    expect((await resolveAgentModelConfig(settings())).source).toBe("env");
    expect((await buildMobileLlm(repo, account)).apiKey).toBeUndefined();
    expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "192.168.2.10", family: 4 }] });
    const local = await buildMobileLlm(repo, account);
    expect(local).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    expect(local.apiKey).toBeUndefined();
    setLlmEndpointTestHooksForTests({ lookupImpl: publicDns });
    await repo.setAccountSetting(account, "llm_api_key", "unpaired");
    expect((await load()).state.needsConfirmation).toBe(true);
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe("environment-only");
    await select(await add("https://relay.example.com/v1", "k".repeat(4096), "边界"));
    expect((await buildMobileLlm(repo, account)).apiKey).toHaveLength(4096);
    const view = async () => loadModelCenterView(repo, account, (await load()).state);
    const privateDns = async () => [{ address: "10.1.1.1", family: 4 }];
    setLlmEndpointTestHooksForTests({ lookupImpl: privateDns });
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    expect(await view()).toMatchObject({ cueEndpointScope: "private" });
    for (const lookupImpl of [async () => [...await publicDns(), ...await privateDns()], async () => []]) {
      setLlmEndpointTestHooksForTests({ lookupImpl });
      const result = await buildMobileLlm(repo, account);
      expect(result).toMatchObject({ mode: "kilo_free", fallbackReason: "dns_unverified" });
      expect(result.apiKey).toBeUndefined();
      expect(await view()).toMatchObject({ cueEndpointScope: "unknown" });
    }
  });
});

it("round-trips the active public Cue route over the encrypted v2 mailbox and replaces it when switched to local-only", async () => {
  const { managedFixture } = await import("./sync/test-worker");
  const { EnvelopeReplicaAdapter, runSyncCycle, openSyncRecord } = await import("@media-track/workflow/sync");
  const { createMemoryReplicaStore } = await import("../../../packages/workflow/src/mobile-testing/index.js");
  const site = await managedFixture();
  try {
    const host = site.device("nas");
    repo = host.repo;
    await host.start();
    const general = await add("https://api.example.com/general", keyA, "通用");
    const cue = await add("https://api.example.com/assistant", keyB, "手机");
    const backup = await add("https://api.example.com/b", "standby-not-on-phone", "回退");
    const routing = { defaultRef: general, enabled: true, overrides: { cue }, fallbackRef: backup };
    await change({ op: "route", expectedRevision: 3, routing });
    expect(await host.local.getAccountSetting(account, CENTER_SETTING)).toBeTruthy();
    expect(await (await host.s.currentRepository()).getAccountSetting(account, CENTER_SETTING)).toBeNull();
    const phone = await site.f.app("mobile");
    const grant = await phone.client.redeem((await host.s.action({ op: "quick" })).quick!.ticket);
    const client = phone.client.data(grant);
    const deviceId = client.managedDevice;
    const adapter = new EnvelopeReplicaAdapter({ store: createMemoryReplicaStore(), deviceId });
    async function pull() {
      await host.s.action({ op: "sync" });
      const result = await runSyncCycle({ client, keys: grant.keys, deviceId, adapter });
      expect(result.pushed).toBe(0);
      return parseMobileSyncedLlm((await adapter.getLocalRecord("setting", MOBILE_SYNCED_LLM_SETTING_KEY))?.envelope.payload);
    }
    expect(await pull()).toMatchObject({ mode: "synced_primary", apiKey: keyB, model });
    const wire = [...site.f.box.records.values()];
    expect(wire.some(row => row.ct.includes(keyB))).toBe(false);
    const plain = JSON.stringify(await Promise.all(wire.map(row => openSyncRecord(grant.keys, row))));
    for (const secret of [keyA, "standby-not-on-phone", SECRET_PREFIX, CENTER_SETTING]) expect(plain).not.toContain(secret);
    const localOnly = await add("http://127.0.0.1:11434/v1", "local-secret", "本机");
    await change({ op: "route", expectedRevision: (await load()).state.revision, routing: { ...routing, overrides: { cue: localOnly } } });
    const next = await pull();
    expect(next).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    expect(next.apiKey).toBeUndefined();
    const connection = getConnection((await load()).state, cue.connectionId);
    expect(await readCredential(repo, account, connection)).toBe(keyB);
    repo = new InMemoryWorkflowRepository();
  } finally { await site.close(); }
}, 20000);

it("uses the structured SSE error before text, suppresses raw events, and never forwards caller auth to standby", async () => {
  const seen: (string | null)[] = [];
  const gateway = routeModel(async (url, init) => {
    seen.push(new Headers(init?.headers).get("authorization"));
    const event = String(url).startsWith(base)
      ? { error: { message: "busy", code: 429 } }
      : { choices: [{ index: 0, delta: { role: "assistant", content: "fallback response" } }] };
    return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const { stream } = await gateway.doStream({ ...call, headers: { authorization: "Bearer original-header" } });
  const events: string[] = [];
  await stream.pipeTo(new WritableStream({ write(part) { events.push(part.type); } }));
  expect(events).toContain("text-delta");
  expect(events).not.toContain("raw");
  expect(seen).toEqual(["Bearer original-header", "Bearer " + keyB]);
});

it("cannot switch a still-pending first request after a concurrent invocation has already returned", async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const urls: string[] = [];
  const gateway = routeModel(async input => {
    urls.push(String(input));
    if (urls.length > 1) return okResponse();
    await waiting;
    return Response.json({ error: { code: 503, message: "busy" } }, { status: 503 });
  });
  const slow = gateway.doGenerate(call);
  await gateway.doGenerate(call);
  release();
  await expect(slow).rejects.toThrow();
  expect(urls).toEqual([base + "/chat/completions", base + "/chat/completions"]);
});

it("denies previously saved keys on insecure storage, including through the old form and Agent API", async () => {
  repo = createSqliteWorkflowRepository({ path: join(root, "no-protection.sqlite") });
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
  for (const mode of ["form", "agent"] as const) {
    await expect(writeLlmConfig(repo, account, { baseURL: base, modelId: model, apiKey: keyA }, mode)).rejects.toThrow(unavailable);
  }
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
  expect(await repo.getAccountSetting(account, "llm_api_key")).toBeNull();
  await seed();
  await expect(writeLlmConfig(repo, account, {}, "free")).rejects.toThrow(unavailable);
  expect(await repo.getAccountSetting(account, "llm_api_key")).toBe(keyA);
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
});

const testAdmin = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
it.skipIf(!testAdmin)("migrates and rotates an encrypted Postgres profile atomically across independent connections", async () => {
  const { randomUUID } = await import("node:crypto");
  const { default: pg } = await import("pg");
  const { createPostgresWorkflowRepositorySync } = await import("@media-track/workflow");
  const name = "model_center_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: testAdmin! });
  const location = new URL(testAdmin!);
  location.pathname = "/" + name;
  await admin.connect();
  let created = false;
  try {
    await admin.query("CREATE DATABASE " + name);
    created = true;
    const a = createPostgresWorkflowRepositorySync({ connectionString: location.toString() });
    const b = createPostgresWorkflowRepositorySync({ connectionString: location.toString() });
    try {
      repo = a;
      await seed();
      const migrated = await Promise.all([a, b].map(store => readModelCenter(store, account)));
      expect(migrated[0]!.raw).toBe(migrated[1]!.raw);
      const changes = await Promise.allSettled([a, b].map((store, index) => writeLlmConfig(store, account, {
        expectedRevision: 1, apiKey: "rotated-credential-" + index,
      }, "agent")));
      expect(changes.filter(r => r.status === "fulfilled")).toHaveLength(1);
      const expected = "rotated-credential-" + changes.findIndex(r => r.status === "fulfilled");
      expect((await getLlmConfig(getAccountScopedSettings(account, b))).apiKey).toBe(expected);
      expect(await b.getAccountSetting(account, LEGACY_BACKUP)).toBe("");
      expect(await b.getAccountSetting(account, "llm_api_key")).toBe("");
      const { state } = await load();
      expect(state.revision).toBe(2);
      expect(state.connections[0]!.connectionId).toBe(migrated[0]!.state.connections[0]!.connectionId);
    } finally {
      repo = new InMemoryWorkflowRepository();
      await Promise.all([a.close(), b.close()]);
    }
  } finally {
    try { if (created) await admin.query("DROP DATABASE " + name); }
    finally { await admin.end(); }
  }
}, 20000);

it("observes a route switch while the other mobile snapshots are still being built", async () => {
  const a = await add("https://api.example.com/shared", keyA, "手机");
  const b = await add("http://127.0.0.1:11434/v1", keyB, "本机");
  await select(a);
  const read = repo.getAccountSetting.bind(repo);
  let reads = 0;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(repo, "getAccountSetting").mockImplementation(async (...args) => {
    const result = await read(...args);
    if (args[1] === CENTER_SETTING && ++reads === 2) release();
    return result;
  });
  vi.spyOn(repo, "listNotifications").mockImplementationOnce(async () => {
    await Promise.race([ready, new Promise<void>(resolve => setTimeout(resolve, 40))]);
    await select(b);
    return [];
  });
  const payload = (await loadPrimaryMobileSettings(repo, account, null)).get(MOBILE_SYNCED_LLM_SETTING_KEY);
  expect(parseMobileSyncedLlm(payload)).toMatchObject({ mode: "kilo_free" });
  expect(payload).not.toContain(keyA);
});

describe("Stage 5a polish regressions", () => {
  it("degrades an unreadable standby credential without breaking a healthy primary", async () => {
    const primary = await add(base, keyA, "主连接");
    const standby = await add(other, keyB, "备用连接");
    const view = await change({
      op: "route", expectedRevision: (await load()).state.revision,
      routing: { defaultRef: primary, enabled: true, overrides: {}, fallbackRef: standby },
    });
    const backupConn = getConnection((await load()).state, standby.connectionId);
    await repo.setAccountSetting(account, SECRET_PREFIX + backupConn.secretRef, "");
    const resolved = await resolveAgentModelConfig(settings(), "default");
    expect(resolved).toMatchObject({ baseURL: base, apiKey: keyA, modelId: model });
    expect(resolved.fallback).toBeUndefined();
    const primaryConn = getConnection((await load()).state, primary.connectionId);
    await repo.setAccountSetting(account, SECRET_PREFIX + primaryConn.secretRef, "");
    await expect(resolveAgentModelConfig(settings(), "default")).rejects.toThrow(unavailable);
    expect(view.revision).toBe(3);
  });

  it("losslessly migrates legacy kimi-coding, minimax anthropic URL, and old anthropic-AAD sealed credentials with zero key loss", async () => {
    const { randomUUID } = await import("node:crypto");
    const { withModelKey } = await import("./llm-vault");
    const { seal } = await import("./sync/v2-protection");
    const kimiId = randomUUID();
    const kimiRef = randomUUID();
    const miniId = randomUUID();
    const miniRef = randomUUID();
    const kimiLegacy = {
      connectionId: kimiId, presetId: "kimi-coding", displayName: "Kimi Coding Plan",
      baseURL: "https://api.kimi.com/coding/v1", protocol: "anthropic" as const,
      hasApiKey: true, apiKeyMask: "••••nt-A", credentialRev: 1, secretRef: kimiRef,
      shareWithMobile: false, updatedAt: Date.now(), legacy: true,
      models: [{ modelId: "k3.2-flash", enabled: true, source: "legacy" as const }],
    };
    const miniLegacy = {
      connectionId: miniId, presetId: "minimax", displayName: "MiniMax",
      baseURL: LEGACY_MINIMAX_ANTHROPIC_BASE_URL, protocol: "anthropic" as const,
      hasApiKey: true, apiKeyMask: "••••nt-B", credentialRev: 1, secretRef: miniRef,
      shareWithMobile: true, updatedAt: Date.now(),
      models: [{ modelId: "MiniMax-M3.1-Flash", enabled: true, source: "preset" as const }],
    };
    const kimiSealed = await withModelKey(repo, account, true, (key, purpose) =>
      seal(key, purpose(["credential", kimiLegacy.connectionId, kimiLegacy.credentialRev, "anthropic", kimiLegacy.baseURL, kimiRef]), keyA));
    const miniSealed = await withModelKey(repo, account, true, (key, purpose) =>
      seal(key, purpose(["credential", miniLegacy.connectionId, miniLegacy.credentialRev, "anthropic", miniLegacy.baseURL, miniRef]), keyB));
    await repo.setAccountSetting(account, SECRET_PREFIX + kimiRef, kimiSealed);
    await repo.setAccountSetting(account, SECRET_PREFIX + miniRef, miniSealed);
    await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify({
      v: 1, revision: 3, connections: [kimiLegacy, miniLegacy],
      routing: { defaultRef: { connectionId: kimiId, modelId: "k3.2-flash" }, enabled: false, overrides: {}, fallbackRef: null },
    }));

    const after = (await load()).state;
    expect(after.connections).toHaveLength(2);
    const kimiNorm = getConnection(after, kimiId);
    expect(kimiNorm).toMatchObject({ presetId: "custom", displayName: "我的 Kimi", baseURL: "https://api.kimi.com/coding/v1", protocol: "openai-compatible" });
    expect("shareWithMobile" in kimiNorm).toBe(false);
    expect(await readCredential(repo, account, kimiNorm)).toBe(keyA);

    const miniNorm = getConnection(after, miniId);
    expect(miniNorm).toMatchObject({ presetId: "minimax", baseURL: MINIMAX_CHAT_BASE_URL, protocol: "openai-compatible" });
    expect(await readCredential(repo, account, miniNorm)).toBe(keyB);

    // Public view never leaks legacy AAD markers or shareWithMobile.
    const viewJson = JSON.stringify(modelCenterView(after));
    expect(viewJson).not.toMatch(/legacyProtocol|legacyBaseURL|shareWithMobile|kimi-coding|Kimi Coding Plan/);

    // Legacy model-only update still preserves migrated key.
    await writeLlmConfig(repo, account, { modelId: "k3.1-pro" }, "agent");
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe(keyA);
    expect((await resolveAgentModelConfig(settings())).modelId).toBe("k3.1-pro");
  });

  it("no-ops on empty agent LLM patches without advancing revision, and runs production writeLlmConfig with keystore", async () => {
    repo = createSqliteWorkflowRepository({ path: join(root, "legacy-prod.sqlite") });
    await seed();
    const before = (await load()).state.revision;
    expect(await writeLlmConfig(repo, account, {}, "agent")).toEqual({ updated: [] });
    expect((await load()).state.revision).toBe(before);
    await writeLlmConfig(repo, account, { modelId: "second-model" }, "agent");
    const after = (await load()).state;
    expect(after.revision).toBe(before + 1);
    expect(after.routing.defaultRef?.modelId).toBe("second-model");
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe(keyA);
  });

  it("loads the vault key once when verifying multiple probe proofs in one save", async () => {
    const draft: LlmConnectionDraft = {
      expectedRevision: (await load()).state.revision, baseURL: base,
      credential: "replace", apiKey: keyA,
    };
    const resolved = await resolveConnectionDraft(repo, account, draft);
    const ids = Array.from({ length: 12 }, (_, idx) => `vendor/model-${idx}`);
    const models = await Promise.all(ids.map(async modelId => ({
      modelId, enabled: true, source: "manual" as const,
      proof: await issueProbeProof(repo, account, draft, resolved, modelId, { ok: true, latencyMs: 5, at: Date.now() }),
    })));
    const get = vi.spyOn(repo, "getAccountSetting");
    await change({ ...draft, op: "save", presetId: "custom", displayName: "批量实测", models });
    const vaultKeyReads = get.mock.calls.filter(([, key]) => key === "llm_vault_key_v1").length;
    // One load for batch proof verification + one load for staging the new credential.
    expect(vaultKeyReads).toBe(2);
  });

  it("clears needsConfirmation after a valid save while backing up incomplete legacy data", async () => {
    await repo.setAccountSetting(account, "llm_api_key", "unpaired-legacy-secret");
    expect((await load()).state.needsConfirmation).toBe(true);
    await add(base, keyA, "已修正连接");
    expect((await load()).state.needsConfirmation).toBeUndefined();
    const backup = await repo.getAccountSetting(account, LEGACY_BACKUP);
    expect(backup).toBeTruthy();
    expect(backup).not.toContain("unpaired-legacy-secret");
  });

  it("reuses an existing matching keyless Kilo connection on repeated legacy saves", async () => {
    await writeLlmConfig(repo, account, { keylessKilo: true, modelId: FREE_LLM_PRESET.modelId }, "form");
    const first = (await load()).state.connections;
    expect(first).toHaveLength(1);
    await writeLlmConfig(repo, account, { keylessKilo: true, modelId: FREE_LLM_PRESET.modelId }, "form");
    await writeLlmConfig(repo, account, { keylessKilo: true, modelId: FREE_LLM_PRESET.modelId }, "agent");
    expect((await load()).state.connections).toHaveLength(1);
    expect((await load()).state.connections[0]!.connectionId).toBe(first[0]!.connectionId);
  });

  it.each(["migrate", "agent", "migrated-legacy-flag"] as const)("publishes public HTTPS migrated route %s by default while clearing legacy shareWithMobile field", async mode => {
    const baseURL = "https://api.example.com/tenant-A/v1";
    if (mode === "agent") await writeLlmConfig(repo, account, { baseURL, modelId: model, apiKey: keyA }, "agent");
    else await seed(baseURL);
    const { state } = await load();
    if (mode === "migrated-legacy-flag") {
      await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify({
        ...state,
        connections: state.connections.map(c => ({ ...c, shareWithMobile: false })),
      }));
    }
    const migrated = (await load()).state.connections[0]!;
    expect("shareWithMobile" in migrated).toBe(false);
    expect("mobileReviewRequired" in modelCenterView((await load()).state).connections[0]!).toBe(false);
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "synced_primary", baseUrl: baseURL, apiKey: keyA });
  });

  it("does not publish an unmigrated legacy DB slot without a model-center connection", async () => {
    const baseURL = "https://api.example.com/v1";
    await seed(baseURL);
    vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
    const resolved = await resolveAgentModelConfig(settings(), "cue", process.env, false);
    expect(resolved).toMatchObject({ source: "db", baseURL, apiKey: keyA });
    const lookupImpl = vi.fn(publicDns);
    setLlmEndpointTestHooksForTests({ lookupImpl });
    expect(await buildMobileLlm(repo, account)).toMatchObject({ mode: "kilo_free", fallbackReason: "sharing_disabled" });
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "10.2.3.4", family: 4 }] });
    const lan = await buildMobileLlm(repo, account);
    expect(lan).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    expect(lan.apiKey).toBeUndefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("publishes rotated key for the active public HTTPS route by default", async () => {
    const ref = await add("https://api.example.com/a", keyA, "A");
    await select(ref);
    const draft = { ...ref, expectedRevision: 2, baseURL: "https://api.example.com/b",
      credential: "replace" as const, apiKey: keyB };
    const { modelId: _id, ...command } = draft;
    await change({ ...command, op: "save", displayName: "A", presetId: "custom",
      models: [await verified(command)] });
    expect(await buildMobileLlm(repo, account)).toMatchObject({
      mode: "synced_primary", baseUrl: "https://api.example.com/b", apiKey: keyB,
    });
    expect((await resolveAgentModelConfig(settings())).apiKey).toBe(keyB);
  });

  it("withdraws a public route while DNS is unverified", async () => {
    await select(await add("https://api.example.com/shared", keyA, "手机"));
    for (const lookupImpl of [async () => { throw new Error("offline"); }, async () => [{ address: "198.18.0.45", family: 4 }]]) {
      setLlmEndpointTestHooksForTests({ lookupImpl });
      const result = await buildMobileLlm(repo, account);
      expect(result.mode).toBe("kilo_free");
      expect(result.apiKey).toBeUndefined();
    }
  });

  it("preserves explanatory displayLabel for fallbackReason=unconfigured", () => {
    const parsed = parseMobileSyncedLlm({
      v: 1, mode: "kilo_free", baseUrl: FREE_LLM_PRESET.baseURL, model: FREE_LLM_PRESET.modelId,
      displayLabel: "Kilo 免费池（主机模型暂不可用）", fallbackReason: "unconfigured",
    });
    expect(parsed).toMatchObject({
      mode: "kilo_free", fallbackReason: "unconfigured", displayLabel: "Kilo 免费池（主机模型暂不可用）",
    });
  });
});

describe("R2.03 durable credential lifecycle", () => {
  it("never exposes saved customHeader values in modelCenterView and preserves them across read/route", async () => {
    const draft: LlmConnectionDraft = {
      expectedRevision: (await load()).state.revision,
      baseURL: base,
      credential: "replace",
      apiKey: keyA,
      customHeadersIntent: "replace",
      customHeaders: { "User-Agent": "PrivateClient/9.9", "x-tenant-token": "super-secret-header-value" },
    };
    const item = await verified(draft);
    const saved = await change({
      ...draft, op: "save", presetId: "custom", displayName: "自定义头网关", activate: true, models: [item],
    });
    expect(saved.routing.defaultRef).toEqual({ connectionId: saved.connections[0]!.connectionId, modelId: model });
    expect(saved.connections[0]!.customHeaderNames).toEqual(["User-Agent", "x-tenant-token"]);
    const raw = await repo.getAccountSetting(account, CENTER_SETTING);
    expect(raw).not.toContain("super-secret-header-value");
    expect(JSON.stringify(saved)).not.toContain("super-secret-header-value");
    expect(JSON.stringify(saved)).not.toContain("PrivateClient/9.9");
    const resolved = await resolveAgentModelConfig(settings());
    expect(resolved.customHeaders).toEqual({ "User-Agent": "PrivateClient/9.9", "x-tenant-token": "super-secret-header-value" });
    // Modifying a custom header invalidates the proof.
    await expect(change({
      ...draft,
      expectedRevision: saved.revision,
      connectionId: saved.connections[0]!.connectionId,
      op: "save",
      presetId: "custom",
      displayName: "自定义头网关",
      customHeaders: { "User-Agent": "Changed/1.0" },
      models: [item],
    })).rejects.toThrow("失效");
  });

  it("never regenerates a missing vault key or falls back to the environment", async () => {
    const ref = await add("https://api.example.com/a", keyA, "A");
    await select(ref);
    const dir = join(root, ".model-center-keys");
    const [name] = await readdir(dir);
    await rm(join(dir, name!));
    vi.stubEnv("AGENT_MODEL_API_KEY", keyB);
    await expect(resolveAgentModelConfig(settings(), "cue")).rejects.toThrow(unavailable);
    await expect(getLlmConfig(settings())).rejects.toThrow(unavailable);
    expect((await buildMobileLlm(repo, account)).apiKey).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("reconciles an unknown CAS outcome by reading back the exact committed index", async () => {
    const store = createSqliteWorkflowRepository({ path: join(root, "unknown.sqlite") });
    repo = store;
    const persist = store.compareAndSetAccountSettingsBatch.bind(store);
    vi.spyOn(store, "compareAndSetAccountSettingsBatch").mockImplementationOnce(async (...args) => {
      expect(await persist(...args)).toBe(true);
      throw new Error("response lost after commit");
    });
    const route = await add(base, keyA, "committed");
    expect((await load()).state.connections).toHaveLength(1);
    await select(route);
    expect((await resolveAgentModelConfig(settings())).apiKey === keyA).toBe(true);
  });

  it("keeps an existing connection when discovery returns no candidates", async () => {
    const ref = await add(base, keyA, "original");
    const before = await load();
    await expect(change({ op: "save", connectionId: ref.connectionId, expectedRevision: before.state.revision, presetId: "custom",
      displayName: "original", baseURL: base, credential: "keep", models: [] })).rejects.toThrow("保留");
    expect((await load()).raw).toBe(before.raw);
  });
});

describe("R2.05 fallback freezes at the task boundary", () => {
  it("finishes an already started task with the frozen identities and only the following task uses the changed route", async () => {
    const primary = await add(base, keyA, "primary");
    const standby = await add(other, keyB, "standby");
    const initial = await change({ op: "route", expectedRevision: 2,
      routing: { defaultRef: primary, enabled: true, overrides: {}, fallbackRef: standby } });
    const origin = await resolveAgentModelConfig(settings(), "cue");
    const requests: string[] = [];
    const transport: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const main = String(url) === base + "/chat/completions";
      expect([headers.get("authorization"), headers.get("api-key")]).toEqual(
        main ? ["Bearer " + keyA, keyA] : ["Bearer " + keyB, keyB]);
      expect(headers.get("x-api-key")).toBeNull();
      requests.push(main ? "primary" : "backup");
      if (requests.length === 1) {
        await change({ op: "route", expectedRevision: initial.revision,
          routing: { defaultRef: standby, enabled: false, overrides: {}, fallbackRef: null } });
        return Response.json({ error: { code: 429, message: "retry" } }, { status: 429 });
      }
      return okResponse();
    };
    const run = async (config: typeof origin) => generateText({ prompt: "ping", maxRetries: 0,
      model: createAgentModel({ ...config, fetchImpl: transport, ssrfPolicy: { lookupImpl: publicDns } }) });
    expect((await run(origin)).text).toBe("ok");
    const next = await resolveAgentModelConfig(settings(), "cue");
    expect(next.connectionId).toBe(standby.connectionId);
    expect(next.fallback).toBeUndefined();
    expect(origin.connectionId).toBe(primary.connectionId);
    expect((await run(next)).text).toBe("ok");
    expect(requests).toEqual(["primary", "backup", "backup"]);
  });

  it("never switches after a tool stream starts, an approval, an ambiguous network result, or an abort", async () => {
    const events = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "do", type: "function", function: { name: "read", arguments: "{" } }] } }] },
      { error: { code: 503, message: "busy" } },
    ];
    const fetch = vi.fn(async () => new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } }));
    const result = await routeModel(fetch).doStream(call);
    const types: string[] = [];
    await result.stream.pipeTo(new WritableStream({ write: event => { types.push(event.type); } }));
    expect(types).toContain("tool-input-start");
    expect(fetch).toHaveBeenCalledTimes(1);
    const rejected = vi.fn(async () => Response.json({ error: { code: 503, message: "busy" } }, { status: 503 }));
    await expect(routeModel(rejected).doGenerate({ prompt: [...call.prompt, { role: "tool", content: [
      { type: "tool-approval-response", approvalId: "decision", approved: true },
    ] }] })).rejects.toThrow();
    expect(rejected.mock.calls.length).toBeLessThanOrEqual(1);
    const ambiguous = vi.fn(async () => { throw new TypeError("connection lost"); });
    await expect(routeModel(ambiguous).doGenerate(call)).rejects.toThrow();
    expect(ambiguous).toHaveBeenCalledTimes(1);
    const cancelled = new AbortController();
    const abort = vi.fn(async () => { cancelled.abort(); return rejected(); });
    await expect(routeModel(abort).doGenerate({ ...call, abortSignal: cancelled.signal })).rejects.toThrow();
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("does not cross from a keyless free pool into a paid route", async () => {
    const transport = vi.fn(async () => Response.json({ error: { code: 429, message: "busy" } }, { status: 429 }));
    const free = createAgentModel({ ...FREE_LLM_PRESET, fetch: transport, ssrfPolicy: { lookupImpl: publicDns },
      fallback: { baseURL: other, apiKey: keyB, modelId: model, scope: "public" } }) as LanguageModelV3;
    await expect(free.doGenerate(call)).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("OCR hardening regressions", () => {
  it("activates the explicit activateModelId and rejects unenabled or unproved targets", async () => {
    const draft: LlmConnectionDraft = {
      expectedRevision: (await load()).state.revision,
      baseURL: base,
      credential: "replace",
      apiKey: keyA,
    };
    const mA = await verified(draft, "model-a");
    const mB = await verified(draft, "model-b");
    const saved = await change({
      ...draft, op: "save", presetId: "custom", displayName: "多模型网关",
      activate: true, activateModelId: "model-b",
      models: [mA, mB],
    });
    expect(saved.routing.defaultRef).toEqual({ connectionId: saved.connections[0]!.connectionId, modelId: "model-b" });

    await expect(change({
      expectedRevision: saved.revision, connectionId: saved.connections[0]!.connectionId,
      baseURL: base, credential: "keep",
      op: "save", presetId: "custom", displayName: "多模型网关",
      activate: true, activateModelId: "model-c",
      models: [{ modelId: "model-a", enabled: true, source: "manual" }, { modelId: "model-b", enabled: true, source: "manual" }],
    })).rejects.toThrow("未启用");
  });

  it("migrates legacy MiniMax URL only for stored protocol=anthropic, clears stale probes & affected fallbackRef, and handles legacy single-slot migration", async () => {
    const { randomUUID } = await import("node:crypto");
    const chatId = randomUUID();
    const antId = randomUUID();
    await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify({
      v: 1, revision: 1,
      connections: [
        {
          connectionId: chatId, presetId: "minimax", displayName: "MiniMax Chat",
          baseURL: LEGACY_MINIMAX_ANTHROPIC_BASE_URL, protocol: "openai-compatible",
          hasApiKey: false, apiKeyMask: null, credentialRev: 1, secretRef: null, updatedAt: Date.now(),
          models: [{ modelId: "MiniMax-M3.1-Flash", enabled: true, source: "preset", probe: { ok: true, latencyMs: 12, at: Date.now() } }],
        },
        {
          connectionId: antId, presetId: "minimax", displayName: "MiniMax Old",
          baseURL: LEGACY_MINIMAX_ANTHROPIC_BASE_URL, protocol: "anthropic",
          hasApiKey: false, apiKeyMask: null, credentialRev: 1, secretRef: null, updatedAt: Date.now(),
          models: [{ modelId: "MiniMax-M3", enabled: true, source: "preset", probe: { ok: true, latencyMs: 15, at: Date.now() } }],
        },
      ],
      routing: {
        defaultRef: { connectionId: chatId, modelId: "MiniMax-M3.1-Flash" },
        enabled: true, overrides: {},
        fallbackRef: { connectionId: antId, modelId: "MiniMax-M3" },
      },
    }));

    const after = (await load()).state;
    const chatConn = getConnection(after, chatId);
    expect(chatConn.baseURL).toBe(LEGACY_MINIMAX_ANTHROPIC_BASE_URL);
    expect(chatConn.models[0]!.probe?.ok).toBe(true);

    const antConn = getConnection(after, antId);
    expect(antConn.baseURL).toBe(MINIMAX_CHAT_BASE_URL);
    expect(antConn.protocol).toBe("openai-compatible");
    expect(antConn.models[0]!.probe).toBeUndefined();
    expect(after.routing.fallbackRef).toBeNull();

    // Legacy single-slot migration maps LEGACY_MINIMAX_ANTHROPIC_BASE_URL before preset detection & sealing.
    repo = new InMemoryWorkflowRepository();
    await seed(LEGACY_MINIMAX_ANTHROPIC_BASE_URL, keyA, "MiniMax-M3.1-Flash");
    const migrated = (await load()).state.connections[0]!;
    expect(migrated.presetId).toBe("minimax");
    expect(migrated.baseURL).toBe(MINIMAX_CHAT_BASE_URL);
    expect(await readCredential(repo, account, migrated)).toBe(keyA);
  });

  it("blocks secrets pasted into header names and guards header-only connections during legacy model switches", async () => {
    const draft: LlmConnectionDraft = {
      expectedRevision: (await load()).state.revision,
      baseURL: base,
      credential: "replace",
      apiKey: keyA,
      customHeadersIntent: "replace",
      customHeaders: { [`x-${keyA}`]: "val" },
    };
    await expect(change({
      ...draft, op: "save", presetId: "custom", displayName: "泄密测试",
      models: [await verified(draft)],
    })).rejects.toThrow("请求头名称");

    // Header-only connection (hasApiKey: false, customHeaderNames present)
    const headerOnly: LlmConnectionDraft = {
      expectedRevision: (await load()).state.revision,
      baseURL: base,
      credential: "clear",
      customHeadersIntent: "replace",
      customHeaders: { "x-only-auth": "hdr-token-only-1234" },
    };
    const saved = await change({
      ...headerOnly, op: "save", presetId: "custom", displayName: "仅请求头",
      activate: true, models: [await verified(headerOnly, "model-one")],
    });
    expect(saved.connections[0]!.hasApiKey).toBe(false);
    expect(saved.connections[0]!.customHeaderNames).toEqual(["x-only-auth"]);
    await expect(writeLlmConfig(repo, account, { modelId: "model-two" }, "agent")).rejects.toThrow("模型中心");
  });
});

it("withdraws the previous credential promptly when DNS stalls during replacement", async () => {
  await select(await add("https://models.example.com/v1", keyA, "未验证"));
  let begin!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  setLlmEndpointTestHooksForTests({ lookupImpl: () => { begin(); return new Promise(() => {}); } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = vi.fn();
    const pending = buildMobileLlm(repo, account).then(result);
    await started;
    await vi.advanceTimersByTimeAsync(800);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ mode: "kilo_free", fallbackReason: "dns_unverified" }));
    expect(result.mock.calls[0]![0].apiKey).toBeUndefined();
    await pending;
  } finally { vi.useRealTimers(); }
});

it("keeps an older vault's compatibility warning on a route-only edit", async () => {
  const ref = await add("https://relay.example.com/v1", "k".repeat(4097), "旧网关");
  const { state } = await load();
  delete state.connections[0]!.mobileKeyIncompatible;
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  const before = await loadModelCenterView(repo, account, state);
  expect(before.connections[0]?.mobileKeyIncompatible).toBe(true);
  const after = await change({ op: "route", expectedRevision: state.revision, routing: { ...state.routing, defaultRef: ref } });
  expect(after.connections[0]?.mobileKeyIncompatible).toBe(true);
});

it("does not accept a model id echoing its connection's short key as a token", async () => {
  await expect(add("https://api.example.com/v1", "abc123", "短密钥连接", "chat-abc123")).rejects.toThrow("密钥");
  expect((await load()).state.connections).toHaveLength(0);
});

it("rejects short custom-header credential echoes without rejecting ordinary one-character placeholders", async () => {
  const draft: LlmConnectionDraft = { baseURL: base, expectedRevision: 0, credential: "clear",
    customHeaders: { "x-tenant": "abc123" }, customHeadersIntent: "replace" };
  await expect(change({ ...draft, op: "save", displayName: "网关", presetId: "custom",
    models: [await verified(draft, "model-abc123")] })).rejects.toThrow("请求头");
  const safe: LlmConnectionDraft = { ...draft, customHeaders: { "x-tenant": "1" } };
  expect((await change({ ...safe, op: "save", displayName: "网关", presetId: "custom",
    models: [await verified(safe, "gpt-4.1")] })).revision).toBe(1);
});

it("saves a provider-prefixed model without misidentifying it as a custom header", async () => {
  const id = "@cf/meta/llama-3.1-8b-instruct";
  const ref = await add(base, keyA, "Worker", id);
  expect((await select(ref)).routing.defaultRef?.modelId).toBe(id);
});

it("matches complete short header echoes without rejecting a longer version tag", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Version": "1" } };
  const save = async (id: string) => change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway",
    models: [await verified(draft, id)] });
  await expect(save("X-Version:1")).rejects.toThrow("请求头");
  expect((await save("model-x-version:10")).connections[0]?.models[0]?.modelId).toBe("model-x-version:10");
});

it("keeps legacy key echoes out of the public index and requests confirmation", async () => {
  await seed(base, "abc123", "chat-abc123");
  const snapshot = await load();
  expect(snapshot).toMatchObject({ raw: null, state: { needsConfirmation: true, connections: [] } });
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
  expect(await repo.getAccountSetting(account, "llm_api_key")).toBe("abc123");
});

it("does not accept a short credential as a model token on legacy writes", async () => {
  await expect(writeLlmConfig(repo, account, { baseURL: base, apiKey: "abc123", modelId: "chat-abc123" }, "agent"))
    .rejects.toThrow("密钥");
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
});

it("permits ordinary multi-word headers and dotted version tags when saving", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base,
    customHeaders: { "X-Title": "Media Chat", "X-Version": "1" } };
  const models = await Promise.all(["provider/Chat", "model-x-version:1.5"].map(id => verified(draft, id)));
  expect((await change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway", models })).connections[0]?.models).toHaveLength(2);
});

it("allows a placeholder matching a namespace and a version header matching a model version", async () => {
  const draft = { expectedRevision: 0, credential: "replace" as const, baseURL: base,
    apiKey: "local", customHeaders: { "X-Version": "4.1" } };
  const ids = ["local/llama", "gpt-4.1"];
  const models = await Promise.all(ids.map(id => verified(draft, id)));
  const view = await change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway", models });
  expect(view.connections[0]?.models.map(m => m.modelId)).toEqual(ids);
});

it("rechecks old model ids and all routes for saved credential echoes on reads and unrelated writes", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Auth": "Bearer abc123" } };
  await change({ ...draft, op: "save", presetId: "custom", displayName: "test", models: [await verified(draft, "normal")] });
  const { state } = await load();
  const c = state.connections[0]!;
  const id = "chat-abc123";
  c.models.push({ modelId: id, enabled: true, source: "manual" });
  const ref = { connectionId: c.connectionId, modelId: id };
  state.routing = { defaultRef: ref, enabled: true, overrides: { cue: ref }, fallbackRef: null };
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  const before = await loadModelCenterView(repo, account, state);
  expect(JSON.stringify(before)).not.toContain("abc123");
  expect(before.connections[0]?.models.map(m => m.modelId)).toEqual(["normal"]);
  expect(before.needsConfirmation).toBe(true);
  expect(state.routing.defaultRef).toEqual(ref);
  expect(c.models).toHaveLength(2);
  await expect(change({ op: "route", expectedRevision: state.revision, routing: before.routing })).rejects.toThrow("配置");
  expect((await load()).state.revision).toBe(state.revision);
  expect((await load()).state.routing.defaultRef).toEqual(ref);
});

it("reuses the active connection validation on save but checks again at publication", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base };
  const models = [await verified(draft, "local")];
  const lookupImpl = vi.fn(async () => [{ address: "192.168.1.2", family: 4 }]);
  setLlmEndpointTestHooksForTests({ lookupImpl });
  const view = await change({ ...draft, op: "save", presetId: "custom", displayName: "test", activate: true, models });
  expect(view.cueEndpointScope).toBe("private");
  expect(lookupImpl).toHaveBeenCalledTimes(1);
  expect((await buildMobileLlm(repo, account)).fallbackReason).toBe("private_primary_endpoint");
  expect(lookupImpl).toHaveBeenCalledTimes(2);
});

it("keeps a missing Cue secret from silently selecting the public default or allowing partial edits", async () => {
  const primary = await add(base, keyA, "primary");
  const cue = await add(other, keyB, "override");
  const { state } = await load();
  state.routing = { enabled: true, defaultRef: primary, overrides: { cue }, fallbackRef: null };
  const c = getConnection(state, cue.connectionId);
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  const secret = SECRET_PREFIX + c.secretRef;
  const ciphertext = await repo.getAccountSetting(account, secret);
  await repo.setAccountSetting(account, secret, "");
  const view = await loadModelCenterView(repo, account, state);
  expect(view).toMatchObject({ incomplete: true, cueEndpointScope: "unavailable" });
  const html = renderToStaticMarkup(createElement(LlmConfigForm, { initialView: view, onBack() {} }));
  expect(html).toContain("重新读取");
  expect(html).toContain("影伴模型状态暂不可用");
  expect(html).not.toContain("全部使用当前模型");
  expect(html).toMatch(/class="model-focal" disabled/);
  expect(state.routing.overrides.cue).toEqual(cue);
  await repo.setAccountSetting(account, secret, ciphertext!);
  expect((await loadModelCenterView(repo, account, state)).routing.overrides.cue).toEqual(cue);
  await expect(change({ op: "route", expectedRevision: view.revision, routing: view.routing })).rejects.toThrow();
  expect((await load()).state.routing.overrides.cue).toEqual(cue);
});

it("separates a version header from the model tag on save and reload", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Version": "v1" } };
  const models = [await verified(draft, "provider/model-v1")];
  const saved = await change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway", models });
  const reloaded = await loadModelCenterView(repo, account, (await load()).state);
  expect(reloaded).toEqual(saved);
  expect(reloaded.connections[0]?.models[0]?.modelId).toBe("provider/model-v1");
});

it("withholds provider names echoing a short key on save and when reopening existing rows", async () => {
  await expect(add(base, "abc123", "Gateway-abc123")).rejects.toThrow("密钥");
  await add(base, "abc123", "Gateway");
  const { state } = await load();
  state.connections[0]!.displayName = "Gateway-abc123";
  expect(JSON.stringify(await loadModelCenterView(repo, account, state))).not.toContain("abc123");
});

it("masks an address echo on an old keyless route without hiding an unrelated domain", async () => {
  const endpoint = "https://ai.com/v1";
  await select(await add(endpoint, "", "Gateway", "openai.com/model@123"));
  const { state } = await load();
  const active = state.routing.defaultRef!;
  expect((await loadModelCenterView(repo, account, state)).routing.defaultRef).toEqual(active);
  const id = "ai.com/v1";
  state.connections[0]!.models[0]!.modelId = id;
  active.modelId = id;
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  const view = await loadModelCenterView(repo, account, state);
  expect(view.routing.defaultRef).toBeNull();
  expect(view.connections[0]?.models).toEqual([]);
  expect((await buildMobileLlm(repo, account)).displayLabel).not.toContain(id);
});

it("accepts ordinary descriptive headers, dated revisions and LAN namespaces on save and read", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: "http://ollama:11434/v1",
    customHeaders: { "X-Title": "Chat", "X-Version": "20240620" } };
  const models = await Promise.all(["ollama/llama3", "claude-3-5-sonnet@20240620"].map(id => verified(draft, id)));
  const saved = await change({ ...draft, op: "save", presetId: "custom", displayName: "Chat", models });
  const view = await loadModelCenterView(repo, account, (await load()).state);
  expect(view).toEqual(saved);
  expect(view.connections[0]?.models).toHaveLength(2);
  expect(view.incomplete).toBeUndefined();
});

it("requires confirmation for an address in a legacy ID and prevents it from becoming a saved connection", async () => {
  const modelId = "models.example.com/chat";
  const baseURL = "https://models.example.com/v1";
  await seed(baseURL, "", modelId);
  expect(await load()).toMatchObject({ raw: null, state: { needsConfirmation: true } });
  await expect(writeLlmConfig(repo, account, { baseURL, modelId }, "agent")).rejects.toThrow("模型 ID");
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
});

it("rejects legacy free and inherit operations against an incomplete vault without changing the revision", async () => {
  await select(await add(base, keyA, "Gateway"));
  const { state, raw } = await load();
  const ref = state.connections[0]!.secretRef!;
  await repo.setAccountSetting(account, SECRET_PREFIX + ref, "");
  for (const action of ["free", "agent"] as const) {
    await expect(writeLlmConfig(repo, account, { baseURL: "" }, action)).rejects.toThrow("配置");
    expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBe(raw);
  }
});

it("accepts nonnumeric model revisions and common version placeholders on save and reload", async () => {
  const draft = { expectedRevision: 0, credential: "replace" as const, baseURL: base, apiKey: "v1" };
  const models = await Promise.all(["publisher/model@latest", "model@v2", "publisher/model-v1"].map(id => verified(draft, id)));
  const saved = await change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway", models });
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
  expect(saved.connections[0]?.models).toHaveLength(3);
});

it("keeps the generated legacy provider name distinct from a matching placeholder key", async () => {
  await seed("https://api.moonshot.cn/v1", "Kimi", "moonshot-v1-8k");
  const { state } = await load();
  const view = await loadModelCenterView(repo, account, state);
  expect(view.incomplete).toBeUndefined();
  expect(view.connections[0]?.displayName).not.toBe("Kimi");
  expect(state.connections[0]?.displayName).toBe(view.connections[0]?.displayName);
});

it("rejects legacy rotation when the new key would expose a retained model or name", async () => {
  await seed("https://api.moonshot.cn/v1", keyA, "before-abc123");
  const { raw } = await load();
  for (const apiKey of ["abc123", "Kimi"]) {
    await expect(writeLlmConfig(repo, account, { apiKey, modelId: "moonshot-v1-8k" }, "agent")).rejects.toThrow("密钥");
    expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBe(raw);
  }
});

it("retains scoped prerelease tags and version keys without allowing exact credential echoes", async () => {
  const draft = { expectedRevision: 0, credential: "replace" as const, baseURL: base, apiKey: "v1.2.0" };
  const save = async (ids: string[]) => change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway",
    models: await Promise.all(ids.map(id => verified(draft, id))) });
  await expect(save([draft.apiKey])).rejects.toThrow("密钥");
  const saved = await save(["publisher/model@v1.2-rc1", "publisher/model-v1.2.0"]);
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
  expect(saved.connections[0]?.models).toHaveLength(2);
});

it("allows registry paths, dotted model revisions and descriptive provider headers without unlocking explicit echoes", async () => {
  const modelId = "anthropic/claude-sonnet-4";
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: "https://hf.co/v1",
    customHeaders: { "X-Provider": "anthropic", "X-Model": "claude-sonnet-4" } };
  const ids = [modelId, "publisher/model@release-1.2", "publisher/model@rc.1", "hf.co/owner/model"];
  const save = async (names: string[]) => change({ ...draft, op: "save", presetId: "custom", displayName: "Gateway",
    models: await Promise.all(names.map(id => verified(draft, id))) });
  await expect(save(["X-Provider:anthropic"])).rejects.toThrow("请求头");
  await expect(save(["claude-sonnet-4"])).rejects.toThrow("凭据");
  const view = await save(ids);
  expect((await loadModelCenterView(repo, account, (await load()).state))).toEqual(view);
  expect(view.connections[0]?.models.map(m => m.modelId)).toEqual(ids);
});

it("rejects a long key beginning with a version prefix and normalized aliases echoing a secret", async () => {
  const long = "v1234567890123456";
  await expect(add(base, long, "test", "chat-" + long)).rejects.toThrow("密钥");
  await expect(change({ op: "save", expectedRevision: 0, credential: "replace", apiKey: FREE_LLM_PRESET.modelId,
    baseURL: FREE_LLM_PRESET.baseURL, presetId: "custom", displayName: "Gateway",
    models: [{ modelId: "reflection/beam-free", enabled: false, source: "manual" }] })).rejects.toThrow("密钥");
  expect(await repo.getAccountSetting(account, CENTER_SETTING)).toBeNull();
});

it("keeps region metadata and dotted channel names separate from model credentials", async () => {
  const draft = { expectedRevision: 0, baseURL: base, credential: "clear" as const, customHeaders: { "X-Region": "us-east-1" } };
  const ids = ["us-east-1/llama", "publisher/model@release.candidate"];
  const models = await Promise.all(ids.map(id => verified(draft, id)));
  const saved = await change({ ...draft, op: "save", presetId: "custom", displayName: "test", models });
  expect((await loadModelCenterView(repo, account, (await load()).state))).toEqual(saved);
  expect(saved.connections[0]?.models).toHaveLength(2);
});

it("distinguishes locale and prerelease tags from complete headers in a scoped provider namespace", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base,
    customHeaders: { "X-Locale": "en-US", "X-Version": "1" } };
  const save = async (ids: string[]) => change({ ...draft, op: "save", presetId: "custom", displayName: "gateway",
    models: await Promise.all(ids.map(id => verified(draft, id))) });
  await expect(save(["X-Version:1"])).rejects.toThrow("请求头");
  const saved = await save(["provider/voice-en-US", "model-x-version:1-rc1", "@publisher/model@release.candidate"]);
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
  expect(saved.connections[0]?.models).toHaveLength(3);
});

it("guards the final legacy model ID against the effective credential from a different tier", async () => {
  const secret = "synthetic-cross-tier-key";
  const id = "model-" + secret;
  for (const envOwnsKey of [true, false]) {
    vi.stubEnv("AGENT_MODEL_BASE_URL", base);
    vi.stubEnv("AGENT_MODEL_ID", envOwnsKey ? "unused" : id);
    vi.stubEnv("AGENT_MODEL_API_KEY", envOwnsKey ? secret : "unrelated");
    const fields = new Map([["llm_base_url", base], [envOwnsKey ? "llm_model_id" : "llm_api_key", envOwnsKey ? id : secret]]);
    const config = await resolveAgentModelConfig({ getSetting: async k => fields.get(k) ?? null });
    expect(config.source).not.toBe("free-preset");
    expect(config.baseURL).toBe(base);
    expect(config.modelId).toBeUndefined();
    expect(config.apiKey).toBeUndefined();
  }
});

it("accepts a script-qualified locale and a registry owner with an API path prefix", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: "https://hf.co/v1",
    customHeaders: { "X-Locale": "zh-Hant-TW" } };
  const models = await Promise.all(["provider/voice-zh-Hant-TW", "hf.co/v1labs/model"].map(id => verified(draft, id)));
  const saved = await change({ ...draft, op: "save", presetId: "custom", displayName: "gateway", models });
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
  expect(saved.connections[0]?.models).toHaveLength(2);
});

it("checks header-only model IDs before dropping the headers from the legacy owner projection", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Auth": "Bearer abc123" } };
  await change({ ...draft, op: "save", presetId: "custom", displayName: "test", activate: true,
    models: [await verified(draft, "normal")] });
  const { state } = await load();
  state.connections[0]!.models[0]!.modelId = state.routing.defaultRef!.modelId = "chat-abc123";
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  expect((await getLlmConfig(settings())).modelId).toBeUndefined();
});

it("validates the full metadata tag independently of the preceding separator", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base,
    customHeaders: { "X-Region": "us-central1", "X-Version": "1" } };
  const save = async (ids: string[]) => change({ ...draft, op: "save", presetId: "custom", displayName: "gateway",
    models: await Promise.all(ids.map(id => verified(draft, id))) });
  for (const id of ["model-x-version:1", "X-Region:us-central1"]) await expect(save([id])).rejects.toThrow("请求头");
  const saved = await save(["us-central1/llama", "model-x-version:1-rc1", "model@v1.2.beta", "model@release.candidate"]);
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
});

it.each(["europe-west1", "asia-east1"])("distinguishes a region namespace from a complete %s header", async region => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Region": region } };
  const save = async (id: string) => change({ ...draft, op: "save", presetId: "custom", displayName: "gateway",
    models: [await verified(draft, id)] });
  await expect(save("X-Region:" + region)).rejects.toThrow("请求头");
  const saved = await save(region + "/llama");
  expect(await loadModelCenterView(repo, account, (await load()).state)).toEqual(saved);
});

it.each(["publisher/model@refs/pr/42", "model@stable.latest", "publisher/model-v1beta"])(
  "preserves repository revisions and short version namespaces for %s", async id => {
    const ref = await add(base, "v1beta", "versioned", id);
    expect((await loadModelCenterView(repo, account, (await load()).state)).connections[0]?.models[0]?.modelId).toBe(id);
    expect((await select(ref)).routing.defaultRef).toEqual(ref);
  },
);

it("filters detached legacy and mixed environment credentials while retaining a private environment endpoint", async () => {
  const env = "http://127.0.0.1:11434/v1";
  vi.stubEnv("AGENT_MODEL_BASE_URL", env);
  vi.stubEnv("AGENT_MODEL_API_KEY", "modern-token");
  vi.stubEnv("XIAOMI_MIMO_BASE_URL", "https://legacy.example.com/v1");
  vi.stubEnv("XIAOMI_MIMO_MODEL_ID", "legacy-token");
  vi.stubEnv("XIAOMI_MIMO_API_KEY", "legacy-token");
  const expectIncomplete = async () => {
    const effective = await resolveAgentModelConfig(settings());
    expect(effective.baseURL).toBe(env);
    expect(effective.source).not.toBe("free-preset");
    expect(effective.apiKey).toBeUndefined();
    expect(effective.modelId).toBeUndefined();
    expect((await buildMobileLlm(repo, account)).fallbackReason).toBe("unconfigured");
  };
  await expectIncomplete();
  await seed("", "detached-token", "detached-token");
  await expectIncomplete();
});

it("publishes invalid configuration separately from a valid unsupported HTTP endpoint", async () => {
  vi.stubEnv("AGENT_MODEL_ID", "model");
  vi.stubEnv("AGENT_MODEL_BASE_URL", "not-a-url");
  expect((await buildMobileLlm(repo, account)).fallbackReason).toBe("unconfigured");
  vi.stubEnv("AGENT_MODEL_BASE_URL", "http://8.8.8.8/v1");
  expect((await buildMobileLlm(repo, account)).fallbackReason).toBe("incompatible_protocol");
});

it("rejects explicit credential labels, spaced headers and exact single-label endpoint echoes", async () => {
  const draft = { baseURL: "http://llm/v1", expectedRevision: 0, credential: "replace" as const, apiKey: "local",
    customHeaders: { "X-Tenant": "local", "X-Version": "1" } };
  const save = async (modelId: string, displayName = "gateway") => change({ ...draft, op: "save",
    presetId: "custom", displayName, models: [await verified(draft, modelId)] });
  for (const id of ["model_X-Version:1", "model.X-Version:1", "api-key:local", "llm/v1"]) {
    await expect(save(id)).rejects.toThrow();
  }
  await expect(save("local/llama", "X-Tenant: local")).rejects.toThrow();
  expect((await save("local/llama")).connections).toHaveLength(1);
});

it.each([["https://models.example.com/v1", "unknown"], [base, "unsupported"]] as const)(
  "bounds the save-time DNS wait for %s without a second lookup or a public grant", async (baseURL, scope) => {
    const ref = await add(baseURL, keyA, "initial");
    const active = await select(ref);
    let begin!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const lookupImpl = vi.fn(() => { begin(); return new Promise<never>(() => {}); });
    setLlmEndpointTestHooksForTests({ lookupImpl });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const saved = vi.fn();
      const pending = change({ connectionId: ref.connectionId, expectedRevision: active.revision, baseURL,
        credential: "keep", op: "save", presetId: "custom", displayName: "renamed",
        models: [{ modelId: ref.modelId, source: "manual", enabled: true }] }).then(saved);
      await started;
      await vi.advanceTimersByTimeAsync(799);
      expect(saved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(saved).toHaveBeenCalledWith(expect.objectContaining({ cueEndpointScope: scope }));
      expect(lookupImpl).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

it("checks whole header values before redacting any owner or viewer projection", async () => {
  const draft = { expectedRevision: 0, credential: "clear" as const, baseURL: base, customHeaders: { "X-Title": "tenant-private" } };
  await change({ ...draft, op: "save", presetId: "custom", displayName: "gateway", activate: true, models: [await verified(draft)] });
  const { state } = await load();
  state.connections[0]!.models[0]!.modelId = state.routing.defaultRef!.modelId = "tenant-private";
  await repo.setAccountSetting(account, CENTER_SETTING, JSON.stringify(state));
  expect((await getLlmConfig(settings())).modelId).toBeUndefined();
  expect(JSON.stringify(await loadModelCenterView(repo, account, state))).not.toContain("tenant-private");
  expect(JSON.stringify(await buildMobileLlm(repo, account))).not.toContain("tenant-private");
});

it("redacts a whole metadata value as an ID while preserving incidental words", () => {
  expect(sensitiveModelId("tenant-private", base, undefined, { "X-Title": "tenant-private" })).toBe(true);
  expect(sensitiveModelId("provider/Chat", base, undefined, { "X-Title": "Media Chat" })).toBe(false);
});

it.each(["v1.10.0", "v123.456.789"])("does not exempt a long version-like key (%s)", async key => {
  await expect(add(base, key, "Gateway", "provider/chat-" + key)).rejects.toThrow("密钥");
});

it("rejects a standalone Bearer credential before saving the connection name", async () => {
  await expect(add(base, "secret", "Bearer secret", "provider/chat")).rejects.toThrow("密钥");
  expect((await load()).state.connections).toHaveLength(0);
});

it("trims the source environment ID before combining it with a different legacy key", async () => {
  await seed(base, keyA, "");
  vi.stubEnv("AGENT_MODEL_ID", " dummy ");
  vi.stubEnv("AGENT_MODEL_API_KEY", "dummy");
  const config = await resolveAgentModelConfig(settings());
  expect(config.modelId).toBeUndefined();
  expect(config.apiKey).toBeUndefined();
  expect(config.source).not.toBe("free-preset");
});

it("labels an incomplete LAN route as unconfigured without issuing a DNS request or sharing any secrets", async () => {
  vi.stubEnv("AGENT_MODEL_BASE_URL", "http://192.168.1.10:11434/v1");
  vi.stubEnv("AGENT_MODEL_API_KEY", keyA);
  const lookupImpl = vi.fn(publicDns);
  setLlmEndpointTestHooksForTests({ lookupImpl });
  const missing = await buildMobileLlm(repo, account);
  expect(missing).toMatchObject({ mode: "kilo_free", fallbackReason: "unconfigured" });
  expect(JSON.stringify(missing)).not.toMatch(/192\.168|apiKey|headers/);
  expect(lookupImpl).not.toHaveBeenCalled();
  vi.stubEnv("AGENT_MODEL_ID", "llama");
  expect((await buildMobileLlm(repo, account)).fallbackReason).toBe("private_primary_endpoint");
});

it("never returns a short Bearer credential in a stored display name", async () => {
  await add(base, "secret", "gateway");
  const { state } = await load();
  state.connections[0]!.displayName = "Bearer secret";
  const view = await loadModelCenterView(repo, account, state);
  expect(JSON.stringify(view)).not.toContain("Bearer secret");
  expect(view.incomplete).toBe(true);
});
