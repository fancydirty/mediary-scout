/**
 * Allowed external media player URI schemes launched via `shell.openExternal`
 * from Mediary Desktop (IINA / Infuse / PotPlayer fallback options).
 * Dangerous schemes (`file:`, `javascript:`, `data:`, `smb:`, etc.) remain strictly blocked.
 */
const ALLOWED_EXTERNAL_PLAYER_SCHEMES = new Set(["iina:", "infuse:", "potplayer:"]);
const checkoutOrigins = new Set([
  "https://sync.mediaryscout.app", "https://sync-test.mediaryscout.app", "https://pancake.waffo.ai",
]);

export function isCheckoutUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && checkoutOrigins.has(parsed.origin);
  } catch { return false; }
}

/** Renderer navigation is limited to the approved checkout origins, this
 * project's release/docs pages and independently authorized media players. */
export function mayOpenExternal(url: string, allowPlayer: boolean) {
  if (isCheckoutUrl(url)) return true;
  try {
    const parsed = new URL(url);
    if (allowPlayer && ALLOWED_EXTERNAL_PLAYER_SCHEMES.has(parsed.protocol)) return true;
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
