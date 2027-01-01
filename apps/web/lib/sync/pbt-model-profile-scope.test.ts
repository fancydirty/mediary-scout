import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { NextRequest } from "next/server";
import { generateText } from "ai";
import * as runtime from "../workflow-runtime";
import { POST as chat } from "../../app/api/cue/chat/route";
import { resolveCueModelLabel } from "../cue/history-loader";
import { shellSummary } from "./shell-summary";
import { viewerModelLabel } from "./access";
import { deviceSummary } from "./device-summary";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createAgentModel, FREE_LLM_PRESET, clearModelCatalogCache, createPostgresWorkflowRepositorySync, DEFAULT_ACCOUNT_ID as account, type WorkflowRepository,
} from "@media-track/workflow";
import { MOBILE_SYNCED_LLM_SETTING_KEY as mobileKey, parseMobileSyncedLlm } from "@media-track/workflow/sync";
import { getAccountScopedSettings, getLlmConfig, resolveAgentModelConfig } from "../workflow-runtime";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";
import { issueProbeProof, modelCenterView, readModelCenter, resolveConnectionDraft, updateModelCenter } from "../llm-model-center";
import { CENTER_SETTING, SECRET_PREFIX, LEGACY_BACKUP, conflict } from "../llm-vault";
import type { LlmConnectionDraft, ModelRole, ModelRouting } from "../llm-providers";
import { managedFixture } from "./test-worker";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const adminUrl = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const roles = ["default", "cue", "acquire", "fast"] as const;
const marker = (role: ModelRole) => "scope-" + role;
const credential = (role: ModelRole) => "synthetic-" + role + "-only";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), "node_modules", ".profile-scope-"));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", root);
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  clearModelCatalogCache();
  setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setLlmEndpointTestHooksForTests(null);
  await rm(root, { recursive: true, force: true });
});

async function install(repo: WorkflowRepository) {
  const refs = [];
  for (const role of roles) {
    const modelId = marker(role);
    const draft = { baseURL: "https://models.example.com/" + role, protocol: "openai-compatible" as const,
      credential: "replace" as const, apiKey: credential(role), expectedRevision: refs.length };
    const resolved = await resolveConnectionDraft(repo, account, draft);
    const proof = await issueProbeProof(repo, account, draft, resolved, modelId, { ok: true, latencyMs: 3, at: Date.now() });
    const view = await updateModelCenter(repo, account, { ...draft, op: "save", presetId: "custom",
      displayName: role, models: [{ modelId, source: "manual", enabled: true, proof }] });
    expect(view.routing.defaultRef).toBeNull();
    refs.push({ connectionId: view.connections.at(-1)!.connectionId, modelId });
  }
  const routing: ModelRouting = { enabled: true, defaultRef: refs[0]!, overrides: {
    cue: refs[1]!, acquire: refs[2]!, fast: refs[3]!,
  }, fallbackRef: null };
  await updateModelCenter(repo, account, { op: "route", expectedRevision: refs.length, routing });
  return routing;
}

async function checkProfile(repo: WorkflowRepository, routing: ModelRouting) {
  const { state } = await readModelCenter(repo, account);
  expect(modelCenterView(state).routing).toEqual(routing);
  const settings = getAccountScopedSettings(account, repo);
  expect((await getLlmConfig(settings)).modelId).toBe(routing.defaultRef!.modelId);
  expect(await repo.getAccountSetting(account, "llm_model_id")).toBe(routing.defaultRef!.modelId);
  for (const role of roles) {
    const ref = role === "default" || !routing.enabled ? routing.defaultRef! : routing.overrides[role]!;
    const resolved = await resolveAgentModelConfig(settings, role, process.env, false);
    expect(resolved).toMatchObject({ ...ref, routingRevision: state.revision, source: "db" });
    expect(resolved.apiKey === credential(ref.modelId.slice(6) as ModelRole)).toBe(true);
  }
}

async function checkPartition(repo: WorkflowRepository, local: WorkflowRepository, epoch: number) {
  const { state } = await readModelCenter(local, account);
  for (const name of [CENTER_SETTING, LEGACY_BACKUP, "llm_vault_key_v1", "llm_api_key", "llm_base_url", "llm_kilo_key_binding",
    ...state.connections.map(c => SECRET_PREFIX + c.secretRef)]) expect(await repo.getAccountSetting(account, name), name).toBeNull();
  const row = await repo.getSyncStateRecord!({ accountId: account, coll: "setting", logicalKey: mobileKey });
  expect(row?.remoteRev).toBeGreaterThan(0);
  expect(row?.localHash).toBe(row?.pushedHash);
  const wire = JSON.parse(row!.envelopeJson).payload.value;
  const snapshot = parseMobileSyncedLlm(wire);
  expect(snapshot.mode, "the first published Cue snapshot must use the profile").toBe("synced_primary");
  expect(snapshot.model).toBe(marker("cue"));
  expect(snapshot.apiKey === credential("cue")).toBe(true);
  expect(JSON.parse(wire)).toMatchObject({ authorized: true, hostEpoch: epoch });
  for (const role of ["default", "acquire", "fast"] as const) expect(wire.includes(credential(role))).toBe(false);
}

for (const backend of ["sqlite", "postgres"] as const) {
  it.skipIf(backend === "postgres" && !adminUrl && !process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES)(
    "R2.02 " + backend + " profile survives preparing, mount, restart, handoff, exit and a new cinema", async () => {
      const admin = backend === "postgres" ? new pg.Client({ connectionString: adminUrl! }) : null;
      const db = "r2_profile_" + randomUUID().replaceAll("-", "");
      const site = await managedFixture();
      let url: string | undefined;
      let local: ReturnType<typeof createPostgresWorkflowRepositorySync> | undefined;
      try {
        if (admin) {
          if (!adminUrl) throw new Error("Expected isolated PostgreSQL admin URL");
          await admin.connect();
          await admin.query("CREATE DATABASE " + db);
          url = new URL("/" + db, adminUrl).toString();
          local = createPostgresWorkflowRepositorySync({ connectionString: url });
        }
        const host = site.device(admin ? "nas" : "desktop", account, local, url);
        const routing = await install(host.repo);
        await checkProfile(host.repo, routing);
        const phases: string[] = [];
        site.transport.mockImplementation(async (target, init) => {
          if (new URL(String(target)).pathname === "/v2/cinema/ready" && !phases.length) {
            phases.push((await host.s.summary()).phase);
            // The unrestricted app-facing facade must still be locked here.
            await expect(host.s.currentRepository()).rejects.toThrow();
            await checkProfile(host.local, routing);
          }
          return site.f.transport(target, init);
        });
        await host.start();
        expect(phases).toEqual(["preparing"]);
        expect((await host.s.summary()).phase).toBe("mounted");
        const cinema = await host.s.currentRepository();
        expect(cinema).not.toBe(host.local);
        expect(await cinema.getAccountSetting(account, "llm_model_id")).toBeNull();
        await checkPartition(cinema, host.local, 1);
        await cinema.setAccountSetting(account, "llm_model_id", "partition-decoy");
        await checkProfile(host.repo, routing);
        await expect(host.repo.setAccountSettingsBatch!(account, [
          { key: "llm_model_id", value: "mixed" }, { key: "preferred_language", value: "en" },
        ])).rejects.toMatchObject({ code: "mixed_setting_scope" });
        const before = (await readModelCenter(host.repo, account)).raw;
        await expect(host.repo.compareAndSetAccountSettingsBatch!(account, CENTER_SETTING, before,
          [{ key: "preferred_language", value: "en" }])).rejects.toMatchObject({ code: "mixed_setting_scope" });
        const off = { ...routing, enabled: false, defaultRef: routing.overrides.fast! };
        await updateModelCenter(host.repo, account, { op: "route", expectedRevision: 5, routing: off });
        await checkProfile(host.repo, off);
        await expect(updateModelCenter(host.repo, account, { op: "route", expectedRevision: 5, routing })).rejects.toThrow(conflict);
        await updateModelCenter(host.repo, account, { op: "route", expectedRevision: 6, routing });
        await host.s.action({ op: "sync" });
        await checkPartition(cinema, host.local, 1);
        expect(await cinema.getAccountSetting(account, "llm_model_id")).toBe("partition-decoy");
        await host.s.close();
        const resumed = host.open();
        await resumed.action({ op: "sync" });
        await checkProfile(resumed.repository, routing);
        await checkPartition(await resumed.currentRepository(), host.local, 1);
        const successor = site.device();
        await successor.joinCinema();
        await resumed.action({ op: "drain", target: await successor.slot() });
        await successor.promote("handoff");
        await resumed.action({ op: "check" });
        // A retired NAS loses its seat. Only a desktop remains as viewer.
        expect(resumed.role).toBe(admin ? "standalone" : "viewer");
        expect(await successor.local.getAccountSetting(account, CENTER_SETTING)).toBeNull();
        if (!admin) {
          const viewer = await resolveAgentModelConfig(getAccountScopedSettings(account, resumed.repository), "cue");
          expect(viewer.apiKey).toBeUndefined();
          expect(viewer.source).toBe("free-preset");
        }
        await resumed.action({ op: "leave" });
        await checkProfile(resumed.repository, routing);
        await resumed.close();
        // A new isolated membership has a different service, grant and partition.
        const fresh = await managedFixture();
        try {
          const again = fresh.device(admin ? "nas" : "desktop", account, host.local, url);
          await again.start();
          expect(again.s.partitionId).not.toBe(host.s.partitionId);
          await checkProfile(again.repo, routing);
          await checkPartition(await again.s.currentRepository(), host.local, 1);
        } finally { await fresh.close(); }
      } finally {
        await site.close();
        await local?.close();
        if (admin) {
          try { if (url) await admin.query("DROP DATABASE " + db); }
          finally { await admin.end(); }
        }
      }
    }, 30000);
}

it("rejects a late profile read when the host session ends", async () => {
  const site = await managedFixture();
  try {
    const host = site.device();
    await install(host.repo);
    await host.start();
    const read = host.local.getAccountSetting.bind(host.local);
    const deferred = signal();
    const started = signal();
    vi.spyOn(host.local, "getAccountSetting").mockImplementation(async (id, key) => {
      const result = await read(id, key);
      if (key === CENTER_SETTING) { started.resolve(); await deferred.promise; }
      return result;
    });
    const pending = host.repo.getAccountSetting(account, CENTER_SETTING);
    await started.promise;
    await host.s.action({ op: "leave" });
    deferred.resolve();
    await expect(pending).rejects.toMatchObject({ code: "partition_changed" });
  } finally { await site.close(); }
});

it("never mixes model and cinema writes in either batch order", async () => {
  const site = await managedFixture();
  try {
    const host = site.device();
    await host.start();
    await fc.assert(fc.asyncProperty(fc.constantFrom("llm_base_url", "llm_api_key", "llm_model_id",
      "llm_kilo_key_binding", "llm_vault_key_v1", LEGACY_BACKUP, CENTER_SETTING, SECRET_PREFIX + "sample"),
    fc.boolean(), async (key, reverse) => {
      const entries = [{ key, value: "scope-test" }, { key: "quality_preference", value: "high" }];
      await expect(host.repo.setAccountSettingsBatch!(account, reverse ? entries.reverse() : entries))
        .rejects.toMatchObject({ code: "mixed_setting_scope" });
      for (const repo of [host.local, await host.s.currentRepository()]) expect(await repo.getAccountSetting(account, key)).toBeNull();
    }), { seed: 20261226, numRuns: 25 });
  } finally { await site.close(); }
});

it("consumes only the current acknowledged host's exact authorized Cue record, never local or old slot keys", async () => {
  const site = await managedFixture();
  try {
    const host = site.device(), viewer = site.device();
    await install(host.repo);
    await install(viewer.repo);
    await host.start();
    await viewer.joinCinema();
    const settings = getAccountScopedSettings(account, viewer.repo);
    const read = () => resolveAgentModelConfig(settings, "cue");
    const active = await read();
    expect(active.source).toBe("synced");
    expect(active.apiKey === credential("cue")).toBe(true);
    expect((await getLlmConfig(settings)).apiKey).toBeUndefined();
    const partition = await viewer.s.currentRepository();
    const row = (await partition.getSyncStateRecord!({ accountId: account, coll: "setting", logicalKey: mobileKey }))!;
    const envelope = JSON.parse(row.envelopeJson);
    const data = JSON.parse(envelope.payload.value);
    const urlModel = { ...data, model: "https://example.com/path?token=synthetic" };
    await partition.upsertSyncStateRecord!({ ...row, envelopeJson: JSON.stringify({ ...envelope,
      payload: { value: JSON.stringify(urlModel) } }) });
    expect(await shellSummary(viewer.repo, account)).toMatchObject({ viewerModelLabel: "主机共享模型" });
    expect((await read()).modelId).toBe(urlModel.model);
    const headerModel = { ...data, model: "X-Tenant: private-value", headers: { "x-tenant": "private-value" } };
    await partition.upsertSyncStateRecord!({ ...row, envelopeJson: JSON.stringify({ ...envelope,
      payload: { value: JSON.stringify(headerModel) } }) });
    expect(await shellSummary(viewer.repo, account)).toMatchObject({ viewerModelLabel: "主机共享模型" });
    for (const patch of [
      { deviceId: "not-the-host" }, { deleted: true }, { logicalKey: "other-setting" },
      ...[{ hostEpoch: 0 }, { authorized: false }, { authorized: undefined },
        { headers: { Host: "evil.example" } },
        { apiKey: "x".repeat(4097) }, { apiKey: " key " }, { fallbackReason: "sharing_disabled" },
      ].map(change => ({ payload: { value: JSON.stringify({ ...data, ...change }) } })),
    ]) {
      await partition.upsertSyncStateRecord!({ ...row, envelopeJson: JSON.stringify({ ...envelope, ...patch }) });
      const denied = await read();
      expect(denied.source).toBe("free-preset");
      expect(denied.apiKey).toBeUndefined();
    }
    await partition.upsertSyncStateRecord!({ ...row, pushedHash: null });
    expect((await read()).apiKey).toBeUndefined();
  } finally { await site.close(); }
});

it("cancels a publication still in DNS when the host leaves", async () => {
  const site = await managedFixture();
  const pending = signal(), allow = signal();
  try {
    const host = site.device();
    await host.start();
    // Seed the profile without scheduling a second background sync. The DNS
    // barrier below must belong to the explicit publication being cancelled.
    await install(host.local);
    const prior = site.f.box.records.size;
    setLlmEndpointTestHooksForTests({ lookupImpl: async () => {
      pending.resolve();
      await allow.promise;
      return [{ address: "93.184.216.34", family: 4 }];
    } });
    const flushing = host.s.action({ op: "sync" });
    await pending.promise;
    const leaving = host.s.action({ op: "leave" });
    allow.resolve();
    await expect(flushing).rejects.toThrow("Local data changed");
    await leaving;
    expect(site.f.box.records.size).toBe(prior);
  } finally {
    allow.resolve();
    await site.close();
  }
});

it("replaces Kimi credentials on LAN activation, streams viewer Cue keylessly and republishes the public Cue override", async () => {
  const site = await managedFixture();
  try {
    const host = site.device(), viewer = site.device();
    await install(viewer.repo); // A viewer must not borrow its own paid route.
    const save = async (draft: LlmConnectionDraft, modelId: string) => {
      const resolved = await resolveConnectionDraft(host.repo, account, draft);
      const proof = await issueProbeProof(host.repo, account, draft, resolved, modelId, { ok: true, latencyMs: 5, at: Date.now() });
      return updateModelCenter(host.repo, account, { ...draft, op: "save", presetId: "custom", displayName: modelId,
        activate: true, models: [{ enabled: true, modelId, source: "manual", proof }] });
    };
    const baseURL = "https://models.example.com/v1";
    const apiKey = "synthetic-primary-key";
    const customHeaders = { "x-tenant": "synthetic-tenant-secret" };
    const kimi = await save({ baseURL, expectedRevision: 0, credential: "replace", apiKey, customHeaders }, "kimi-k2");
    await host.start();
    await viewer.joinCinema();
    const viewerSettings = getAccountScopedSettings(account, viewer.repo);
    const primary = { source: "synced", baseURL, modelId: "kimi-k2", apiKey, customHeaders };
    expect(await resolveAgentModelConfig(viewerSettings, "cue")).toMatchObject(primary);
    const wire = async (repo: WorkflowRepository) => {
      const row = await repo.getSyncStateRecord!({ accountId: account, coll: "setting", logicalKey: mobileKey });
      expect(row?.remoteRev).toBeGreaterThan(0);
      expect(row?.pushedHash).toBeTruthy();
      expect(row?.localHash).toBe(row!.pushedHash);
      const envelope = JSON.parse(row!.envelopeJson);
      expect(envelope.deviceId).toBe(await host.slot());
      return JSON.parse(envelope.payload.value);
    };
    const lan = "http://192.168.100.217:11434/v1";
    const local = await save({ baseURL: lan, credential: "clear", expectedRevision: kimi.revision }, "ollama-local");
    // No manual host sync. Persist must wake the serial replica queue.
    await vi.waitFor(async () => expect(await wire(host.repo)).toMatchObject({ mode: "kilo_free",
      fallbackReason: "private_primary_endpoint" }), { timeout: 4000 });
    await viewer.s.action({ op: "check" });
    const replacement = await wire(viewer.repo);
    expect(replacement).toEqual(await wire(host.repo));
    expect(replacement).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint", hostEpoch: 1 });
    expect(JSON.stringify(replacement)).not.toMatch(/synthetic|apiKey|headers|192\.168|ollama|kimi/i);
    expect(await resolveAgentModelConfig(viewerSettings, "cue")).toEqual({ ...FREE_LLM_PRESET, source: "free-preset" });
    const label = "Kilo 免费池 · 主机模型仅本机可用";
    expect(await shellSummary(viewer.repo, account)).toMatchObject({ viewerModelLabel: label });
    expect(deviceSummary(await viewer.s.accountView())).toMatchObject({ viewerModelLabel: label });
    expect(deviceSummary(await viewer.s.action({ op: "sync" }))).toMatchObject({ viewerModelLabel: label });
    expect(deviceSummary(await host.s.summary())).not.toHaveProperty("viewerModelLabel");
    const db = await viewer.s.currentRepository();
    const row = (await db.getSyncStateRecord!({ accountId: account, coll: "setting", logicalKey: mobileKey }))!;
    const envelope = JSON.parse(row.envelopeJson);
    for (const change of [{ hostEpoch: 0 }, { hostEpoch: undefined }, { apiKey }, { headers: customHeaders },
      { authorized: true }, { baseUrl: baseURL }, { model: "other" }]) {
      const payload = { value: JSON.stringify({ ...replacement, ...change }) };
      await db.upsertSyncStateRecord!({ ...row, envelopeJson: JSON.stringify({ ...envelope, payload }) });
      expect(await shellSummary(viewer.repo, account)).toMatchObject({ viewerModelLabel: "Kilo 免费池" });
      expect(await resolveAgentModelConfig(viewerSettings, "cue")).toEqual({ ...FREE_LLM_PRESET, source: "free-preset" });
    }
    await db.upsertSyncStateRecord!(row);
    const stall = signal();
    const reads = vi.spyOn(db, "getSyncStateRecord");
    reads.mockImplementationOnce(async () => { await stall.promise; return null; });
    try {
      expect((await shellSummary(viewer.repo, account))?.active).toBe(true);
    } finally { stall.resolve(); }
    reads.mockRejectedValueOnce(Error("temporary model read error"));
    expect((await shellSummary(viewer.repo, account))?.active).toBe(true);
    expect(await resolveAgentModelConfig(getAccountScopedSettings(account, host.repo), "cue"))
      .toMatchObject({ source: "db", baseURL: lan, modelId: "ollama-local" });

    const scope = runtime.getAccountScopedSettings;
    vi.spyOn(runtime, "getWorkflowRepository").mockReturnValue(viewer.repo);
    vi.spyOn(runtime, "getAccountScopedSettings").mockImplementation((id, repo) => scope(id, repo ?? viewer.repo));
    vi.spyOn(runtime, "getCurrentAccountId").mockResolvedValue(account);
    vi.spyOn(runtime, "getSessionSecret").mockResolvedValue("fixture-session");
    vi.spyOn(runtime, "getActiveWorkspaceScope").mockResolvedValue({ accountId: account, connectedStorageId: null });
    expect(await resolveCueModelLabel(account)).toBe(label);
    reads.mockRejectedValueOnce(Error("temporary model read error"));
    expect(await resolveCueModelLabel(account)).toBe("模型状态暂不可用");
    const blocked = signal();
    reads.mockImplementationOnce(async () => { await blocked.promise; return null; });
    try {
      expect(await resolveCueModelLabel(account)).toBe("模型状态暂不可用");
    } finally { blocked.resolve(); }
    const transport = vi.fn<typeof fetch>(async () => {
      const frame = { id: "chat", choices: [{ index: 0, delta: { role: "assistant", content: "film-ready" }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    });
    const resolve = runtime.resolveAgentModelConfig;
    const inject = vi.spyOn(runtime, "resolveAgentModelConfig").mockImplementation(async (...args) => ({
      ...await resolve(...args), fetchImpl: transport,
    }));
    const response = await chat(new NextRequest("http://localhost/api/cue/chat", { method: "POST",
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ message: { id: "user-viewer", role: "user", parts: [{ type: "text", text: "你好" }] } }) }));
    expect(response.status).toBe(200);
    const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    expect(frames.filter(frame => frame.type === "text-delta").map(frame => frame.delta).join("")).toBe("film-ready");
    expect(frames.at(-1)?.type).toBe("finish");
    inject.mockRestore();
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe(FREE_LLM_PRESET.baseURL + "/chat/completions");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: FREE_LLM_PRESET.modelId, stream: true });
    for (const name of ["authorization", "api-key", "x-tenant"]) expect(new Headers(init?.headers).has(name)).toBe(false);

    await updateModelCenter(host.repo, account, { op: "route", expectedRevision: local.revision,
      routing: { ...local.routing, enabled: true, overrides: { cue: kimi.routing.defaultRef! } } });
    await vi.waitFor(async () => expect(await wire(host.repo)).toMatchObject({
      mode: "synced_primary", model: "kimi-k2", authorized: true, hostEpoch: 1,
    }), { timeout: 4000 });
    // A replica commit can advance the revision without revoking the scope
    // between the model read and the final access check.
    const signalBefore = viewer.s.signal;
    const stable = await viewer.s.summary();
    expect(stable.viewerModelLabel).toBe(label);
    const previousRevision = stable.revision;
    const readAccess = viewer.s["currentAccess"].bind(viewer.s);
    const refresh = vi.spyOn(viewer.s as unknown as { currentAccess: typeof readAccess }, "currentAccess");
    refresh.mockImplementationOnce(async () => {
      const current = await readAccess();
      viewer.s["bumpRevision"]();
      return current;
    });
    const overlapping = await viewer.s.summary();
    refresh.mockRestore();
    expect(overlapping.revision).toBeGreaterThan(previousRevision);
    expect(signalBefore.aborted).toBe(false);
    expect(overlapping).not.toHaveProperty("viewerModelLabel");
    await viewer.s.action({ op: "check" });
    expect(await resolveAgentModelConfig(viewerSettings, "cue")).toMatchObject(primary);
    expect(await shellSummary(viewer.repo, account)).toMatchObject({ viewerModelLabel: "kimi-k2 · 主机共享" });
    const failed = vi.fn<typeof fetch>(async () => Response.json({ error: { message: "provider unavailable" } }, { status: 503 }));
    const route = await resolveAgentModelConfig(getAccountScopedSettings(account, host.repo), "cue");
    await expect(generateText({ model: createAgentModel({ ...route, fetchImpl: failed }), prompt: "test", maxRetries: 0 }))
      .rejects.toThrow("provider unavailable");
    expect(failed.mock.calls.map(([target]) => String(target))).toEqual([baseURL + "/chat/completions"]);
  } finally { await site.close(); }
}, 15000);

it("viewer labels distinguish short placeholders from credential echoes", () => {
  const label = (model: string, apiKey: string, header: string) => viewerModelLabel({ host: false, shared: {
    v: 1, mode: "synced_primary", baseUrl: "https://models.example.com/v1", model, displayLabel: model,
    apiKey, headers: { "x-tenant": header },
  } });
  expect(label("claude-3-5-sonnet@20240620", "a", "1")).toBe("claude-3-5-sonnet@20240620 · 主机共享");
  expect(label("token@some.example", "a", "1")).toBe("主机共享模型");
  expect(label("@cf/meta/llama", "a", "1")).toBe("@cf/meta/llama · 主机共享");
  expect(label("@org/claude-3-5-sonnet@20240620", "a", "1")).toBe("@org/claude-3-5-sonnet@20240620 · 主机共享");
  expect(label("model-x-tenant:1.5", "a", "1")).toBe("model-x-tenant:1.5 · 主机共享");
  expect(label("provider/Chat", "a", "Media Chat")).toBe("provider/Chat · 主机共享");
  expect(label("model-x-tenant:10", "a", "1")).toBe("model-x-tenant:10 · 主机共享");
  expect(label("a/llama", "a", "1")).toBe("a/llama · 主机共享");
  expect(label("X-Tenant:1", "a", "1")).toBe("主机共享模型");
  expect(label("qwen:1", "a", "1")).toBe("qwen:1 · 主机共享");
  expect(label("key=a", "a", "1")).toBe("主机共享模型");
  expect(label("llama", "a", "1")).toBe("llama · 主机共享");
  expect(label("gpt-4.1", "a", "1")).toBe("gpt-4.1 · 主机共享");
  expect(label("models.example.com/v1", "a", "1")).toBe("主机共享模型");
  expect(label("synthetic-token", "a", "Bearer synthetic-token")).toBe("主机共享模型");
  expect(label("chat/ab-12", "a", "Token ab-12")).toBe("主机共享模型");
  expect(label("chat-ab-12", "ab-12", "1")).toBe("主机共享模型");
  expect(label("chat-ab-12", "a", "ab-12")).toBe("主机共享模型");
  expect(label("chat-abc123", "abc123", "1")).toBe("主机共享模型");
  expect(label("chat-abc123", "a", "abc123")).toBe("主机共享模型");
  expect(label("chat/abc123", "abc123", "1")).toBe("主机共享模型");
  expect(label("chat/abc123", "a", "abc123")).toBe("主机共享模型");
  for (const model of ["a", "1"]) expect(label(model, "a", "1")).toBe("主机共享模型");
  for (const model of ["chat/secret-key", "custom-tenant-private", "X-Tenant: 1", "https://example.org/key"]) {
    expect(label(model, "secret-key", "tenant-private")).toBe("主机共享模型");
  }
});

it("never displays a complete header value as the viewer model label", () => {
  const label = viewerModelLabel({ host: false, shared: {
    v: 1, mode: "synced_primary", baseUrl: "https://models.example.com/v1",
    model: "tenant-private", displayLabel: "test", headers: { "X-Title": "tenant-private" },
  } });
  expect(label).toBe("主机共享模型");
});

it("closing a host while a background progress wake refresh is in flight never corrupts the reopened profile", async () => {
  const site = await managedFixture();
  try {
    const host = site.device();
    const routing = await install(host.repo);
    await host.start();
    const refreshEntered = signal();
    const releaseRefresh = signal();
    site.f.advance(3_600_000); // Make the periodic refresh due on this wake.
    let trapRefresh = true;
    site.transport.mockImplementation(async (target, init) => {
      if (trapRefresh && new URL(String(target)).pathname === "/v2/devices/refresh") {
        trapRefresh = false;
        refreshEntered.resolve();
        await releaseRefresh.promise;
      }
      return site.f.transport(target, init);
    });
    host.s.wakeProgressSync(account);
    await refreshEntered.promise;
    await host.s.close();
    const resumed = host.open();
    await resumed.start();
    releaseRefresh.resolve();
    await new Promise(resolve => setTimeout(resolve, 30));
    await resumed.action({ op: "sync" });
    await checkProfile(resumed.repository, routing);
    await resumed.close();
    const third = host.open();
    await third.action({ op: "check" });
    await checkProfile(third.repository, routing);
  } finally {
    await site.close();
  }
});
