import { officialInstaller, UPDATES_ORIGIN } from "./release-distribution.js";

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
  "https://mypikpak.com",
  "https://user.mypikpak.com",
  "https://pikpak.ai",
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

function isLanIpv4(host: string): boolean {
  const [a, b] = host.split(".").map(Number) as [number, number];
  if (!a || a >= 224 || (a === 198 && (b === 18 || b === 19)) ||
      ["169.254.169.254", "169.254.170.2", "100.100.100.200", "100.64.0.0", "100.127.255.255"].includes(host)) return false;
  return a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254);
}

function isLanHttpOrigin(parsed: URL): boolean {
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/.test(host)) return false;
  if (host.startsWith("[")) {
    if (host === "[::1]") return true;
    if (host === "[fd00:ec2::254]" || host.startsWith("[2001:2:0:") || host.startsWith("[2001:2::")) return false;
    const mapped = /^\[::ffff:([a-f0-9]+):([a-f0-9]+)\]$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1]!, 16);
      const low = parseInt(mapped[2]!, 16);
      return isLanIpv4([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    return /^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  }
  if (/^[\d.]+$/.test(host)) return isLanIpv4(host);
  if (host.length > 253 || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  if (host === "metadata" || host === "instance-data" ||
      /(?:^|\.)(?:metadata\.google\.internal|metadata\.goog|docker\.internal|nip\.io|sslip\.io|xip\.io|localtest\.me)$/.test(host)) return false;
  if (host === "ts.net" || host.endsWith(".ts.net")) return false;
  return !host.includes(".") || /\.(?:localhost|local|lan|home\.arpa|localdomain|internal|home)$/.test(host);
}

function isValidMirrorUrl(raw: string | undefined): string | null {
  if (!raw || raw.length > 1500) return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url.href;
    const rawHost = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[1-9]\d{0,4})?(?:[/?#]|$)/i.exec(trimmed)?.[1]?.toLowerCase();
    if (!rawHost || (!url.hostname.startsWith("[") && rawHost !== url.hostname)) return null;
    return isLanHttpOrigin(url) ? url.href : null;
  } catch { return null; }
}

/** Renderer navigation is limited to the approved checkout origins, this
 * project's release/docs pages, settings configuration links and independently
 * authorized media players. */
export function mayOpenExternal(url: string, allowPlayer: boolean) {
  if (isCheckoutUrl(url)) return true;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === new URL(UPDATES_ORIGIN).hostname) return officialInstaller(url);
    if (allowPlayer && ALLOWED_EXTERNAL_PLAYER_SCHEMES.has(parsed.protocol)) return true;
    // A configured mirror authorizes only that exact installer URL, never
    // arbitrary navigation on the same host or any update installation.
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
      for (const key of ["MACOS", "WINDOWS", "ANDROID", "ANDROID_TV"]) {
        const allowed = isValidMirrorUrl(process.env[`MEDIARY_DOWNLOAD_${key}_URL`]);
        if (allowed && allowed === parsed.href) return true;
      }
    }
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password && ALLOWED_SETTINGS_ORIGINS.has(parsed.origin)) {
      return true;
    }
    return parsed.origin === "https://github.com" && !parsed.username && !parsed.password &&
      /^\/fancydirty\/mediary-scout(?:\/|$)/.test(parsed.pathname);
  } catch { return false; }
}

export async function openAllowedExternal(
  target: string,
  allowPlayer: boolean,
  open: (url: string) => Promise<void>,
  checkoutFailed: () => void,
) {
  if (!mayOpenExternal(target, allowPlayer)) return;
  try { await open(target); }
  catch {
    // The OS error can contain the entire one-time handoff URL.
    if (isCheckoutUrl(target)) checkoutFailed();
  }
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
