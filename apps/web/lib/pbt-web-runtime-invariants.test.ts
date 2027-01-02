import {
  createAgentModelFromEnv,
  FREE_LLM_PRESET,
  InMemoryWorkflowRepository,
  resolveAgentModelEnvApiKey,
  type ConnectorManifest,
} from "@media-track/workflow";
import fc from "fast-check";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/auth/password/route";
import { drainQueueOnce, type DrainDeps } from "./background-worker";
import { canonicalLlmEndpoint } from "./llm-providers";
import {
  addOrUpdateConnector,
  CONNECTOR_REGISTRY_KEY,
  listConnectorsForUi,
  loadEnabledConnectorsWithSecrets,
  reprobeConnector,
  resetConnectorProbeRateLimitForTests,
} from "./connector-registry";
import { loadCueWorkspace, manageCueFile } from "./cue/cue-workspace";
import * as runtime from "./workflow-runtime";

vi.mock("next/server", async load => ({ ...await load<typeof import("next/server")>(), connection: async () => undefined }));
vi.mock("./workflow-runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("./workflow-runtime")>(),
  getWorkflowRepository: () => new InMemoryWorkflowRepository(),
  hasLoginPassword: vi.fn(),
  lanAuthRequired: async () => false,
  verifyLoginPassword: async () => ({ ok: true, hash: "verified", key: "test" }),
  setSingleUserPassword: vi.fn(),
  clearSingleUserPassword: vi.fn(),
  requireAuthenticatedAccountId: vi.fn(),
}));

const options = { numRuns: 150, seed: 0x5033 };
const account = "acct_property";
const now = "2026-10-02T00:00:00.000Z";

beforeEach(() => {
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(() => { throw new Error("Unexpected network request"); }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const drive = fc.constantFrom("drive-a", "drive-b", "drive-c", null);
const delay = fc.integer({ min: 1, max: 8 });
const queuedRun = fc.record({ drive, duration: delay });

async function drain(runs: { drive: string | null; duration: number }[], limit: number, claimDelays: number[], pollMs: number) {
  vi.useFakeTimers();
  try {
    const pending = runs.map((run, i) => ({ ...run, id: `run-${i}` }));
    const active = new Map<string, string | null>();
    const started: string[] = [];
    const overlap: [string, string][] = [];
    let peak = 0;
    let claims = 0;
    let staleMisses = 0;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const runNext: DrainDeps["runNext"] = async (claim) => {
      const eligible = (run: { drive: string | null }) => run.drive === null
        ? !claim?.excludeUnbound
        : !claim?.excludeConnectedStorageIds?.includes(run.drive);
      // The repository uses the filter captured by this claim, even if a job
      // completes while the query is in flight.
      const index = pending.findIndex(eligible);
      await sleep(claimDelays[claims++ % claimDelays.length]!);
      if (index < 0) {
        if (pending.some((job) => job.drive !== null && claim?.excludeConnectedStorageIds?.includes(job.drive)
          && ![...active.values()].includes(job.drive))) staleMisses++;
        return { status: "idle" };
      }
      const [job] = pending.splice(index, 1);
      if (!job) throw new Error("Simulated queue claim outside pending runs");
      claim?.onClaimed?.({ workflowRunId: job.id, connectedStorageId: job.drive });
      for (const [id, runningDrive] of active) {
        if (job.drive === null || runningDrive === null || job.drive === runningDrive) overlap.push([id, job.id]);
      }
      active.set(job.id, job.drive);
      peak = Math.max(peak, active.size);
      started.push(job.id);
      await sleep(job.duration);
      active.delete(job.id);
      return { status: "completed" };
    };
    const draining = drainQueueOnce({ runNext, runScheduled: async () => {}, concurrency: async () => limit, pollMs });
    await vi.runAllTimersAsync();
    const count = await draining;
    expect(overlap, "same-drive or unbound overlap").toEqual([]);
    expect(peak, "global concurrency").toBeLessThanOrEqual(limit);
    expect(new Set(started).size, "duplicate execution").toBe(started.length);
    expect([...started].sort()).toEqual(runs.map((_, i) => `run-${i}`).sort());
    expect(count).toBe(started.length);
    expect(active.size).toBe(0);
    return staleMisses;
  } finally {
    vi.useRealTimers();
  }
}

describe("queue drain properties", () => {
  it("drains mixed bound/unbound queues once, without overlapping a drive or exceeding the limit", async () => {
    await fc.assert(fc.asyncProperty(fc.array(queuedRun, { maxLength: 16 }), fc.integer({ min: 1, max: 5 }),
      fc.array(delay, { minLength: 1, maxLength: 5 }), delay, async (runs, limit, claimDelays, pollMs) => {
        await drain(runs, limit, claimDelays, pollMs);
      }), options);
  });

  it("rechecks when the last active drive frees up during a claim that excluded it", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("drive-a", "drive-b", "drive-c"), delay, delay,
      fc.integer({ min: 2, max: 5 }), async (key, duration, extra, limit) => {
        const staleMisses = await drain([{ drive: key, duration }, { drive: key, duration: extra }],
          limit, [1, duration + extra], 1);
        expect(staleMisses).toBe(1);
      }), options);
  });
});

const endpoint = fc.constantFrom("https://alpha.example/v1", "https://alpha.example/alt", "https://beta.example:8443/v1", FREE_LLM_PRESET.baseURL, "");
const originOf = (url: string | undefined) => url?.trim() ? new URL(url).origin : undefined;
const endpointOf = (url: string | undefined) => url?.trim() ? canonicalLlmEndpoint(url) ?? undefined : undefined;
const configStep = fc.record({
  tier: fc.constantFrom("account", "global", "env", "legacy-env"),
  url: endpoint,
  key: fc.constantFrom("new", "blank", "clear"),
});

describe("origin-bound configuration properties", () => {
  it("keeps LLM keys at their issuing endpoint across edits and uses the keyless free preset when unset", async () => {
    await fc.assert(fc.asyncProperty(fc.array(configStep, { minLength: 1, maxLength: 18 }), async (steps) => {
      const repo = new InMemoryWorkflowRepository();
      const settings = runtime.getAccountScopedSettings(account, repo);
      const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
      const issuedAt = new Map<string, { endpoint: string | undefined; tier: string }>();
      const previous = new Map<string, { url: string; key: string }>();
      for (const [i, { tier, url, key }] of steps.entries()) {
        const prior = previous.get(tier);
        const supplied = key === "new" ? `model-secret-${i}` : " ";
        const boundOrigin = originOf(url);
        const boundEndpoint = endpointOf(url);
        if (key === "new") issuedAt.set(supplied, { endpoint: boundEndpoint, tier });
        const db = tier === "account" || tier === "global";
        const saved = db ? runtime.resolveLlmRequestApiKey({
          baseURL: url,
          apiKey: supplied,
          clearApiKey: key === "clear",
          ...(prior ? { savedBaseURL: prior.url, savedApiKey: prior.key } : {}),
        }) : supplied;
        previous.set(tier, { url, key: saved });
        const model = url ? "vendor/model" : "";
        if (db) {
          const binding = boundOrigin === originOf(FREE_LLM_PRESET.baseURL) && saved ? runtime.kiloKeyBinding(saved) : "";
          const entries = [
            { key: runtime.LLM_BASE_URL_SETTING_KEY, value: url },
            { key: runtime.LLM_MODEL_ID_SETTING_KEY, value: model },
            { key: runtime.LLM_API_KEY_SETTING_KEY, value: saved },
            { key: runtime.LLM_KILO_KEY_BINDING_SETTING_KEY, value: binding },
          ];
          if (tier === "account") await repo.setAccountSettingsBatch(account, entries);
          else for (const entry of entries) await repo.setSetting(entry.key, entry.value);
        } else if (tier === "env") {
          Object.assign(env, { AGENT_MODEL_BASE_URL: url, AGENT_MODEL_ID: model, AGENT_MODEL_API_KEY: saved });
        } else {
          Object.assign(env, { XIAOMI_MIMO_BASE_URL: url, XIAOMI_MIMO_MODEL_ID: model, XIAOMI_MIMO_API_KEY: saved });
        }
        const expectedUrl = ["account", "global", "env", "legacy-env"].map((level) => previous.get(level)?.url).find(Boolean);
        const cfg = await runtime.resolveAgentModelConfig(settings, env);
        if (!expectedUrl) {
          expect(cfg).toEqual({ baseURL: FREE_LLM_PRESET.baseURL, modelId: "kilo-auto/free", source: "free-preset" });
        } else {
          expect(cfg.baseURL).toBe(expectedUrl);
          if (cfg.apiKey) {
            const issued = issuedAt.get(cfg.apiKey);
            expect(issued?.endpoint).toBe(endpointOf(cfg.baseURL));
            if (previous.get("account")?.url) expect(issued?.tier).toBe("account");
          }
          // Positive control: healthy DB pairs and a healthy env pair with no
          // DB override still work (including paired legacy + orphan modern at
          // the same normalized endpoint, never across tenant paths).
          const own = previous.get("account");
          const global = previous.get("global");
          const saved = own?.url ? own : global;
          if (saved?.url && saved.key) expect(cfg.apiKey).toBe(saved.key);
          if (!own?.url && !global?.url) {
            const valid = [previous.get("env"), previous.get("legacy-env")]
              .find((entry) => entry?.key.trim() && endpointOf(entry.url) === endpointOf(expectedUrl));
            expect(cfg.apiKey).toBe(valid?.key);
          }
        }
      }
    }), options);
  });

  it("binds saved credentials to a service prefix, including during concurrent reads", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), async n => {
      const repo = new InMemoryWorkflowRepository();
      const settings = runtime.getAccountScopedSettings(account, repo);
      const left = "https://services.example/index/" + n;
      const right = left + "/other";
      const { PROWLARR_BASE_URL_SETTING_KEY: url, PROWLARR_API_KEY_SETTING_KEY: key } = runtime;
      const save = (baseURL: string, apiKey?: string) => runtime.writeAccountProwlarrConfig(repo, account,
        { baseURL, ...(apiKey ? { apiKey } : {}) });
      const env = { NODE_ENV: "test", PROWLARR_BASE_URL: left + "/", PROWLARR_API_KEY: "env-key" } as const;
      await save(left, "paired");
      await save(left + "/");
      expect((await runtime.getProwlarrConfig(settings, env)).apiKey).toBe("paired");
      await save(right);
      expect((await runtime.getProwlarrConfig(settings, env)).apiKey).toBeUndefined();
      expect(await repo.getAccountSetting(account, key)).toBe("");
      await save(right, "new-key");
      const stale = { ...settings, getOwnSetting: (name: string) =>
        name === url ? Promise.resolve(left) : settings.getOwnSetting!(name) };
      expect((await runtime.getProwlarrConfig(stale, env)).apiKey).toBeUndefined();
      await repo.setSetting(url, right);
      expect((await runtime.getProwlarrConfig(repo, env)).apiKey).toBeUndefined();
      await repo.setSetting(url, left);
      expect((await runtime.getProwlarrConfig(repo, env)).apiKey).toBe("env-key");
    }), { numRuns: 15 });
  });

  it("does not move Prowlarr credentials across origins or ownership tiers", async () => {
    const edits = fc.record({
      tier: fc.constantFrom("account", "global", "env"), url: endpoint,
      key: fc.constantFrom("new", "blank", "keep"),
    });
    await fc.assert(fc.asyncProperty(fc.array(edits, { minLength: 1, maxLength: 18 }), async (steps) => {
      const repo = new InMemoryWorkflowRepository();
      const settings = runtime.getAccountScopedSettings(account, repo);
      const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
      const issuedAt = new Map<string, { origin: string | undefined; tier: string }>();
      for (const [i, { tier, url, key }] of steps.entries()) {
        const supplied = `prow-secret-${i}`;
        if (key === "new") issuedAt.set(supplied, { origin: originOf(url), tier });
        if (tier === "account") {
          await runtime.writeAccountProwlarrConfig(repo, account, {
            baseURL: url,
            ...(key === "keep" ? {} : { apiKey: key === "new" && url ? supplied : "" }),
          });
        } else if (tier === "global") {
          const previousUrl = await settings.getGlobalSetting(runtime.PROWLARR_BASE_URL_SETTING_KEY);
          await repo.setSetting(runtime.PROWLARR_BASE_URL_SETTING_KEY, url);
          if (key === "keep" && !previousUrl) {
            // A supported URL save has no prior pair to keep. The legacy
            // orphan below models a pre-upgrade database, not a current save.
            await repo.setSetting(runtime.PROWLARR_API_KEY_SETTING_KEY, "");
          } else if (key !== "keep") {
            await repo.setSetting(runtime.PROWLARR_API_KEY_SETTING_KEY, key === "blank" ? " " : url
              ? JSON.stringify({ v: 1, origin: originOf(url), apiKey: supplied })
              : supplied); // a residual legacy key without its DB URL
          }
        } else {
          env.PROWLARR_BASE_URL = url;
          if (key !== "keep") env.PROWLARR_API_KEY = key === "new" ? supplied : " ";
          // Environment is supplied as a deployment snapshot: moving a URL
          // without a key replaces its pair rather than carrying an old secret.
          else delete env.PROWLARR_API_KEY;
        }
        const cfg = await runtime.getProwlarrConfig(settings, env);
        const ownUrl = await settings.getOwnSetting(runtime.PROWLARR_BASE_URL_SETTING_KEY);
        const globalUrl = await settings.getGlobalSetting(runtime.PROWLARR_BASE_URL_SETTING_KEY);
        expect(cfg.baseURL).toBe(ownUrl || globalUrl || env.PROWLARR_BASE_URL || undefined);
        if (cfg.apiKey) {
          expect(cfg.baseURL).toBeDefined();
          const issued = issuedAt.get(cfg.apiKey);
          expect(issued?.origin).toBe(originOf(cfg.baseURL));
          if (ownUrl) expect(issued?.tier).toBe("account");
        }
        if (tier === "account" && url && key !== "keep") {
          expect(cfg.apiKey).toBe(key === "new" ? supplied : undefined);
        }
      }
    }), {
      ...options,
      examples: [
        [[{ tier: "global", url: "https://alpha.example/v1", key: "new" },
          { tier: "global", url: "https://beta.example:8443/v1", key: "keep" }]],
        [[{ tier: "env", url: "https://alpha.example/v1", key: "new" },
          { tier: "global", url: "", key: "new" }]],
      ],
    });
  });
});

const manifest: ConnectorManifest = {
  protocol: "mediary-connector", protocolVersion: 1, name: "Test connector", version: "1.0.0",
  capabilities: { media: ["115"], subtitles: "text-v1" },
};

function connectorProbe(privateNetwork: boolean, name = manifest.name) {
  return {
    lookupImpl: async () => [{ address: privateNetwork ? "192.168.1.2" : "93.184.216.34", family: 4 }],
    fetchImpl: vi.fn<typeof fetch>(async () => Response.json({ ...manifest, name })),
  };
}

it("reprobes without invalidating unchanged connector revisions and never mounts a missing or foreign token anonymously", async () => {
  const step = fc.record({
    op: fc.constantFrom("set", "clear", "keep", "reprobe", "drop-secret", "foreign-secret"),
    host: fc.constantFrom("alpha.example", "beta.example"),
    changeManifest: fc.boolean(),
    privateNetwork: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 20 }), async (steps) => {
    const repo = new InMemoryWorkflowRepository();
    const secrets = new Map<string, string>();
    const broken = new Set<string>();
    const issuedAt = new Map<string, string>();
    for (const [i, { op, host, changeManifest, privateNetwork }] of steps.entries()) {
      resetConnectorProbeRateLimitForTests(); // rate limiting is independent of the registry model
      const baseUrl = `https://${host}/v1`;
      const origin = new URL(baseUrl).origin;
      const old = (await listConnectorsForUi(repo, account)).find((item) => item.baseUrl === baseUrl);
      const probe = connectorProbe(privateNetwork, changeManifest ? "Changed connector" : manifest.name);
      const token = `bearer-test-${i}`;
      let expectedToken = secrets.get(baseUrl);
      if (op === "drop-secret" || op === "foreign-secret") {
        if (old?.hasToken) {
          await repo.setAccountSetting(account, `discovery:v1:secret:${old.id}`, op === "drop-secret" ? "" :
            JSON.stringify({ v: 1, origin: "https://foreign.example", token }));
          broken.add(baseUrl);
        }
      } else if (op === "reprobe") {
        if (old) {
          const rev = JSON.parse((await repo.getAccountSetting(account, CONNECTOR_REGISTRY_KEY))!).rev;
          const result = await reprobeConnector(repo, account, old.id, probe);
          if (broken.has(baseUrl)) {
            expect(result.ok).toBe(false);
            expect(probe.fetchImpl).not.toHaveBeenCalled();
          } else {
            const changed = old.manifest.name !== (changeManifest ? "Changed connector" : manifest.name)
              || old.networkClass !== (privateNetwork ? "private" : "public");
            expect(result).toMatchObject({ ok: true, item: { rev: old.rev + Number(changed) } });
            expect(JSON.parse((await repo.getAccountSetting(account, CONNECTOR_REGISTRY_KEY))!).rev).toBe(rev + Number(changed));
            expect(probe.fetchImpl).toHaveBeenCalledOnce();
          }
        }
      } else {
        const result = await addOrUpdateConnector(repo, account, {
          baseUrl, ...(op === "keep" ? {} : { bearerToken: op === "set" ? token : " " }),
        }, probe);
        if (op === "keep" && broken.has(baseUrl)) {
          expect(result.ok).toBe(false);
          expect(probe.fetchImpl).not.toHaveBeenCalled();
        } else {
          expect(result.ok).toBe(true);
          expect(probe.fetchImpl).toHaveBeenCalledOnce();
          if (op === "set") {
            expectedToken = token;
            secrets.set(baseUrl, token);
            issuedAt.set(token, origin);
          } else if (op === "clear") {
            secrets.delete(baseUrl);
            expectedToken = undefined;
          }
          broken.delete(baseUrl);
        }
      }
      for (const [url, init] of probe.fetchImpl.mock.calls) {
        expect(new URL(String(url)).origin).toBe(origin);
        expect(new Headers(init?.headers).get("authorization")).toBe(expectedToken ? `Bearer ${expectedToken}` : null);
      }
      const mounted = await loadEnabledConnectorsWithSecrets(repo, account);
      const items = await listConnectorsForUi(repo, account);
      expect(mounted.map(({ item }) => item.baseUrl)).toEqual(items.map((item) => item.baseUrl).filter((url) => !broken.has(url)));
      for (const entry of mounted) {
        expect(entry.bearerToken).toBe(secrets.get(entry.item.baseUrl));
        if (entry.item.hasToken) expect(issuedAt.get(entry.bearerToken!)).toBe(entry.item.origin);
      }
    }
  }), options);
});

it("retries a mount when a CAS rotates credentials between the registry and secret reads", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.nat(9_999), async (readOldSecret, clearToken, suffix) => {
    resetConnectorProbeRateLimitForTests();
    const repo = new InMemoryWorkflowRepository();
    const baseUrl = `https://source-${suffix}.example/v1`;
    const initial = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: "old-token" }, connectorProbe(false));
    if (!initial.ok) throw new Error(initial.message);
    const secret = `discovery:v1:secret:${initial.item.id}`;
    const get = repo.getAccountSetting.bind(repo);
    let rotated = false;
    const racing = {
      compareAndSetAccountSettingsBatch: repo.compareAndSetAccountSettingsBatch.bind(repo),
      async getAccountSetting(id: string, key: string) {
        if (key !== secret || rotated) return get(id, key);
        const oldValue = await get(id, key);
        rotated = true;
        const updated = await addOrUpdateConnector(repo, account, { baseUrl, bearerToken: clearToken ? "" : "new-token" }, connectorProbe(false));
        expect(updated).toMatchObject({ ok: true, item: { rev: initial.item.rev + 1 } });
        return readOldSecret ? oldValue : get(id, key);
      },
    };
    const items = await loadEnabledConnectorsWithSecrets(racing, account);
    expect(items).toHaveLength(1);
    expect(items[0]?.item).toMatchObject({ rev: initial.item.rev + 1, hasToken: !clearToken });
    expect(items[0]?.bearerToken).toBe(clearToken ? undefined : "new-token");
  }), options);
});

it("allows only same-origin, non-demo password mutations with the required local setup or authenticated account", async () => {
  const combinations = fc.record({
    hasPassword: fc.constantFrom(true, false, "unknown" as const),
    cloudflareHeader: fc.constantFrom(null, "cf-ray", "cdn-loop", "cf-connecting-ip"),
    sameOrigin: fc.boolean(), isAuthenticated: fc.boolean(), demoMode: fc.boolean(), clear: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(combinations, async (scenario) => {
    const { hasPassword, cloudflareHeader, sameOrigin, isAuthenticated, demoMode, clear } = scenario;
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", demoMode ? "1" : "0");
    const initial = hasPassword ? "original-password" : null;
    let stored = initial;
    vi.mocked(runtime.hasLoginPassword).mockResolvedValue(hasPassword);
    vi.mocked(runtime.requireAuthenticatedAccountId).mockImplementation(async () => {
      if (!isAuthenticated) throw new runtime.UnauthenticatedAccountError();
      return account;
    });
    const set = vi.mocked(runtime.setSingleUserPassword).mockReset().mockImplementation(async (value) => {
      stored = value;
      return { ok: true };
    });
    const unset = vi.mocked(runtime.clearSingleUserPassword).mockReset().mockImplementation(async () => { stored = null; return true; });
    const response = await POST(new NextRequest("http://192.168.1.2/api/auth/password", {
      method: "POST",
      headers: {
        host: "192.168.1.2", origin: sameOrigin ? "http://192.168.1.2" : "http://other.example",
        "content-type": "application/json", ...(cloudflareHeader ? { [cloudflareHeader]: "present" } : {}),
      },
      body: JSON.stringify({ currentPassword: initial ?? undefined, ...(clear ? { clear: true } : { password: "new-password" }) }),
    }));
    const forbidden = !sameOrigin || demoMode || (hasPassword === false && cloudflareHeader !== null);
    const blockedRemoteClear = !forbidden && hasPassword !== "unknown" && isAuthenticated && clear && cloudflareHeader !== null;
    const allowed = !forbidden && hasPassword !== "unknown" && isAuthenticated && !blockedRemoteClear;
    expect(set).toHaveBeenCalledTimes(Number(allowed && !clear));
    expect(unset).toHaveBeenCalledTimes(Number(allowed && clear));
    expect(stored).toBe(allowed ? (clear ? null : "new-password") : initial);
    expect(response.status).toBe(allowed ? 200 : forbidden ? 403 : hasPassword === "unknown" ? 503 : !isAuthenticated ? 401 : 409);
  }), options);
});

it("keeps Cue topic links in bijection with files, rejecting traversal and defeatist rules without writes", async () => {
  const op = fc.record({
    kind: fc.constantFrom("create", "patch", "write", "delete"),
    slug: fc.constantFrom("film", "tv", "documentary"),
    pathKind: fc.constantFrom("topic", "topic", "topic", "topic", "parent", "nested-parent", "outside"),
    rejectedRule: fc.option(fc.constantFrom("工具坏了", "never use search because it timed out", "字幕源永久失效"), { nil: null }),
    subtitleLink: fc.constantFrom(null, "same-topic", "missing-topic"),
  });
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25 }), async (steps) => {
    const repo = new InMemoryWorkflowRepository();
    const files = new Map<string, string>();
    for (const [i, { kind, slug, pathKind, rejectedRule, subtitleLink }] of steps.entries()) {
      const path = { topic: `memories/${slug}.md`, parent: `../${slug}.md`,
        "nested-parent": `memories/../${slug}.md`, outside: `other/${slug}.md` }[pathKind];
      const workspace = await loadCueWorkspace(repo, account);
      const old = workspace.find((file) => file.path === path);
      const content = rejectedRule ?? `Note ${i} about ${slug}.`;
      const cas = vi.spyOn(repo, "compareAndSetAccountSettingsBatch");
      try {
        const result = await manageCueFile(repo, account, {
          op: kind, path, content, oldString: old?.content ?? "missing text", newString: content,
          ...(subtitleLink ? { subtitle: `See [more](memories/${subtitleLink === "same-topic" ? slug : "missing"}.md)` } : {}),
          ...(old && kind !== "create" ? { readToken: old.readToken } : {}),
        }, { nowIso: now });
        const reason = pathKind !== "topic" ? "invalid_path"
          : kind === "create" && files.has(path) ? "already_exists"
          : kind !== "create" && !files.has(path) ? "not_found"
          : kind !== "delete" && rejectedRule ? "do_not_capture"
          : null;
        if (reason) {
          expect(result).toMatchObject({ ok: false, reason });
          expect(cas).not.toHaveBeenCalled();
        } else {
          expect(result.ok).toBe(true);
          if (kind === "delete") files.delete(path);
          else files.set(path, content);
        }
      } finally {
        cas.mockRestore();
      }
      const current = await loadCueWorkspace(repo, account);
      const root = current.find((file) => file.path === "MEMORY.md")!.content;
      const sections = root.split(/^## /m).filter((section) => section.startsWith("专题记忆索引\n"));
      expect(sections).toHaveLength(files.size ? 1 : 0);
      const links = sections.flatMap((section) => Array.from(section.matchAll(/\]\((memories\/[^)]+\.md)\)/g), (m) => m[1]!));
      expect(links.sort()).toEqual([...files.keys()].sort());
      expect(current.filter((file) => file.kind === "memory").map((file) => [file.path, file.content])).toEqual([...files].sort(([a], [b]) => a.localeCompare(b)));
    }
  }), options);
});

it("aligns workflow and web LLM env key origin isolation and ignores orphaned Prowlarr plaintext keys in favor of paired fallbacks", async () => {
  const repo = new InMemoryWorkflowRepository();
  const orphanModernEnv = {
    AGENT_MODEL_API_KEY: "modern-orphan-secret",
    XIAOMI_MIMO_BASE_URL: "https://legacy.example/v1",
    XIAOMI_MIMO_API_KEY: "legacy-paired-secret",
    XIAOMI_MIMO_MODEL_ID: "mimo-v2",
  } as unknown as NodeJS.ProcessEnv;
  expect(resolveAgentModelEnvApiKey(orphanModernEnv)).toBe("legacy-paired-secret");
  expect((await runtime.resolveAgentModelConfig(repo, orphanModernEnv)).apiKey).toBe("legacy-paired-secret");
  expect(() => createAgentModelFromEnv(orphanModernEnv)).not.toThrow();

  // Half-configured env (key only, both URLs blank) still surfaces to llmConfigError instead of silently falling back to Kilo free pool.
  expect(() => createAgentModelFromEnv({ AGENT_MODEL_API_KEY: "only-key" } as unknown as NodeJS.ProcessEnv)).toThrow();

  // Global orphaned plaintext key + complete env pair -> uses complete env pair.
  const prowlarrRepo = new InMemoryWorkflowRepository();
  await prowlarrRepo.setSetting(runtime.PROWLARR_API_KEY_SETTING_KEY, "leftover-global-plaintext");
  expect(
    await runtime.getProwlarrConfig(prowlarrRepo, {
      PROWLARR_BASE_URL: "https://env-prowlarr.example",
      PROWLARR_API_KEY: "env-paired-key",
    } as unknown as NodeJS.ProcessEnv),
  ).toEqual({ baseURL: "https://env-prowlarr.example", apiKey: "env-paired-key" });

  // Account orphaned plaintext key + complete global pair -> inherits complete global pair; explicit blank clears key.
  await prowlarrRepo.setSetting(runtime.PROWLARR_BASE_URL_SETTING_KEY, "http://192.168.1.10:9696");
  await prowlarrRepo.setSetting(runtime.PROWLARR_API_KEY_SETTING_KEY, "global-paired-key");
  await prowlarrRepo.setAccountSetting(account, runtime.PROWLARR_API_KEY_SETTING_KEY, "leftover-account-plaintext");
  const scoped = runtime.getAccountScopedSettings(account, prowlarrRepo);
  expect(await runtime.getProwlarrConfig(scoped, {} as unknown as NodeJS.ProcessEnv)).toEqual({
    baseURL: "http://192.168.1.10:9696",
    apiKey: "global-paired-key",
  });
  await prowlarrRepo.setAccountSetting(account, runtime.PROWLARR_API_KEY_SETTING_KEY, "");
  expect(await runtime.getProwlarrConfig(scoped, {} as unknown as NodeJS.ProcessEnv)).toEqual({
    baseURL: "http://192.168.1.10:9696",
    apiKey: undefined,
  });
});
