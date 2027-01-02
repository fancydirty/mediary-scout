import { normalizeEmbyOrigin } from "./emby-endpoints";
import { resolveRequestOriginOrNull } from "./request-origin";

/** Trusted ingress adds a restriction. No incoming header can grant LAN access. */
export const REMOTE_INGRESS_HEADER = "x-mediary-remote";
export const REMOTE_INGRESS_VALUE = "opentunnel";
export const TAILNET_INGRESS = "tailscale";
export const REMOTE_SESSION_COOKIE = "__Host-mt_session";
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
export const TEMPORARY_SESSION_SECONDS = 8 * 3600;
export const PASSWORD_BODY_LIMIT_BYTES = 16 * 1024;
export const LOGIN_BODY_LIMIT_BYTES = PASSWORD_BODY_LIMIT_BYTES + 256;
export const CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE =
  "清除密码前请先关闭 OpenTunnel 或自建反代，并从本机、局域网或 Tailscale 操作。";
export type BrowserScope = { remoteEntry: "opentunnel" | "proxy" | "lan"; remoteOrigin: string };

export function isProxyIngressConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.MEDIA_TRACK_PROXY_ORIGIN?.trim());
}

export function isPublicIngressActive(
  headers: Fields,
  options: {
    openTunnelEnabled?: boolean;
    verifiedTailnet?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): boolean {
  if (options.openTunnelEnabled) return true;
  if (isProxyIngressConfigured(options.env)) return true;
  return isRemoteRequest(headers) && !options.verifiedTailnet;
}
const PUBLIC_READ_PATHS = new Set([
  "/login",
  "/favicon.ico",
  "/icon.svg",
  "/cinema-sky.avif",
  "/api/auth/bootstrap",
]);
const PUBLIC_POST_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/logout",
  "/api/subtitles/poke", // exact POST only, authenticated by the household wake proof
]);

/** Common public paths reachable without a browser session across Next proxy and remote ingress. */
export function isPublicRequest(
  method: string | undefined,
  pathname: string,
  hasNextAction: boolean,
): boolean {
  if (hasNextAction) return false;
  if ((method === "GET" || method === "HEAD") &&
      (PUBLIC_READ_PATHS.has(pathname) || pathname.startsWith("/_next/static/"))) {
    return true;
  }
  // Logout is idempotent: a lost response must be retryable after deletion.
  return method === "POST" && PUBLIC_POST_PATHS.has(pathname);
}
type Fields = Pick<Headers, "has" | "get">;

export function fromCloudflare(headers: Pick<Headers, "has">) {
  return headers.has("cf-ray") || headers.has("cdn-loop") || headers.has("cf-connecting-ip");
}

function localHost(host: string) {
  const origin = normalizeEmbyOrigin("http://" + host, "lan");
  return !!origin && !/^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[fd7a:115c:a1e0:|\[::ffff:64[4-7])/i.test(new URL(origin).hostname);
}

// Next fills x-forwarded-host/proto/for even on a direct connection. A
// conflicting or unattributable proxy chain never establishes LAN trust.
export function isRemoteRequest(h: Fields) {
  if (h.has(REMOTE_INGRESS_HEADER) || fromCloudflare(h) || h.has("forwarded") || h.has("via") || h.has("x-real-ip")) return true;
  const host = h.get("host");
  const forwarded = h.get("x-forwarded-host");
  if (!host || !localHost(host) || (forwarded !== null && forwarded.toLowerCase() !== host.toLowerCase())) return true;
  const proto = h.get("x-forwarded-proto");
  if (proto !== null && proto !== "http" && proto !== "https") return true;
  const peer = h.get("x-forwarded-for")?.trim().replace(/^::ffff:(?=\d+\.)/i, "");
  return peer !== undefined && (!/^[0-9a-f:.]+$/i.test(peer) || !localHost(peer.includes(":") ? "[" + peer + "]" : peer));
}

export function publicScope(h: Fields): BrowserScope | null {
  const entry = h.get(REMOTE_INGRESS_HEADER);
  if (entry !== "opentunnel" && entry !== "proxy" && !(entry === null && fromCloudflare(h))) return null;
  const origin = resolveRequestOriginOrNull(h);
  const rawHost = h.get("host")?.trim();
  if (!origin || !origin.startsWith("https://") || !rawHost || /[/\\\s?#@]/.test(rawHost)) return null;
  let hostUrl: URL;
  try {
    hostUrl = new URL("https://" + rawHost);
  } catch {
    return null;
  }
  if (new URL(origin).host !== hostUrl.host) return null;
  if (entry === "proxy" && origin !== process.env.MEDIA_TRACK_PROXY_ORIGIN) return null;
  return { remoteEntry: entry === "opentunnel" ? entry : "proxy", remoteOrigin: origin };
}

/** Never fall back to LAN when a public origin is absent or invalid. */
export function browserScope(h: Fields): BrowserScope | null {
  if (isRemoteRequest(h)) return publicScope(h);
  const origin = resolveRequestOriginOrNull(h);
  return origin ? { remoteEntry: "lan", remoteOrigin: origin } : null;
}

export function sessionCookieName(h: Fields) {
  return isRemoteRequest(h) ? REMOTE_SESSION_COOKIE : "mt_session";
}

export function singleCookie(h: Fields) {
  const prefix = sessionCookieName(h) + "=";
  const values = h.get("cookie")?.split(";").map(v => v.trim()).filter(v => v.startsWith(prefix));
  return values?.length === 1 ? values[0]!.slice(prefix.length) : undefined;
}

// Built-in Virtual Emby server paths: native players authenticate via Emby tokens or
// AuthenticateByName inside `/emby/[[...path]]/route.ts` itself. Players without a path
// input (e.g. 网易爆米花 / Jellyfin / Infuse root mode) call standard Emby/Jellyfin root
// API segments directly without a `/emby` prefix; we rewrite those internally to `/emby/...`
// for BOTH LAN and remote requests so every client connects with just host + port.
// None of these top-level segments collide with Next.js app routes (`/`, `/activity`,
// `/api`, `/emby`, `/foreign-work`, `/login`, `/notifications`, `/settings`, `/show`, `/w`).
const EMBY_PREFIX_ALIASES = new Set(["emby", "mediabrowser", "jellyfin"]);
const EMBY_EXACT_OR_SUBPATH_SEGMENTS = new Set(["items", "sessions", "users", "genres", "studios", "persons"]);
const EMBY_SUBPATH_ONLY_SEGMENTS = new Set([
  "system",
  "shows",
  "videos",
  "library",
  "displaypreferences",
  "search",
  "branding",
  "movies",
]);

/** Fail-closed guard against dot-segment or single/double-encoded separator traversal
 *  attempts (e.g. `/Users/../../settings`, `/Users/%2e%2e/%2e%2e/settings`, or
 *  `/Users/%252e%252e/settings`) that could escape the `/emby` prefix after URL normalization. */
export function hasUnsafeEmbyPathSegment(pathname: string): boolean {
  if (pathname.includes("\\")) return true;
  for (const seg of pathname.split("/")) {
    if (!seg) continue;
    let current = seg;
    for (let round = 0; round < 3; round += 1) {
      if (
        current === "." ||
        current === ".." ||
        current.includes("/") ||
        current.includes("\\")
      ) {
        return true;
      }
      let next: string;
      try {
        next = decodeURIComponent(current);
      } catch {
        return true;
      }
      if (next === current) break;
      current = next;
    }
    if (
      current === "." ||
      current === ".." ||
      current.includes("/") ||
      current.includes("\\")
    ) {
      return true;
    }
  }
  return false;
}

/** Extract the raw pathname portion of `request.url` (before WHATWG URL dot-segment collapsing)
 *  when available, so traversal sequences in the raw request target are caught alongside
 *  `request.nextUrl.pathname`. */
export function extractRawRequestPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const schemeEnd = rawUrl.indexOf("://");
  const pathStart = schemeEnd >= 0 ? rawUrl.indexOf("/", schemeEnd + 3) : rawUrl.indexOf("/");
  if (pathStart < 0) return "/";
  const queryStart = rawUrl.indexOf("?", pathStart);
  const hashStart = rawUrl.indexOf("#", pathStart);
  let end = rawUrl.length;
  if (queryStart >= 0 && queryStart < end) end = queryStart;
  if (hashStart >= 0 && hashStart < end) end = hashStart;
  return rawUrl.slice(pathStart, end);
}

/** Determine whether `pathname` targets the built-in Virtual Emby server:
 *  - `"pass"`: already on canonical lowercase `/emby` or `/emby/...` (let route handler run directly)
 *  - `string`: canonical `/emby...` pathname to internally rewrite to
 *  - `null`: not a Virtual Emby route (proceed to normal web auth gate) */
export function resolveVirtualEmbyRoute(pathname: string, rawUrl?: string): "pass" | string | null {
  const rawPathname = extractRawRequestPathname(rawUrl);
  if (hasUnsafeEmbyPathSegment(pathname) || (rawPathname !== null && hasUnsafeEmbyPathSegment(rawPathname))) {
    return null;
  }
  const rawSegments = pathname.split("/").filter(Boolean);
  if (rawSegments.length === 0) {
    return null;
  }
  const firstRaw = rawSegments[0]!;
  const firstLower = firstRaw.toLowerCase();

  if (EMBY_PREFIX_ALIASES.has(firstLower)) {
    if (firstRaw === "emby" && !pathname.includes("//")) {
      return "pass";
    }
    const rest = rawSegments.slice(1).join("/");
    return rest ? `/emby/${rest}` : "/emby";
  }

  if (
    EMBY_EXACT_OR_SUBPATH_SEGMENTS.has(firstLower) ||
    (EMBY_SUBPATH_ONLY_SEGMENTS.has(firstLower) && rawSegments.length >= 2)
  ) {
    return `/emby/${rawSegments.join("/")}`;
  }

  return null;
}
