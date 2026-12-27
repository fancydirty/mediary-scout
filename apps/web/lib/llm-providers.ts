/** Browser-safe presets, connection views and draft types. Recommendations
 * are candidates only. Activation depends on the server-side capability gate. */

import {
  FREE_LLM_PRESET,
  isKiloFreeModelId,
  isKiloPresetGateway,
  normalizeLlmBaseUrl,
} from "@media-track/workflow/model-gate-shared";

export const MINIMAX_CHAT_BASE_URL = "https://api.minimaxi.com/v1";

export interface LlmProviderPreset {
  id: string;
  label: string;
  badge?: string;
  baseURL: string;
  defaultModel: string;
  recommendedModels: string[];
  keyUrl?: string;
  keyOptional?: boolean;
  noApiKey?: boolean;
  /** Matching provider key(s) in the distilled models.dev v2 catalog (`providerModels`). */
  catalogProviders: string[];
  note: string;
}

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    badge: "推荐",
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-flash",
    recommendedModels: ["deepseek-flash", "deepseek-v4-pro"],
    keyUrl: "https://platform.deepseek.com/api_keys",
    catalogProviders: ["deepseek"],
    note: "国内直连、极高性价比；推荐 deepseek-flash。",
  },
  {
    id: "volcengine",
    label: "火山引擎方舟",
    baseURL: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seed-2-1-lite-260915",
    recommendedModels: [
      "doubao-seed-2-1-lite-260915",
      "doubao-seed-2-1-pro-260915",
      "deepseek-v4-1-flash-261017",
      "kimi-k3-1-pro-261024",
    ],
    keyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    catalogProviders: ["volcengine"],
    note: "字节火山引擎方舟国内直连，支持豆包 Seed 2.1 与托管模型。",
  },
  {
    id: "qwen",
    label: "通义千问",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen3.8-flash",
    recommendedModels: ["qwen3.8-flash", "qwen4-max", "qwen3.8-omni-flash"],
    keyUrl: "https://bailian.console.aliyun.com/",
    catalogProviders: ["alibaba-cn", "alibaba"],
    note: "阿里云百炼国内直连，推荐 Qwen3.8 Flash 或 Qwen4 Max。",
  },
  {
    id: "moonshot",
    label: "Kimi",
    baseURL: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k3.1-pro",
    recommendedModels: ["kimi-k3.1-pro", "kimi-k3"],
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
    catalogProviders: ["moonshotai-cn", "moonshotai"],
    note: "月之暗面国内直连，中文影视语义与多轮对话表现稳定。",
  },
  {
    id: "zhipuai",
    label: "智谱 GLM",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-5.3-flash",
    recommendedModels: ["glm-5.3-flash", "glm-5.3"],
    keyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    catalogProviders: ["zhipuai"],
    note: "智谱开放平台国内直连，推荐 GLM-5.3 系列。",
  },
  {
    id: "xiaomi",
    label: "小米 MiMo",
    baseURL: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2.6-pro",
    recommendedModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
    keyUrl: "https://platform.xiaomimimo.com/",
    catalogProviders: ["xiaomi"],
    note: "小米 MiMo 官方接口。",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    baseURL: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V4.1-Flash",
    recommendedModels: [
      "deepseek-ai/DeepSeek-V4.1-Flash",
      "zai-org/GLM-5.3-Flash",
      "Qwen/Qwen3.8-27B",
    ],
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    catalogProviders: ["siliconflow-cn", "siliconflow"],
    note: "国内托管开源模型聚合接口，支持拉取实时模型列表。",
  },
  {
    id: "minimax",
    label: "MiniMax",
    baseURL: MINIMAX_CHAT_BASE_URL,
    defaultModel: "MiniMax-M3.1-Flash",
    recommendedModels: ["MiniMax-M3.1-Flash", "MiniMax-M3"],
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    catalogProviders: ["minimax-cn", "minimax"],
    note: "MiniMax 官方接口。",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-5-5",
    recommendedModels: [
      "anthropic/claude-sonnet-5-5",
      "openai/gpt-6.2-sol",
      "google/gemini-4-neon",
      "deepseek/deepseek-flash",
    ],
    keyUrl: "https://openrouter.ai/keys",
    catalogProviders: ["openrouter"],
    note: "一个密钥即可切换多家模型。",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-6.2-sol",
    recommendedModels: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.6"],
    keyUrl: "https://platform.openai.com/api-keys",
    catalogProviders: ["openai"],
    note: "OpenAI 官方接口。",
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    baseURL: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-5-5",
    recommendedModels: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
    keyUrl: "https://console.anthropic.com/settings/keys",
    catalogProviders: ["anthropic"],
    note: "Anthropic 官方兼容接口。",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-3.8-flash",
    recommendedModels: ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-hydrogen"],
    keyUrl: "https://aistudio.google.com/apikey",
    catalogProviders: ["google"],
    note: "Google AI Studio 官方接口。",
  },
  {
    id: "ollama",
    label: "本地 Ollama",
    baseURL: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen3.8:27b",
    recommendedModels: ["qwen3.8:27b", "deepseek-v4:32b"],
    keyOptional: true,
    catalogProviders: [],
    note: "本机或局域网自托管模型，密钥可留空。",
  },
  {
    id: "kilo-free",
    label: "Kilo 免费池",
    badge: "免密钥",
    baseURL: FREE_LLM_PRESET.baseURL,
    defaultModel: FREE_LLM_PRESET.modelId,
    recommendedModels: [
      FREE_LLM_PRESET.modelId,
      "nvidia/nemotron-3-ultra-550b-a55b:free",
      "nvidia/nemotron-3.5-lightning:free",
    ],
    keyOptional: true,
    noApiKey: true,
    catalogProviders: [],
    note: "内置免费体验池，免密钥即可使用。",
  },
  {
    id: "custom",
    label: "自定义",
    baseURL: "",
    defaultModel: "",
    recommendedModels: [],
    catalogProviders: [],
    note: "填写任意兼容服务地址与密钥，可按需配置自定义请求头。",
  },
] as const;

export function getKeylessKiloModelError(baseURL: string, modelId: string, apiKey: string): string | null {
  return isKiloPresetGateway(baseURL) && !apiKey && !isKiloFreeModelId(modelId)
    ? "Kilo 免费池免 Key 仅支持免费模型（如 kilo-auto/free 或带 :free 的模型），请切换免费模型或改用自定义填入 Kilo API Key。"
    : null;
}

export function detectLlmProviderPreset(baseURL: string): LlmProviderPreset {
  const normalized = normalizeLlmBaseUrl(baseURL);
  if (!normalized) {
    return LLM_PROVIDER_PRESETS[LLM_PROVIDER_PRESETS.length - 1]!;
  }
  const ollamaPreset = LLM_PROVIDER_PRESETS.find((p) => p.id === "ollama");
  try {
    const a = new URL(normalized);
    const host = a.hostname.toLowerCase();
    if (
      ollamaPreset &&
      (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") &&
      (a.port === "11434" || a.port === "1234")
    ) {
      return ollamaPreset;
    }
    for (const preset of LLM_PROVIDER_PRESETS) {
      if (!preset.baseURL || preset.id === "ollama") continue;
      // The keyless preset fixes the gateway path; other Kilo URLs stay editable.
      if (preset.noApiKey) {
        if (isKiloPresetGateway(normalized)) return preset;
        continue;
      }
      const b = new URL(preset.baseURL.toLowerCase().replace(/\/+$/, ""));
      if (host === b.hostname.toLowerCase()) return preset;
    }
  } catch {
    for (const preset of LLM_PROVIDER_PRESETS) {
      if (!preset.baseURL || preset.noApiKey) continue;
      if (normalized.toLowerCase() === preset.baseURL.toLowerCase().replace(/\/+$/, "")) return preset;
    }
  }
  return LLM_PROVIDER_PRESETS[LLM_PROVIDER_PRESETS.length - 1]!;
}

export type LlmProtocol = "openai-compatible";
export type ModelRole = "default" | "cue" | "acquire" | "fast";
export type CredentialIntent = "keep" | "replace" | "clear";
export type CustomHeadersIntent = "keep" | "replace" | "clear";
export type ModelRef = { connectionId: string; modelId: string };
export type ModelRouting = {
  defaultRef: ModelRef | null;
  enabled: boolean;
  overrides: Partial<Record<Exclude<ModelRole, "default">, ModelRef>>;
  fallbackRef: ModelRef | null;
};
export interface ModelProbe {
  at: number;
  ok: boolean;
  latencyMs: number;
  error?: string;
  context?: number;
  vision?: boolean;
}
export interface ModelChoice {
  modelId: string;
  enabled: boolean;
  source: "manual" | "discovered" | "preset" | "legacy";
  probe?: ModelProbe;
}
export interface ProviderConnection {
  connectionId: string;
  presetId: string;
  displayName: string;
  protocol: LlmProtocol;
  baseURL: string;
  hasApiKey: boolean;
  apiKeyMask: string | null;
  customHeaderNames?: string[];
  credentialRev: number;
  mobileKeyIncompatible?: true;
  modelsUnavailable?: true;
  models: ModelChoice[];
  updatedAt: number;
}
export interface ModelCenterView {
  revision: number;
  incomplete?: true;
  cueEndpointScope?: "private" | "unknown" | "unsupported" | "unavailable";
  connections: ProviderConnection[];
  routing: ModelRouting;
  inheritedUnavailable?: true;
  inherited?: { modelId: string; presetId?: string; source: "env" | "synced" | "db" | "free-preset" };
  needsConfirmation?: boolean;
}
export interface LlmConnectionDraft {
  connectionId?: string;
  presetId?: string;
  expectedRevision: number;
  baseURL: string;
  protocol?: LlmProtocol;
  credential: CredentialIntent;
  apiKey?: string;
  customHeadersIntent?: CustomHeadersIntent;
  customHeaders?: Record<string, string>;
  keylessKilo?: boolean;
}
export type ModelChoiceDraft = Omit<ModelChoice, "probe"> & { proof?: string };
export type ModelCenterChange =
  | (LlmConnectionDraft & { op: "save"; presetId: string; displayName: string; models: ModelChoiceDraft[]; activate?: boolean; activateModelId?: string })
  | { op: "route"; expectedRevision: number; routing: ModelRouting }
  | { op: "delete"; expectedRevision: number; connectionId: string }
  | { op: "free"; expectedRevision: number };

/** The origin alone is insufficient for multi-tenant gateways. Keep path case. */
export function canonicalLlmEndpoint(raw: string | undefined): string | null {
  if (!raw || !/^https?:\/\/[^/@?#\\]+(?:\/|$)/i.test(raw.trim()) || /[\s\x00-\x1f\x7f?#\\]/.test(raw.trim())) return null;
  try {
    const url = new URL(normalizeLlmBaseUrl(raw));
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch { return null; }
}

export function sameLlmEndpoint(left?: string, right?: string) {
  const base = canonicalLlmEndpoint(left);
  return !!base && base === canonicalLlmEndpoint(right);
}

export function activeModelRef(routing: ModelRouting, role: ModelRole) {
  return (routing.enabled && role !== "default" && routing.overrides[role]) || routing.defaultRef;
}

export function routedModels(routing: ModelRouting): ModelRef[] {
  return [routing.defaultRef, ...Object.values(routing.overrides), routing.fallbackRef].filter((r): r is ModelRef => !!r);
}

export function mergeModelChoices<T extends ModelChoiceDraft>(previous: T[], ids: string[]): (T | ModelChoiceDraft)[] {
  const seen = new Set(previous.map(model => model.modelId));
  const choices: (T | ModelChoiceDraft)[] = [...previous];
  for (const modelId of ids) if (modelId && !seen.has(modelId)) {
    choices.push({ modelId, enabled: false, source: "discovered" });
    seen.add(modelId);
  }
  return choices;
}

export const MAX_MODELS = 200;
export const MAX_MOBILE_LLM_API_KEY_LENGTH = 4096;
const MODEL_STATUS_TIMEOUT_MS = 800;

export function isMobileLlmCredential(apiKey: string): boolean {
  return apiKey.length >= 1 && apiKey.length <= MAX_MOBILE_LLM_API_KEY_LENGTH && /^[\x21-\x7e]+$/.test(apiKey);
}

/** A timeout omits optional status and never grants sharing permission. */
export async function readModelStatus<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read.catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), MODEL_STATUS_TIMEOUT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Match a saved/draft key against user-facing text without hiding ordinary
 * model IDs (e.g. "llama") when a local server uses a short placeholder key. */
export function containsApiKey(text: string, apiKey: string): boolean {
  return Boolean(apiKey) && (text === apiKey || (apiKey.length > 6 && text.includes(apiKey)));
}

export function echoesCredential(model: string, value: string): boolean {
  if (containsApiKey(model, value)) return true;
  if (!value || value.length > 6) return false;
  const labelled = /(?:^|[^a-z0-9])(?:(?:api[_-]?key|key|token|authorization)\s*[:=]\s*(?:bearer\s+)?|bearer\s+)/ig;
  for (const match of model.matchAll(labelled)) {
    if (model.startsWith(value, match.index + match[0].length)) return true;
  }
  if (/^v\d+(?:(?:\.\d+)+|[a-z]+\d*)?$/i.test(value)) return false;
  // Short placeholder words and version numbers are normal model components.
  // Require a complete field or a distinct mixed token such as abc123.
  return /[a-z]/i.test(value) && /\d/.test(value) && containsToken(model, value);
}

function containsToken(model: string, value: string, left = /[\p{L}\p{N}]/u, right = left): boolean {
  if (!value) return false;
  for (let i = model.indexOf(value); i >= 0; i = model.indexOf(value, i + 1)) {
    if (!left.test(model.charAt(i - 1)) && !right.test(model.charAt(i + value.length))) return true;
  }
  return false;
}

export function echoesHeader(model: string, headers: Record<string, string>): boolean {
  return Object.entries(headers).some(([name, value]) => {
    // A version field must match the entire tag. Ordinary header values
    // (e.g. a multi-word title) are not lists of individual secrets.
    const metadata = /(?:^|-)version$/i.test(name) || /^x-(?:title|provider|model)$/i.test(name) ||
      (name.toLowerCase() === "x-locale" && /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(value)) ||
      (name.toLowerCase() === "x-region" && /^[a-z]+(?:-[a-z]+)+-?\d+$/i.test(value));
    const credential = /^(?:Bearer|Basic|Token)\s+(\S+)$/i.exec(value.trim())?.[1];
    const tag = (name + ":" + value).toLowerCase();
    const boundary = metadata ? /[\p{L}\p{N}._+-]/u : /[\p{L}\p{N}._]/u;
    return containsToken(model.toLowerCase().replace(/:\s+/g, ":"), tag, /[\p{L}\p{N}]/u, boundary) ||
      (!metadata && echoesCredential(model, value)) || (!!credential && (echoesCredential(model, credential) ||
        (credential.length > 1 && containsToken(model, credential))));
  });
}

/** Model IDs are also rendered outside the credential editor. Apply the
 * same address and credential checks to every display projection. */
export function sensitiveModelId(model: string, baseURL?: string, apiKey?: string, headers?: Record<string, string>): boolean {
  const lower = model.toLowerCase();
  // A scoped provider and a revision tag can both use @. Do not expose an email-like address.
  const id = model.replace(/^@[^@/]+\//, "");
  const revision = id.lastIndexOf("@");
  if (revision >= 0) {
    const suffix = id.slice(revision + 1);
    const namespaced = model.slice(0, model.lastIndexOf("@")).includes("/");
    const version = /^(?:v?\d+(?:\.\d+)+|release|rc|alpha|beta|stable|latest)(?:[.+-]|$)/i.test(suffix);
    if (revision !== id.indexOf("@") || !/^[\w.+-]+(?:\/[\w.+-]+)*$/.test(suffix)) return true;
    if (!namespaced && !version && /\.[a-z]{2,}(?:\/|$)/i.test(suffix)) return true;
  }
  if (/:\/\/|:\s|[?#=]/.test(model)) return true;
  if (baseURL) {
    try {
      const { hostname, host, pathname } = new URL(baseURL);
      if (hostname.includes(".") || hostname.includes(":")) {
        // A public registry can also prefix an owner/model namespace.
        const root = hostname + pathname.toLowerCase().replace(/\/+$/, "");
        const registry = hostname === "hf.co" && /^hf\.co\/[^/]+\/[^/]+$/.test(lower) &&
          (root === hostname || (lower !== root && !lower.startsWith(root + "/")));
        if (!registry && containsToken(lower, hostname, /[\p{L}\p{N}._-]/u)) return true;
      } else {
        const full = host + pathname.toLowerCase().replace(/\/+$/, "");
        if ((host !== hostname && containsToken(lower, host)) ||
            (full !== host && (lower === full || lower.startsWith(full + "/")))) return true;
      }
    }
    catch { return true; }
  }
  // A complete match against a saved header is never a safe model label,
  // even if the header can also carry descriptive metadata.
  return Object.values(headers ?? {}).includes(model) || echoesCredential(model, apiKey ?? "") ||
    echoesHeader(model, headers ?? {});
}

export function canServeAsFallback(connection: ProviderConnection, model: ModelChoice) {
  return model.enabled && (model.probe?.ok === true ||
    (connection.presetId === "kilo-free" && model.modelId === FREE_LLM_PRESET.modelId));
}
