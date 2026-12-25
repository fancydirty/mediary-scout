/**
 * Client- & Server-safe TMDB image URL builder.
 *
 * Routes all Web UI & Electron desktop posters/backdrops through the instance's
 * own `/api/tmdb-image/[size]/[file]` disk cache endpoint so:
 *  - Mainland users without a VPN see every poster/backdrop (zero broken images).
 *  - Every unique image is fetched at most ONCE per instance (direct-first, falling
 *    back to tmdb-proxy once behind the GFW), then served from local disk in ~2ms.
 *  - On Vercel demo mode, the route redirects to `tmdb-proxy` cleanly.
 */
const SAFE_IMAGE_FILE_RE = /^[A-Za-z0-9_-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;

export type WebTmdbImageSize = "w342" | "w500" | "w1280";

export function tmdbImageUrl(
  imagePath: string | null | undefined,
  size: WebTmdbImageSize = "w342",
  viewScope?: string,
): string | null {
  if (!imagePath) return null;
  const trimmed = imagePath.trim();
  const fileName = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  if (!SAFE_IMAGE_FILE_RE.test(fileName)) return null;
  return `/api/tmdb-image/${size}/${fileName}` + (viewScope ? `?v=${encodeURIComponent(viewScope)}` : "");
}
