/**
 * Mainstream LLM provider presets & catalog helpers (Mediary 2.0 Model Center).
 *
 * Providers ship default models that pass Mediary's
 * capability gate cleanly, map to real domestic `-cn` models.dev keys where
 * applicable, and stay 100% compatible with the 3-key storage contract
 * (`LLM_BASE_URL` / `LLM_MODEL_ID` / `LLM_API_KEY`).
 */

import {
  FREE_LLM_PRESET,
  isKiloFreeModelId,
  isKiloPresetGateway,
  normalizeLlmBaseUrl,
} from "@media-track/workflow/model-gate-shared";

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
  /** Whether the endpoint uses Anthropic native Messages API (`@ai-sdk/anthropic`). */
  protocol?: "openai-compatible" | "anthropic";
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
    note: "国内直连、极高性价比；推荐 deepseek-flash（1M 上下文 + 强工具调用 + 低延迟）。",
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
    note: "字节火山引擎方舟国内直连，支持豆包 Seed 2.1 与托管 DeepSeek / Kimi（也可填自定义接入点 ep-…）。",
  },
  {
    id: "qwen",
    label: "通义千问",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen3.8-flash",
    recommendedModels: ["qwen3.8-flash", "qwen4-max", "qwen3.8-omni-flash"],
    keyUrl: "https://bailian.console.aliyun.com/",
    catalogProviders: ["alibaba-cn", "alibaba"],
    note: "阿里云百炼 OpenAI 兼容模式，国内直连低延迟，推荐 Qwen3.8 Flash 或 Qwen4 Max。",
  },
  {
    id: "moonshot",
    label: "Kimi",
    baseURL: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k3.1-pro",
    recommendedModels: ["kimi-k3.1-pro", "kimi-k3"],
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
    catalogProviders: ["moonshotai-cn", "moonshotai"],
    note: "月之暗面国内直连，中文影视语义与多轮工具调用表现稳定。",
  },
  {
    id: "zhipuai",
    label: "智谱 GLM",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-5.3-flash",
    recommendedModels: ["glm-5.3-flash", "glm-5.3"],
    keyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    catalogProviders: ["zhipuai"],
    note: "智谱开放平台国内直连，推荐 GLM-5.3 系列（1M 上下文 + 强工具调用）。",
  },
  {
    id: "xiaomi",
    label: "小米 MiMo",
    baseURL: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2.6-pro",
    recommendedModels: ["mimo-v2.6-pro", "mimo-v2.6-flash"],
    keyUrl: "https://platform.xiaomimimo.com/",
    catalogProviders: ["xiaomi"],
    note: "小米 MiMo 官方接口，自动兼容 Authorization 与 api-key 双认证头。",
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
    note: "国内托管新一代开源旗舰模型聚合接口，支持一键拉取实时模型列表。",
  },
  {
    id: "minimax",
    label: "MiniMax",
    baseURL: "https://api.minimax.cn/anthropic/v1",
    defaultModel: "MiniMax-M3.1-Flash",
    recommendedModels: ["MiniMax-M3.1-Flash", "MiniMax-M3"],
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    protocol: "anthropic",
    catalogProviders: ["minimax-cn", "minimax"],
    note: "MiniMax 国内直连，自动走原生 Anthropic 协议栈，工具调用稳定快速。",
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
    note: "一个 Key 自由切换 Claude 5.5 / GPT-6.2 / Gemini 4 / DeepSeek 等全球旗舰模型。",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-6.2-sol",
    recommendedModels: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.6"],
    keyUrl: "https://platform.openai.com/api-keys",
    catalogProviders: ["openai"],
    note: "OpenAI 官方接口，适合已有海外代理或直连环境的用户。",
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    baseURL: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-5-5",
    recommendedModels: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
    keyUrl: "https://console.anthropic.com/settings/keys",
    protocol: "anthropic",
    catalogProviders: ["anthropic"],
    note: "Anthropic 官方原生 Messages 协议直连，零兼容层限制，完整支持 Claude 5.5 全系。",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-3.8-flash",
    recommendedModels: ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-hydrogen"],
    keyUrl: "https://aistudio.google.com/apikey",
    catalogProviders: ["google"],
    note: "Google AI Studio OpenAI 兼容接口，1M 长上下文与多模态影视理解出色。",
  },
  {
    id: "ollama",
    label: "本地 Ollama",
    baseURL: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen3.8:27b",
    recommendedModels: ["qwen3.8:27b", "deepseek-v4:32b"],
    keyOptional: true,
    catalogProviders: [],
    note: "本机或局域网自托管模型，API Key 可留空；点「拉取服务商模型」即可自动读取本机已下载模型。",
  },
  {
    id: "kilo-free",
    label: "Kilo 免费池",
    badge: "免 Key",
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
    note: "内置 Kilo 公共免费模型池，免注册免填 API Key（共享限流约 200 次/小时，默认 kilo-auto/free 自动调度可用免费模型）。",
  },
  {
    id: "custom",
    label: "自定义",
    baseURL: "",
    defaultModel: "",
    recommendedModels: [],
    catalogProviders: [],
    note: "任意 OpenAI / Anthropic 兼容接口，支持填写自定义地址、拉取模型列表与实测工具能力。",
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
      if (!preset.baseURL) continue;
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
