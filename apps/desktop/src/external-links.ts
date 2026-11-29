/**
 * Allowed external media player URI schemes launched via `shell.openExternal`
 * from Mediary Desktop (IINA / Infuse / PotPlayer fallback options).
 * Dangerous schemes (`file:`, `javascript:`, `data:`, `smb:`, etc.) remain strictly blocked.
 */
const ALLOWED_EXTERNAL_PLAYER_SCHEMES = new Set(["iina:", "infuse:", "potplayer:"]);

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
  return parsed.origin === serverOrigin ? "app" : "external";
}
