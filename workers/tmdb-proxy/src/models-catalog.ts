/**
 * Distilled `models.dev/api.json` catalog builder for the Cloudflare Worker.
 *
 * Self-hosted instances in Mainland China fetch `GET /models` from our Worker
 * (edge + KV cached, pre-warmed daily by Cron) to evaluate LLM capabilities
 * (`releaseDate`, `toolCall`, `context`, `cost`) without needing VPN access to models.dev.
 *
 * Raw models.dev/api.json is ~7 MB (327+ providers). To stay strictly within our
 * 45–75 KB edge payload budget while preserving 100% accuracy for our capability gate
 * and Model Center picker:
 *  - Tier 0: True first-party model creators (`deepseek`, `openai`, `anthropic`, `google`,
 *            `xai`, `xiaomi`, `zhipuai`, `moonshotai-cn`, `minimax-cn`, `mistral`, etc.)
 *            always win bare-ID ownership (e.g. `kimi-k3.1-pro` -> `moonshotai-cn`, never `alibaba-cn`).
 *  - Tier 1: Mainland China & regional official multi-model clouds (`alibaba-cn`, `volcengine`,
 *            `siliconflow-cn`, `alibaba`) — own their native models (Qwen / Doubao) without
 *            hijacking Tier 0 creators.
 *  - Tier 2: Multi-vendor aggregators (`openrouter`, `siliconflow`, `kilo`) — strictly capped
 *            to recent >= 2026-06 tool-capable models so they never bloat or hijack Tier 0/1.
 *  - Deduplication: `lookupModelInCatalog` strips `provider/` prefixes automatically, so `models`
 *    stores each canonical bare ID ONCE (never duplicating full objects under `provider/id`!).
 */

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const MODELS_CATALOG_KV_KEY = "models/catalog.v2.json";
export const MODELS_CATALOG_TTL_SECONDS = 24 * 60 * 60; // 24h fresh
export const MODELS_CATALOG_MAX_BYTES = 75 * 1024; // 75 KB hard budget

export interface DistilledModelCost {
  input: number;
  output: number;
}

export interface DistilledModelEntry {
  id: string;
  name: string;
  provider: string;
  releaseDate: string | null;
  toolCall: boolean;
  structuredOutput: boolean;
  context: number;
  output: number;
  cost?: DistilledModelCost | null;
  reasoning?: boolean;
  vision?: boolean;
  status?: string | null;
}

export interface DistilledModelsCatalog {
  v: 2;
  updatedAt: string;
  count: number;
  models: Record<string, DistilledModelEntry>;
  /** Top active tool-capable text models grouped by UI provider ID, sorted newest-first. */
  providerModels: Record<string, DistilledModelEntry[]>;
}

/** Tier 0: True first-party model creators — canonical metadata ALWAYS wins bare-id slots. */
const TIER0_FIRST_PARTY = new Set([
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "xai",
  "xiaomi",
  "zhipuai",
  "moonshotai-cn",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "minimax",
]);

/** Tier 1: Official multi-model clouds (`*-cn` mainland keys prioritized ahead of global mirrors). */
const TIER1_OFFICIAL_CLOUDS = new Set([
  "alibaba-cn",
  "volcengine",
  "siliconflow-cn",
  "alibaba",
]);

/** Tier 2: Multi-vendor aggregators — strictly filtered & capped. */
const TIER2_AGGREGATORS = new Set(["openrouter", "siliconflow", "kilo"]);

/** UI provider tabs that receive a curated `providerModels` picker list (max 10 each). */
const PICKER_PROVIDERS = new Set([
  "deepseek",
  "volcengine",
  "alibaba-cn",
  "moonshotai-cn",
  "zhipuai",
  "xiaomi",
  "siliconflow-cn",
  "minimax-cn",
  "openrouter",
  "openai",
  "anthropic",
  "google",
]);

const TIER0_PER_PROVIDER_CAP = 18;
const TIER0_DEPRECATED_PER_PROVIDER_CAP = 12;
const TIER1_PER_PROVIDER_CAP = 16;
const TIER2_PER_PROVIDER_CAP = 20;
const PICKER_LIST_CAP = 10;
const MAX_LONGTAIL_ENTRIES = 16;

interface RawModelsDevModel {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  tool_call?: unknown;
  structured_output?: unknown;
  reasoning?: unknown;
  release_date?: unknown;
  last_updated?: unknown;
  modalities?: { input?: unknown; output?: unknown } | null;
  cost?: { input?: unknown; output?: unknown } | null;
  limit?: { context?: unknown; output?: unknown } | null;
}

interface RawModelsDevProvider {
  id?: unknown;
  models?: Record<string, RawModelsDevModel> | null;
}

function normalizeDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}(?:-\d{2})?$/.test(trimmed) ? trimmed : null;
}

function asPositiveInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function asNonNegativeNum(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) / 1000 : null;
}

function providerTier(providerId: string): number {
  if (TIER0_FIRST_PARTY.has(providerId)) return 0;
  if (TIER1_OFFICIAL_CLOUDS.has(providerId)) return 1;
  if (TIER2_AGGREGATORS.has(providerId)) return 2;
  return 3;
}

function isTextOutputModel(raw: RawModelsDevModel): boolean {
  const out = raw.modalities?.output;
  if (!Array.isArray(out) || out.length === 0) return true;
  return out.some((m) => m === "text");
}

function hasVisionInput(raw: RawModelsDevModel): boolean {
  const inp = raw.modalities?.input;
  return Array.isArray(inp) && inp.some((m) => m === "image");
}

function isDatedSnapshotAlias(id: string): boolean {
  return /-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/.test(id.toLowerCase());
}

function shouldKeepModel(entry: DistilledModelEntry, tier: number): boolean {
  if (!entry.id) return false;
  if (tier === 0) {
    // Always keep deprecated first-party models (even pre-2024 like gpt-3.5-turbo / claude-2.1)
    // so the capability gate can accurately emit `warn_deprecated`.
    if (entry.status === "deprecated") return true;
    // Keep active first-party models from 2024+ (so gate can still warn "outdated" on gpt-4o / deepseek-chat / claude-3-5!)
    if (entry.releaseDate && entry.releaseDate < "2024-01") return false;
    return true;
  }
  if (tier === 1) {
    // Keep modern (>= 2025-06) tool-capable cloud models (plus recent non-tool warnings >= 2026-01)
    if (!entry.releaseDate) return false;
    if (entry.releaseDate >= "2026-01") return true;
    return entry.releaseDate >= "2025-06" && entry.toolCall && entry.context >= 128_000;
  }
  // Tier 2 & 3: strictly modern (>= 2026-06) + toolCall + >= 128K context
  if (!entry.toolCall || entry.context < 128_000) return false;
  return Boolean(entry.releaseDate && entry.releaseDate >= "2026-06");
}

export function distillModelsDevPayload(
  rawJson: unknown,
  nowIso: string = new Date().toISOString(),
): DistilledModelsCatalog {
  const models: Record<string, DistilledModelEntry> = {};
  const providerModels: Record<string, DistilledModelEntry[]> = {};
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    throw new Error("models.dev upstream returned an invalid payload");
  }

  const providers = Object.entries(rawJson as Record<string, RawModelsDevProvider>);
  // Strict tier ordering: Tier 0 (first-party creators, -cn first) -> Tier 1 (official clouds, -cn first) -> Tier 2 -> Tier 3
  providers.sort(([a], [b]) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    const ta = providerTier(la);
    const tb = providerTier(lb);
    if (ta !== tb) return ta - tb;
    const aCn = la.endsWith("-cn") ? 0 : 1;
    const bCn = lb.endsWith("-cn") ? 0 : 1;
    if (ta <= 1 && aCn !== bCn) return aCn - bCn;
    return la.localeCompare(lb);
  });

  let longtailCount = 0;

  for (const [providerKey, providerObj] of providers) {
    if (!providerObj || typeof providerObj !== "object" || !providerObj.models) continue;
    const providerId = providerKey.toLowerCase();
    const tier = providerTier(providerId);

    const parsedList: DistilledModelEntry[] = [];
    for (const [modelKey, raw] of Object.entries(providerObj.models)) {
      if (!raw || typeof raw !== "object") continue;
      const isDeprecated = raw.status === "deprecated";
      // Keep deprecated first-party models in the canonical index (so the capability gate
      // can genuinely emit `warn_deprecated`), while dropping aggregator deprecated noise.
      if (isDeprecated && tier > 0) continue;
      if (!isTextOutputModel(raw)) continue;

      const id = (typeof raw.id === "string" && raw.id.trim()) || modelKey.trim();
      if (!id) continue;

      const costIn = asNonNegativeNum(raw.cost?.input);
      const costOut = asNonNegativeNum(raw.cost?.output);
      const entry: DistilledModelEntry = {
        id,
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
        provider: providerId,
        releaseDate: normalizeDate(raw.release_date) ?? normalizeDate(raw.last_updated),
        toolCall: raw.tool_call === true,
        structuredOutput: raw.structured_output === true,
        context: asPositiveInt(raw.limit?.context),
        output: asPositiveInt(raw.limit?.output),
        ...(costIn !== null && costOut !== null ? { cost: { input: costIn, output: costOut } } : {}),
        ...(raw.reasoning === true ? { reasoning: true } : {}),
        ...(hasVisionInput(raw) ? { vision: true } : {}),
        ...(isDeprecated ? { status: "deprecated" } : {}),
      };

      if (!shouldKeepModel(entry, tier)) continue;
      parsedList.push(entry);
    }

    // Prefer active models before deprecated, canonical alias IDs over dated snapshots
    // (`gpt-6.2-sol` before `gpt-6.2-sol-2026-11-17`), then newest releaseDate, then toolCall + larger context.
    parsedList.sort((a, b) => {
      const aDep = a.status === "deprecated" ? 1 : 0;
      const bDep = b.status === "deprecated" ? 1 : 0;
      if (aDep !== bDep) return aDep - bDep;
      const aDated = isDatedSnapshotAlias(a.id) ? 1 : 0;
      const bDated = isDatedSnapshotAlias(b.id) ? 1 : 0;
      if (aDated !== bDated) return aDated - bDated;
      const da = a.releaseDate ?? "";
      const db = b.releaseDate ?? "";
      if (da !== db) return db.localeCompare(da);
      if (a.toolCall !== b.toolCall) return a.toolCall ? -1 : 1;
      return b.context - a.context || a.id.localeCompare(b.id);
    });

    // Drop redundant dated snapshot variants when the un-dated sibling is already present
    const seenUndated = new Set<string>();
    const deduped: DistilledModelEntry[] = [];
    for (const entry of parsedList) {
      const lower = entry.id.toLowerCase();
      const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
      const undated = bare.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, "");
      if (isDatedSnapshotAlias(bare) && seenUndated.has(undated)) continue;
      seenUndated.add(undated);
      deduped.push(entry);
    }

    const cap =
      tier === 0
        ? TIER0_PER_PROVIDER_CAP
        : tier === 1
          ? TIER1_PER_PROVIDER_CAP
          : tier === 2
            ? TIER2_PER_PROVIDER_CAP
            : MAX_LONGTAIL_ENTRIES;
    // Give Tier 0 deprecated models their own dedicated quota so providers with >=18 active
    // models (OpenAI / Anthropic / Google) never crowd out deprecated entries from `models`.
    const capped =
      tier === 0
        ? [
            ...deduped.filter((e) => e.status !== "deprecated").slice(0, cap),
            ...deduped.filter((e) => e.status === "deprecated").slice(0, TIER0_DEPRECATED_PER_PROVIDER_CAP),
          ]
        : deduped.slice(0, cap);

    if (PICKER_PROVIDERS.has(providerId)) {
      const pickerEntries = capped
        .filter(
          (e) =>
            e.status !== "deprecated" &&
            e.toolCall &&
            e.context >= 128_000 &&
            (!e.releaseDate || e.releaseDate >= "2026-06"),
        )
        .slice(0, PICKER_LIST_CAP);
      if (pickerEntries.length > 0) {
        providerModels[providerId] = pickerEntries;
      }
    }

    for (const entry of capped) {
      if (tier === 3 && longtailCount >= MAX_LONGTAIL_ENTRIES) break;
      const lowerId = entry.id.toLowerCase();
      const bare = lowerId.includes("/") ? lowerId.slice(lowerId.lastIndexOf("/") + 1) : lowerId;

      if (!models[bare]) {
        models[bare] = entry;
        if (tier === 3) longtailCount += 1;
      }
    }
  }

  const catalog: DistilledModelsCatalog = {
    v: 2,
    updatedAt: nowIso,
    count: Object.keys(models).length,
    models,
    providerModels,
  };

  // Hard-enforce MODELS_CATALOG_MAX_BYTES without quadratic re-serialization:
  // estimate entry byte costs once, evict in O(n), sync `providerModels` to retained
  // canonical keys, and verify exact encoded size before returning.
  const encoder = new TextEncoder();
  const encodedBytes = (val: unknown) => encoder.encode(JSON.stringify(val)).byteLength;
  const bareKeyFor = (id: string) => {
    const lower = id.toLowerCase();
    return lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  };
  const syncPickerWithRetainedModels = () => {
    for (const pid of Object.keys(providerModels)) {
      const kept = (providerModels[pid] ?? []).filter((e) => {
        const bare = bareKeyFor(e.id);
        return Object.prototype.hasOwnProperty.call(models, bare) && models[bare]?.provider === pid;
      });
      if (kept.length > 0) {
        providerModels[pid] = kept;
      } else {
        delete providerModels[pid];
      }
    }
  };

  let currentBytes = encodedBytes(catalog);
  if (currentBytes > MODELS_CATALOG_MAX_BYTES) {
    // 1. Trim lowest-priority entries from `models` (Tier 3 -> Tier 2 -> Tier 1, oldest first)
    const rankedKeys = Object.entries(models)
      .map(([key, entry]) => ({
        key,
        tier: providerTier(entry.provider),
        releaseDate: entry.releaseDate ?? "",
        approxBytes: encodedBytes(key) + encodedBytes(entry) + 4,
      }))
      .sort((a, b) => b.tier - a.tier || a.releaseDate.localeCompare(b.releaseDate) || b.key.localeCompare(a.key));

    let approxRemoved = 0;
    let needed = currentBytes - MODELS_CATALOG_MAX_BYTES;
    for (const item of rankedKeys) {
      if (item.tier === 0) break;
      delete models[item.key];
      approxRemoved += item.approxBytes;
      if (approxRemoved >= needed) {
        syncPickerWithRetainedModels();
        catalog.count = Object.keys(models).length;
        currentBytes = encodedBytes(catalog);
        if (currentBytes <= MODELS_CATALOG_MAX_BYTES) break;
        approxRemoved = 0;
        needed = currentBytes - MODELS_CATALOG_MAX_BYTES;
      }
    }
    syncPickerWithRetainedModels();
    catalog.count = Object.keys(models).length;
    currentBytes = encodedBytes(catalog);
  }

  if (currentBytes > MODELS_CATALOG_MAX_BYTES) {
    // 2. Trim tail entries of provider picker lists (non-Tier-0 first, down to 0 if needed for huge names)
    const pickerIds = Object.keys(providerModels).sort((a, b) => providerTier(b) - providerTier(a));
    for (const pid of pickerIds) {
      const list = providerModels[pid];
      if (!list) continue;
      let removedBytes = 0;
      const needed = currentBytes - MODELS_CATALOG_MAX_BYTES;
      while (list.length > 0 && removedBytes < needed) {
        const dropped = list.pop();
        if (dropped) removedBytes += encodedBytes(dropped) + 2;
      }
      if (list.length === 0) delete providerModels[pid];
      currentBytes = encodedBytes(catalog);
      if (currentBytes <= MODELS_CATALOG_MAX_BYTES) break;
    }
  }

  if (currentBytes > MODELS_CATALOG_MAX_BYTES) {
    // 3. Final safety trim of oldest remaining `models` keys (with picker re-sync)
    const remainingKeys = Object.entries(models)
      .map(([key, entry]) => ({
        key,
        releaseDate: entry.releaseDate ?? "",
        approxBytes: encodedBytes(key) + encodedBytes(entry) + 4,
      }))
      .sort((a, b) => a.releaseDate.localeCompare(b.releaseDate) || b.key.localeCompare(a.key));

    let approxRemoved = 0;
    let needed = currentBytes - MODELS_CATALOG_MAX_BYTES;
    for (const item of remainingKeys) {
      delete models[item.key];
      approxRemoved += item.approxBytes;
      if (approxRemoved >= needed) {
        syncPickerWithRetainedModels();
        catalog.count = Object.keys(models).length;
        currentBytes = encodedBytes(catalog);
        if (currentBytes <= MODELS_CATALOG_MAX_BYTES) break;
        approxRemoved = 0;
        needed = currentBytes - MODELS_CATALOG_MAX_BYTES;
      }
    }
    syncPickerWithRetainedModels();
    catalog.count = Object.keys(models).length;
  }

  if (catalog.count === 0) {
    throw new Error("models.dev upstream returned 0 eligible models");
  }

  return catalog;
}
