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

export const MAX_CUSTOM_HEADERS = 12;
export const MAX_CUSTOM_HEADER_NAME_LENGTH = 64;
export const MAX_CUSTOM_HEADER_VALUE_LENGTH = 1024;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_VALUE_RE = /[\x00-\x1f\x7f]|[^\x00-\xff]/;
const FORBIDDEN_CUSTOM_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "forwarded",
  "te",
  "upgrade",
  "authorization",
  "content-type",
  "accept",
  "accept-encoding",
  "content-encoding",
  "__proto__",
  "constructor",
  "prototype",
]);
const FORBIDDEN_PROTO_HEADER_NAMES = new Set(
  Object.getOwnPropertyNames(Object.prototype).map((key) => key.toLowerCase()),
);
const FORBIDDEN_CUSTOM_HEADER_PREFIXES = ["proxy-", "x-forwarded-"] as const;

export function isForbiddenCustomHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  return (
    FORBIDDEN_CUSTOM_HEADER_NAMES.has(lower) ||
    FORBIDDEN_PROTO_HEADER_NAMES.has(lower) ||
    FORBIDDEN_CUSTOM_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function setHeaderEntry(target: Record<string, string>, name: string, value: string): void {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Validate and normalize user-supplied gateway headers (shared between browser, server,
 * and portable mobile sync). Blocks routing/security headers while explicitly allowing
 * user-defined `User-Agent`, `x-*`, and other custom headers.
 */
export function normalizeCustomHeaders(
  input: unknown,
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  if (input === undefined || input === null) {
    return { ok: true, headers: {} };
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "自定义请求头格式无效" };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_HEADERS) {
    return { ok: false, error: `自定义请求头最多 ${MAX_CUSTOM_HEADERS} 项` };
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawValue] of entries) {
    const name = rawKey.trim();
    if (!name || name.length > MAX_CUSTOM_HEADER_NAME_LENGTH || !HTTP_HEADER_NAME_RE.test(name)) {
      return { ok: false, error: `请求头名称无效：${name.slice(0, 32) || "（空）"}` };
    }
    const lower = name.toLowerCase();
    if (isForbiddenCustomHeaderName(lower)) {
      return { ok: false, error: `出于安全考虑，不允许自定义请求头：${name}` };
    }
    if (seenLower.has(lower)) {
      return { ok: false, error: `存在重复的请求头名称：${name}` };
    }
    if (typeof rawValue !== "string" || INVALID_HEADER_VALUE_RE.test(rawValue)) {
      return { ok: false, error: `请求头 ${name} 的值不能包含换行、控制字符或非 Latin-1 字符` };
    }
    const value = rawValue.trim();
    if (!value || value.length > MAX_CUSTOM_HEADER_VALUE_LENGTH) {
      return { ok: false, error: `请求头 ${name} 的值长度需在 1–${MAX_CUSTOM_HEADER_VALUE_LENGTH} 字符之间` };
    }
    seenLower.add(lower);
    setHeaderEntry(out, name, value);
  }
  return { ok: true, headers: out };
}

/**
 * Return only valid, non-forbidden custom headers for outbound HTTP requests.
 */
export function sanitizeCustomHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (Object.keys(out).length >= MAX_CUSTOM_HEADERS) break;
    const name = rawKey.trim();
    const lower = name.toLowerCase();
    if (
      !name ||
      name.length > MAX_CUSTOM_HEADER_NAME_LENGTH ||
      !HTTP_HEADER_NAME_RE.test(name) ||
      isForbiddenCustomHeaderName(lower) ||
      seenLower.has(lower) ||
      typeof rawValue !== "string" ||
      INVALID_HEADER_VALUE_RE.test(rawValue)
    ) {
      continue;
    }
    const value = rawValue.trim();
    if (!value || value.length > MAX_CUSTOM_HEADER_VALUE_LENGTH) continue;
    seenLower.add(lower);
    setHeaderEntry(out, name, value);
  }
  return out;
}

/** Deterministic sorted tuples used for binding probe proofs to custom headers. */
export function canonicalCustomHeadersEntries(
  headers: Record<string, string> | undefined,
): Array<[string, string]> {
  const clean = sanitizeCustomHeaders(headers);
  return Object.entries(clean).sort(([a], [b]) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
    return 0;
  });
}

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
 * Normalize a user-entered LLM base URL (strips trailing slashes, `/chat/completions`, and `/messages`).
 */
export function normalizeLlmBaseUrl(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  s = s.replace(/\/+$/, "");
  s = s.replace(/\/chat\/completions$/i, "");
  s = s.replace(/\/messages$/i, "");
  s = s.replace(/\/+$/, "");
  return s;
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
