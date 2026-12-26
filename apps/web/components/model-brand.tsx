import { Cable } from "lucide-react";
import { isAnthropicBaseUrl, isKimiCodingBaseUrl } from "@media-track/workflow/model-gate-shared";
import { normalizeMobileLlmBaseUrl } from "@media-track/workflow/sync";
import type { LlmProtocol, ProviderConnection } from "../lib/llm-providers";

// Lobe Icons, packages/static-svg/icons (MIT). Original SVGs and the
// copyright notice are served together from public/brands/llm/.
const signs: Record<string, string> = {
  deepseek: "deepseek-color", moonshot: "kimi-color", "kimi-coding": "kimi-color", openrouter: "openrouter",
  ollama: "ollama", anthropic: "claude-color", openai: "openai", gemini: "gemini-color", volcengine: "volcengine-color",
  minimax: "minimax-color", siliconflow: "siliconcloud-color", qwen: "qwen-color", zhipuai: "zhipu-color",
  xiaomi: "xiaomimimo", "kilo-free": "kilocode",
};

export function Logo({ id, size = 35 }: { id: string; size?: number }) {
  const sign = Object.hasOwn(signs, id) ? signs[id] : null;
  return <span className={"llogo llogo-" + (sign ? id : "custom")} style={{ width: size, height: size }} aria-hidden>
    {sign
      // eslint-disable-next-line @next/next/no-img-element
      ? <img src={"/brands/llm/" + sign + ".svg"} alt="" draggable={false} />
      : <Cable size={size * .52} />}
  </span>;
}

export function mobileLimit(baseURL: string, protocol: LlmProtocol) {
  if (!normalizeMobileLlmBaseUrl(baseURL)) return "手机需要公网 HTTPS 地址。本机和内网连接只在主机使用。";
  if ((protocol === "anthropic" || isAnthropicBaseUrl(baseURL)) && !isKimiCodingBaseUrl(baseURL)) {
    return "手机需要兼容 Chat Completions 的接口。原生 Messages 仅在主机使用。";
  }
  return "";
}

export function sharingLabel(provider: ProviderConnection) {
  if (provider.presetId === "kilo-free") return "免 Key";
  if (mobileLimit(provider.baseURL, provider.protocol)) return "仅主机";
  if (provider.mobileKeyIncompatible) return "仅主机";
  if (provider.mobileReviewRequired) return "待复核";
  return provider.shareWithMobile ? "可加密同步" : "未共享";
}
