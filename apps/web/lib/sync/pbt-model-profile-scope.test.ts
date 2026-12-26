import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearModelCatalogCache, createPostgresWorkflowRepositorySync, DEFAULT_ACCOUNT_ID as account, type WorkflowRepository,
} from "@media-track/workflow";
import { MOBILE_SYNCED_LLM_SETTING_KEY as mobileKey, parseMobileSyncedLlm } from "@media-track/workflow/sync";
import { getAccountScopedSettings, getLlmConfig, resolveAgentModelConfig } from "../workflow-runtime";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";
import { issueProbeProof, modelCenterView, readModelCenter, resolveConnectionDraft, updateModelCenter } from "../llm-model-center";
import { CENTER_SETTING, SECRET_PREFIX, LEGACY_BACKUP, conflict } from "../llm-vault";
import type { ModelRole, ModelRouting } from "../llm-providers";
import { managedFixture } from "./test-worker";

vi.mock("server-only", () => ({}));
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
      displayName: role, shareWithMobile: role === "cue", models: [{ modelId, source: "manual", enabled: true, proof }] });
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
    for (const patch of [
      { deviceId: "not-the-host" }, { deleted: true }, { logicalKey: "other-setting" },
      ...[{ hostEpoch: 0 }, { authorized: false }, { authorized: undefined }, { baseUrl: "https://api.anthropic.com/v1" },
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
    await install(host.repo);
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
