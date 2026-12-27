import { canonicalLlmEndpoint, type ModelCenterView } from "../lib/llm-providers";
import { Cable } from "lucide-react";
import { normalizeMobileLlmBaseUrl } from "@media-track/workflow/sync";

// Lobe Icons, packages/static-svg/icons (MIT). Original SVGs and the
// copyright notice are served together from public/brands/llm/.
const signs: Record<string, string> = {
  deepseek: "deepseek-color", moonshot: "kimi-color", openrouter: "openrouter",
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

export function isUnsupportedMobileAddress(baseURL: string): boolean {
  return !normalizeMobileLlmBaseUrl(baseURL);
}

// A draft has no DNS result. Classify only literal private/loopback
// addresses for the hint; this never grants permission to share.
function localDraft(raw: string): boolean {
  const canonical = canonicalLlmEndpoint(raw);
  if (!canonical) return false;
  const host = new URL(canonical).hostname;
  if (host === "localhost" || host === "[::1]" || /^\[f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (!/^\d+(?:\.\d+){3}$/.test(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b! >= 16 && b! <= 31);
}

export function mobileLimit(baseURL: string, scope?: ModelCenterView["cueEndpointScope"]): string {
  if (!scope && localDraft(baseURL)) scope = "private";
  if (scope === "unavailable") return "影伴模型状态暂不可用。";
  if (scope === "unknown") return "暂时无法验证影伴模型地址，其他设备使用 Kilo 免费池。";
  if (!scope && !isUnsupportedMobileAddress(baseURL)) return "";
  const reason = scope === "private" ? "仅本机可用。" : "此地址不支持共享。";
  return reason + "选作影伴模型时，手机和其他设备自动使用 Kilo 免费池。";
}
