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

export function isLocalOnlyEndpoint(baseURL: string): boolean {
  return !normalizeMobileLlmBaseUrl(baseURL);
}

export function mobileLimit(baseURL: string): string {
  return isLocalOnlyEndpoint(baseURL) ? "仅本机或内网可访问，其他设备不会同步此连接。" : "";
}
