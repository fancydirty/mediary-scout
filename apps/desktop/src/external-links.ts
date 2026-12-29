/**
 * Allowed external media player URI schemes launched via `shell.openExternal`
 * from Mediary Desktop (IINA / Infuse / PotPlayer fallback options).
 * Dangerous schemes (`file:`, `javascript:`, `data:`, `smb:`, etc.) remain strictly blocked.
 */
const ALLOWED_EXTERNAL_PLAYER_SCHEMES = new Set(["iina:", "infuse:", "potplayer:"]);
const checkoutOrigins = new Set([
  "https://sync.mediaryscout.app", "https://sync-test.mediaryscout.app", "https://pancake.waffo.ai",
]);

/** Approved HTTPS configuration / provider origins linked directly from the
 * Desktop settings UI (drives, LLM API key consoles, notification docs,
 * Tailscale admin). Renderer navigation still blocks arbitrary origins. */
const ALLOWED_SETTINGS_ORIGINS = new Set([
  "https://cloud.189.cn",
  "https://www.123pan.com",
  "https://pan.quark.cn",
  "https://drive.uc.cn",
  "https://www.guangyapan.com",
  "https://www.themoviedb.org",
  "https://prowlarr.com",
  "https://assrt.net",
  "https://secure.assrt.net",
  "https://subdl.com",
  "https://login.tailscale.com",
  "https://apps.apple.com",
  "https://sct.ftqq.com",
  "https://developer.work.weixin.qq.com",
  "https://platform.deepseek.com",
  "https://console.volcengine.com",
  "https://bailian.console.aliyun.com",
  "https://platform.moonshot.cn",
  "https://open.bigmodel.cn",
  "https://platform.xiaomimimo.com",
  "https://cloud.siliconflow.cn",
  "https://platform.minimaxi.com",
  "https://openrouter.ai",
  "https://platform.openai.com",
  "https://console.anthropic.com",
  "https://aistudio.google.com",
]);

export function isCheckoutUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && checkoutOrigins.has(parsed.origin);
  } catch { return false; }
}

/** A private host is not a general renderer allowlist entry. Fetch the active
 * installation's approved roots again, without following a redirect. */
export async function openCinemaHost(target: unknown, current: () => Promise<unknown>, open: (url: string) => Promise<void>) {
  if (typeof target !== "string" || target.length > 280) return false;
  try {
    const url = new URL(target);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== target) return false;
    const view = await current() as { endpoints?: unknown } | null;
    if (!Array.isArray(view?.endpoints) || !view.endpoints.some(item => item?.origin === target)) return false;
    await open(target);
    return true;
  } catch { return false; }
}

/** Renderer navigation is limited to the approved checkout origins, this
 * project's release/docs pages, settings configuration links and independently
 * authorized media players. */
export function mayOpenExternal(url: string, allowPlayer: boolean) {
  if (isCheckoutUrl(url)) return true;
  try {
    const parsed = new URL(url);
    if (allowPlayer && ALLOWED_EXTERNAL_PLAYER_SCHEMES.has(parsed.protocol)) return true;
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password && ALLOWED_SETTINGS_ORIGINS.has(parsed.origin)) {
      return true;
    }
    return parsed.origin === "https://github.com" && !parsed.username && !parsed.password &&
      /^\/fancydirty\/mediary-scout(?:\/|$)/.test(parsed.pathname);
  } catch { return false; }
}

/** Where a URL the app window wants to open belongs: the app's own server ("app"), the outside
 *  world over http(s) or whitelisted external player scheme ("external", opened via OS), or neither ("other", never opened). */
export function linkTarget(url: string, serverOrigin: string): "app" | "external" | "other" {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (ALLOWED_EXTERNAL_PLAYER_SCHEMES.has(parsed.protocol)) {
    return "external";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "other";
  if (parsed.origin === serverOrigin) return "app";
  if (parsed.username || parsed.password) return "other";
  if (/^\/checkout(?:\/|$)/.test(parsed.pathname) || checkoutOrigins.has("https://" + parsed.hostname)) {
    return isCheckoutUrl(url) ? "external" : "other";
  }
  return "external";
}
