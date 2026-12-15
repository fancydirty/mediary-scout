/** Trusted ingress adds a restriction. No incoming header can grant LAN access. */
export const REMOTE_INGRESS_HEADER = "x-mediary-remote";
export const REMOTE_INGRESS_VALUE = "opentunnel";
export const TAILNET_INGRESS = "tailscale";
export const TAILNET_COOKIE = "mt_tailnet_session";
export const TAILNET_TLS_COOKIE = "__Host-mt_tailnet_session";
export const TAILNET_DEVICE_PREFIX = "Tailscale · ";
export const REMOTE_SESSION_COOKIE = "__Host-mt_session";

export function sessionScope(headers: Pick<Headers, "has" | "get">) {
  return headers.get(REMOTE_INGRESS_HEADER) === TAILNET_INGRESS ? "tailscale" as const : headers.has(REMOTE_INGRESS_HEADER);
}

// Never accept a parent-domain cookie on a shared tunnel domain. Existing
// self-hosted LAN and Connect logins retain their original cookie name.
export function sessionCookieName(headers: Pick<Headers, "has" | "get">) {
  if (headers.get(REMOTE_INGRESS_HEADER) === TAILNET_INGRESS) {
    return headers.get("x-forwarded-proto") === "http" ? TAILNET_COOKIE : TAILNET_TLS_COOKIE;
  }
  return headers.has(REMOTE_INGRESS_HEADER) ? REMOTE_SESSION_COOKIE : "mt_session";
}

export function fromCloudflare(headers: Pick<Headers, "has">) {
  return headers.has("cf-ray") || headers.has("cdn-loop") || headers.has("cf-connecting-ip");
}

export function isRemoteRequest(headers: Pick<Headers, "has">) {
  return headers.has(REMOTE_INGRESS_HEADER) || fromCloudflare(headers);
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
