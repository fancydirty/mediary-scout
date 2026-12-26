/**
 * Browser-safe LLM Capability Gatekeeper & Free Preset helpers (ZERO Node / AI SDK imports).
 *
 * Shared verbatim between:
 *  - Server-side `packages/workflow/src/model-gate.ts` & `agent-model.ts`
 *  - Client-side `apps/web/components/llm-config-form.tsx` via `@media-track/workflow/model-gate`
 */

export const MODEL_GATE_MIN_RELEASE_DATE = "2026-06";
export const MODEL_GATE_MIN_CONTEXT = 128_000;
export const DEFAULT_MODELS_CATALOG_URL = "https://tmdb-proxy.mediaryscout.app/models";
export const DEEPSEEK_OFFICIAL_BASE_URL = "https://api.deepseek.com/v1";
export const DEEPSEEK_OFFICIAL_MODEL_ID = "deepseek-flash";
export const CLAUDE_CODE_WIRE_USER_AGENT = "claude-cli/2.1.358 (external, cli)";
export const CLAUDE_CODE_WIRE_X_APP = "cli";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const KIMI_CODING_BASE_URL = "https://api.kimi.com/coding/v1";

export const FREE_LLM_PRESET: { readonly baseURL: string; readonly modelId: string } = {
  baseURL: "https://api.kilo.ai/api/gateway",
  modelId: "kilo-auto/free",
};

export const LEGACY_FREE_LLM_MODEL_IDS = ["reflection/beam-free", "minimax/minimax-m2.5:free"] as const;

export function isLegacyKiloFreeModelId(modelId: string): boolean {
  return LEGACY_FREE_LLM_MODEL_IDS.some((id) => id === modelId.trim());
}

export function isKiloFreeModelId(modelId: string): boolean {
  const id = modelId.trim();
  return id === FREE_LLM_PRESET.modelId || id.endsWith(":free") || id.endsWith("/free") || isLegacyKiloFreeModelId(id);
}

export interface ModelCatalogItem {
  id: string;
  name: string;
  provider: string;
  releaseDate: string | null;
  toolCall: boolean;
  structuredOutput: boolean;
  context: number;
  output: number;
  cost?: { input: number; output: number } | null;
  reasoning?: boolean;
  vision?: boolean;
  status?: string | null;
}

export interface ModelCatalogPayload {
  v: 1 | 2;
  updatedAt: string;
  count: number;
  models: Record<string, ModelCatalogItem>;
  providerModels?: Record<string, ModelCatalogItem[]>;
}

export type ModelGateDecision = "allow" | "warn" | "block";

export type ModelGateVerdict =
  | {
      status: "pass";
      decision: "allow";
      source: "catalog";
      model: ModelCatalogItem;
      summary: string;
    }
  | {
      status: "free_fallback";
      decision: "allow";
      source: "preset";
      summary: string;
    }
  | {
      status: "warn_no_tools" | "warn_small_context";
      decision: "block";
      source: "catalog";
      model: ModelCatalogItem;
      summary: string;
    }
  | {
      status: "warn_outdated" | "warn_deprecated";
      decision: "warn";
      source: "catalog";
      model: ModelCatalogItem;
      summary: string;
    }
  | {
      status: "unknown";
      decision: "allow" | "warn";
      source: "catalog";
      model?: ModelCatalogItem;
      summary: string;
    };

export function isModelGateBlocked(verdict: ModelGateVerdict): boolean {
  return verdict.decision === "block";
}

/**
 * Normalize a user-entered LLM base URL (strips trailing slashes, `/chat/completions`, and `/messages`,
 * and normalizes bare `https://api.kimi.com/coding` to `https://api.kimi.com/coding/v1`).
 */
export function normalizeLlmBaseUrl(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  s = s.replace(/\/+$/, "");
  s = s.replace(/\/chat\/completions$/i, "");
  s = s.replace(/\/messages$/i, "");
  s = s.replace(/\/+$/, "");
  try {
    const parsed = new URL(s);
    if (
      parsed.hostname.toLowerCase() === "api.kimi.com" &&
      parsed.pathname.toLowerCase() === "/coding" &&
      !parsed.search &&
      !parsed.hash
    ) {
      return `${parsed.origin}/coding/v1`;
    }
  } catch {
    // Keep non-URL inputs as-is for downstream validation.
  }
  return s;
}

/**
 * Detect whether a base URL targets Kimi Coding Plan (`https://api.kimi.com/coding` or `/coding/v1`),
 * which natively speaks Anthropic Messages on Host and also supports Chat Completions on mobile
 * when `CLAUDE_CODE_WIRE_USER_AGENT` headers are present.
 */
export function isKimiCodingBaseUrl(raw: string): boolean {
  const norm = normalizeLlmBaseUrl(raw);
  if (!norm) return false;
  try {
    const parsed = new URL(norm);
    return parsed.href === KIMI_CODING_BASE_URL && !/[@?#\\]/.test(raw);
  } catch {
    return false;
  }
}

/**
 * Detect whether a base URL targets Anthropic's native Messages API
 * (e.g. `https://api.anthropic.com/v1`, `https://api.kimi.com/coding/v1`, or `https://api.minimax.cn/anthropic/v1`).
 */
export function isAnthropicBaseUrl(raw: string): boolean {
  const norm = normalizeLlmBaseUrl(raw);
  if (!norm) return false;
  if (isKimiCodingBaseUrl(norm)) return true;
  try {
    const parsed = new URL(norm);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    return host === "api.anthropic.com" || path === "/anthropic" || path.includes("/anthropic/");
  } catch {
    return false;
  }
}

export function isKiloPresetGateway(baseURL: string, { allowModelsPath = false } = {}): boolean {
  try {
    const url = new URL(normalizeLlmBaseUrl(baseURL));
    const preset = new URL(FREE_LLM_PRESET.baseURL);
    return url.origin === preset.origin && !url.username && !url.password && !url.search && !url.hash &&
      (url.pathname === preset.pathname || (allowModelsPath && url.pathname === `${preset.pathname}/models`));
  } catch {
    return false;
  }
}

/** Whether the effective config uses the built-in gateway anonymously. */
export function isFreeLlmPreset(cfg: { baseURL?: string; modelId?: string; apiKey?: string }): boolean {
  return !cfg.apiKey?.trim() && isKiloPresetGateway(cfg.baseURL ?? "") && isKiloFreeModelId(cfg.modelId ?? "");
}

export function normalizeKiloModelId(baseURL: string, modelId: string): string {
  const id = modelId.trim();
  return isKiloPresetGateway(baseURL) && isLegacyKiloFreeModelId(id) ? FREE_LLM_PRESET.modelId : id;
}

/**
 * Real, verified 2026-06+ offline fallback snapshot from live `models.dev/api.json` (2026-11-30).
 * ZERO fabricated dates; used when Worker `/models` is temporarily unreachable.
 */
export const BUILTIN_FALLBACK_CATALOG: Record<string, ModelCatalogItem> = {
  "deepseek-flash": {
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash",
    provider: "deepseek",
    releaseDate: "2026-10-17",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 393_216,
    cost: { input: 0.15, output: 0.6 },
  },
  "deepseek-v4-pro": {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    provider: "deepseek",
    releaseDate: "2026-08-13",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    cost: { input: 0.55, output: 2.2 },
  },
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    provider: "openai",
    releaseDate: "2026-11-17",
    toolCall: true,
    structuredOutput: true,
    context: 1_050_000,
    output: 128_000,
    vision: true,
  },
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    provider: "openai",
    releaseDate: "2026-09-29",
    toolCall: true,
    structuredOutput: true,
    context: 1_050_000,
    output: 128_000,
    vision: true,
  },
  "gpt-6.1-terra": {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    provider: "openai",
    releaseDate: "2026-10-26",
    toolCall: true,
    structuredOutput: true,
    context: 1_050_000,
    output: 128_000,
    vision: true,
  },
  "gpt-5.6": {
    id: "gpt-5.6",
    name: "GPT-5.6",
    provider: "openai",
    releaseDate: "2026-07-09",
    toolCall: true,
    structuredOutput: true,
    context: 1_050_000,
    output: 128_000,
    vision: true,
  },
  "claude-sonnet-5-5": {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    provider: "anthropic",
    releaseDate: "2026-09-28",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 64_000,
    vision: true,
  },
  "claude-haiku-5-5": {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    provider: "anthropic",
    releaseDate: "2026-10-07",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 64_000,
    vision: true,
  },
  "claude-opus-5-5": {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    provider: "anthropic",
    releaseDate: "2026-09-22",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 64_000,
    vision: true,
  },
  "gemini-4-neon": {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    provider: "google",
    releaseDate: "2026-11-18",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 65_536,
    vision: true,
  },
  "gemini-4-hydrogen": {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    provider: "google",
    releaseDate: "2026-11-18",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 65_536,
    vision: true,
  },
  "gemini-3.8-flash": {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    provider: "google",
    releaseDate: "2026-09-02",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 65_536,
    vision: true,
  },
  "kimi-k3.1-pro": {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    provider: "moonshotai-cn",
    releaseDate: "2026-10-23",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 128_000,
  },
  "kimi-k3": {
    id: "kimi-k3",
    name: "Kimi K3",
    provider: "moonshotai-cn",
    releaseDate: "2026-07-16",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 128_000,
  },
  "k3.2-flash": {
    id: "k3.2-flash",
    name: "K3.2 Flash",
    provider: "moonshotai",
    releaseDate: "2026-11-12",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "k3.1-pro": {
    id: "k3.1-pro",
    name: "K3.1 Pro",
    provider: "moonshotai",
    releaseDate: "2026-10-23",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "k3.1-pro-highspeed": {
    id: "k3.1-pro-highspeed",
    name: "K3.1 Pro Highspeed",
    provider: "moonshotai",
    releaseDate: "2026-10-23",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "k3": {
    id: "k3",
    name: "K3",
    provider: "moonshotai",
    releaseDate: "2026-07-16",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "k3-256k": {
    id: "k3-256k",
    name: "K3-256k",
    provider: "moonshotai",
    releaseDate: "2026-07-16",
    toolCall: true,
    structuredOutput: true,
    context: 262_144,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "kimi-for-coding": {
    id: "kimi-for-coding",
    name: "Kimi for Coding",
    provider: "moonshotai",
    releaseDate: "2026-07-16",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "kimi-for-coding-highspeed": {
    id: "kimi-for-coding-highspeed",
    name: "Kimi for Coding Highspeed",
    provider: "moonshotai",
    releaseDate: "2026-07-16",
    toolCall: true,
    structuredOutput: true,
    context: 262_144,
    output: 131_072,
    reasoning: true,
    vision: true,
  },
  "qwen4-max": {
    id: "qwen4-max",
    name: "Qwen4 Max",
    provider: "alibaba-cn",
    releaseDate: "2026-11-16",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "qwen3.8-flash": {
    id: "qwen3.8-flash",
    name: "Qwen3.8 Flash",
    provider: "alibaba-cn",
    releaseDate: "2026-08-26",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "qwen3.8-omni-flash": {
    id: "qwen3.8-omni-flash",
    name: "Qwen3.8 Omni Flash",
    provider: "alibaba-cn",
    releaseDate: "2026-09-12",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
    vision: true,
  },
  "doubao-seed-2-1-lite-260915": {
    id: "doubao-seed-2-1-lite-260915",
    name: "Doubao Seed 2.1 Lite",
    provider: "volcengine",
    releaseDate: "2026-09-15",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "doubao-seed-2-1-pro-260915": {
    id: "doubao-seed-2-1-pro-260915",
    name: "Doubao Seed 2.1 Pro",
    provider: "volcengine",
    releaseDate: "2026-06-23",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "deepseek-v4.1-flash": {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    provider: "siliconflow-cn",
    releaseDate: "2026-10-17",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 131_072,
  },
  "glm-5.3-flash": {
    id: "glm-5.3-flash",
    name: "GLM-5.3 Flash",
    provider: "zhipuai",
    releaseDate: "2026-08-26",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "glm-5.3": {
    id: "glm-5.3",
    name: "GLM-5.3",
    provider: "zhipuai",
    releaseDate: "2026-08-14",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "mimo-v2.6-pro": {
    id: "mimo-v2.6-pro",
    name: "MiMo V2.6 Pro",
    provider: "xiaomi",
    releaseDate: "2026-09-22",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "mimo-v2.6-flash": {
    id: "mimo-v2.6-flash",
    name: "MiMo V2.6 Flash",
    provider: "xiaomi",
    releaseDate: "2026-09-22",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "minimax-m3.1-flash": {
    id: "MiniMax-M3.1-Flash",
    name: "MiniMax M3.1 Flash",
    provider: "minimax-cn",
    releaseDate: "2026-10-19",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "minimax-m3": {
    id: "MiniMax-M3",
    name: "MiniMax M3",
    provider: "minimax-cn",
    releaseDate: "2026-09-25",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
  },
  "beam-free": {
    id: "reflection/beam-free",
    name: "Reflection Beam 1.0 (Free Pool)",
    provider: "kilo",
    releaseDate: "2026-10-16",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 65_536,
    reasoning: true,
  },
  "nemotron-3.5-super-vl": {
    id: "nvidia/nemotron-3.5-super-vl:free",
    name: "Nemotron 3.5 Super VL (Free Pool)",
    provider: "kilo",
    releaseDate: "2026-10-15",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    vision: true,
  },
  "nemotron-3-ultra-550b-a55b": {
    id: "nvidia/nemotron-3-ultra-550b-a55b:free",
    name: "Nemotron 3 Ultra 550B (Free Pool)",
    provider: "kilo",
    releaseDate: "2026-06-04",
    toolCall: true,
    structuredOutput: true,
    context: 1_048_576,
    output: 65_536,
    reasoning: true,
  },
  "qwen3.8-27b": {
    id: "Qwen/Qwen3.8-27B",
    name: "Qwen 3.8 27B",
    provider: "siliconflow-cn",
    releaseDate: "2026-08-26",
    toolCall: true,
    structuredOutput: true,
    context: 262_144,
    output: 32_768,
  },
  // Representative legacy / deprecated / under-spec models so offline capability gating
  // still detects outdated, small-context, or non-tool-calling models instead of degrading to "unknown".
  "gpt-3.5-turbo": {
    id: "gpt-3.5-turbo",
    name: "GPT-3.5 Turbo",
    provider: "openai",
    releaseDate: "2023-03-01",
    toolCall: true,
    structuredOutput: false,
    context: 16_385,
    output: 4_096,
    status: "deprecated",
  },
  "gpt-4o": {
    id: "gpt-4o",
    name: "GPT-4o",
    provider: "openai",
    releaseDate: "2024-05-13",
    toolCall: true,
    structuredOutput: true,
    context: 128_000,
    output: 16_384,
    vision: true,
  },
  "gpt-4o-mini": {
    id: "gpt-4o-mini",
    name: "GPT-4o Mini",
    provider: "openai",
    releaseDate: "2024-07-18",
    toolCall: true,
    structuredOutput: true,
    context: 128_000,
    output: 16_384,
    vision: true,
  },
  "o1-mini": {
    id: "o1-mini",
    name: "o1-mini",
    provider: "openai",
    releaseDate: "2024-09-12",
    toolCall: false,
    structuredOutput: false,
    context: 128_000,
    output: 65_536,
    reasoning: true,
    status: "deprecated",
  },
  "claude-3-5-sonnet": {
    id: "claude-3-5-sonnet-20241022",
    name: "Claude 3.5 Sonnet",
    provider: "anthropic",
    releaseDate: "2024-10-22",
    toolCall: true,
    structuredOutput: true,
    context: 200_000,
    output: 8_192,
    vision: true,
    status: "deprecated",
  },
  "deepseek-v2.5": {
    id: "deepseek-v2.5",
    name: "DeepSeek V2.5",
    provider: "deepseek",
    releaseDate: "2024-09-05",
    toolCall: true,
    structuredOutput: false,
    context: 128_000,
    output: 8_192,
    status: "deprecated",
  },
  "deepseek-r1": {
    id: "deepseek-r1",
    name: "DeepSeek R1 (Legacy)",
    provider: "deepseek",
    releaseDate: "2025-01-20",
    toolCall: false,
    structuredOutput: false,
    context: 65_536,
    output: 8_192,
    reasoning: true,
  },
  "qwen2.5-72b-instruct": {
    id: "qwen2.5-72b-instruct",
    name: "Qwen 2.5 72B Instruct",
    provider: "alibaba-cn",
    releaseDate: "2024-09-19",
    toolCall: true,
    structuredOutput: true,
    context: 131_072,
    output: 8_192,
  },
  "qwen2.5-7b-instruct": {
    id: "qwen2.5-7b-instruct",
    name: "Qwen 2.5 7B Instruct",
    provider: "alibaba-cn",
    releaseDate: "2024-09-19",
    toolCall: true,
    structuredOutput: false,
    context: 32_768,
    output: 8_192,
  },
  "gemini-1.5-flash": {
    id: "gemini-1.5-flash",
    name: "Gemini 1.5 Flash",
    provider: "google",
    releaseDate: "2024-05-14",
    toolCall: true,
    structuredOutput: true,
    context: 1_000_000,
    output: 8_192,
    vision: true,
    status: "deprecated",
  },
};

function expandLookupCandidates(rawId: string): string[] {
  const base = rawId.trim().toLowerCase();
  if (!base) return [];

  const candidates = new Set<string>();
  const addVariants = (key: string) => {
    if (!key) return;
    candidates.add(key);
    // Strip routing/tier tags (`:free`, `:exacto`, `:nitro`, `:floor`, `:online`, etc.)
    const noTag = key.replace(/:(?:free|beta|thinking|latest|exacto|nitro|floor|online)$/i, "");
    candidates.add(noTag);
    // Strip trailing date suffixes (`-20260928`, `-261017`, `-1017`, `-2026-09-28`)
    const noDate = noTag.replace(/-(?:20\d{6}|\d{6}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|20\d{2}-\d{2}-\d{2})$/, "");
    candidates.add(noDate);
    // Swap digit dot <-> hyphen (`4.1` <-> `4-1`, `5.5` <-> `5-5`)
    for (const v of [noTag, noDate]) {
      const dotToHyphen = v.replace(/(\d)\.(\d)/g, "$1-$2");
      const hyphenToDot = v.replace(/(\d)-(\d)/g, "$1.$2");
      candidates.add(dotToHyphen);
      candidates.add(hyphenToDot);
    }
  };

  addVariants(base);
  const slashIdx = base.lastIndexOf("/");
  if (slashIdx >= 0) {
    addVariants(base.slice(slashIdx + 1));
  }
  return [...candidates];
}

export function lookupModelInCatalog(
  modelId: string,
  catalog: Record<string, ModelCatalogItem>,
): ModelCatalogItem | null {
  const candidates = expandLookupCandidates(modelId);
  for (const key of candidates) {
    if (catalog[key]) return catalog[key]!;
  }
  // Case-insensitive fallback scan for keys with mixed case (e.g. `MiniMax-M3.1-Flash`)
  const candidateSet = new Set(candidates);
  for (const [k, v] of Object.entries(catalog)) {
    if (candidateSet.has(k.toLowerCase())) {
      return v;
    }
  }
  return null;
}

export function evaluateModelCapability(input: {
  baseURL?: string | null;
  modelId: string;
  catalog: Record<string, ModelCatalogItem>;
}): ModelGateVerdict {
  if (isKiloPresetGateway(input.baseURL ?? "") && input.modelId.trim() === FREE_LLM_PRESET.modelId) {
    const presetMeta = lookupModelInCatalog(input.modelId, input.catalog);
    const dateNote = presetMeta?.releaseDate ? ` · 发布于 ${presetMeta.releaseDate}` : "";
    return {
      status: "free_fallback",
      decision: "allow",
      source: "preset",
      summary: `当前为内置 Kilo 公共免费体验池（共享限流 200 次/小时${dateNote}）；如需更稳、更强推理的影伴与找片体验，建议接入自带旗舰或主流 API Key。`,
    };
  }

  const matched = lookupModelInCatalog(input.modelId, input.catalog);
  if (!matched) {
    return {
      status: "unknown",
      decision: "allow",
      source: "catalog",
      summary: "未在公开模型目录命中该别名，点下方「实测连通与工具能力」核验后再保存更稳妥。",
    };
  }

  if (!matched.toolCall) {
    return {
      status: "warn_no_tools",
      decision: "block",
      source: "catalog",
      model: matched,
      summary: `${matched.name} 不支持工具调用（tool_call），强行使用可能导致找片误判或假入库，请换用支持工具调用的现代模型。`,
    };
  }

  if (matched.context > 0 && matched.context < MODEL_GATE_MIN_CONTEXT) {
    return {
      status: "warn_small_context",
      decision: "block",
      source: "catalog",
      model: matched,
      summary: `${matched.name} 上下文仅 ${Math.round(matched.context / 1000)}K（要求 ≥ 128K），多轮找片与选源时容易截断候选并引发误判。`,
    };
  }

  if (matched.status === "deprecated") {
    return {
      status: "warn_deprecated",
      decision: "warn",
      source: "catalog",
      model: matched,
      summary: `${matched.name} 已被厂商标记为下线/弃用，建议切换至同系列新一代模型（如 deepseek-flash）。`,
    };
  }

  if (matched.releaseDate && matched.releaseDate < MODEL_GATE_MIN_RELEASE_DATE) {
    return {
      status: "warn_outdated",
      decision: "warn",
      source: "catalog",
      model: matched,
      summary: `${matched.name} 发布于 ${matched.releaseDate}（早于 ${MODEL_GATE_MIN_RELEASE_DATE}），旧代弱模型容易在复杂选片时出错，建议升级至新一代模型（如 deepseek-flash）。`,
    };
  }

  // Never silently pass catalog entries missing critical capability metadata (`context <= 0` or null `releaseDate`).
  if (!(matched.context > 0) || !matched.releaseDate) {
    const missing: string[] = [];
    if (!(matched.context > 0)) missing.push("上下文窗口长度");
    if (!matched.releaseDate) missing.push("发布日期");
    return {
      status: "unknown",
      decision: "warn",
      source: "catalog",
      model: matched,
      summary: `${matched.name} 在目录中缺少关键元数据（${missing.join("、")}），无法确认是否达标，请先点下方「实测连通与工具能力」核验后再使用。`,
    };
  }

  let ctxText: string;
  if (matched.context >= 1_000_000) {
    const precision = matched.context % 1_000_000 === 0 ? 0 : 1;
    ctxText = `${(matched.context / 1_000_000).toFixed(precision)}M 上下文`;
  } else {
    ctxText = `${Math.round(matched.context / 1000)}K 上下文`;
  }
  return {
    status: "pass",
    decision: "allow",
    source: "catalog",
    model: matched,
    summary: `${matched.name} 能力达标（支持工具调用 · ${ctxText} · ${matched.releaseDate}）。`,
  };
}
