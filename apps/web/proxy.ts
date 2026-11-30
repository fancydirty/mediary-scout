import { NextResponse, type NextRequest } from "next/server";

/**
 * §7 P1 auth gate (Next 16 "proxy" convention, formerly middleware).
 *
 * 两种门禁形态：
 *  - 多用户（`MEDIA_TRACK_MULTI_USER=1`）：处处需要 session（现状不变）。
 *  - 单用户：**凡是经隧道来的远程请求都门禁**，与是否设过密码无关；局域网直通，零摩擦。
 *
 * 远程门禁不再看 `mt_auth_required`。旧规则是 `passwordSet && isRemote`，于是一台
 * 尚未设密码的实例对公网匿名访客完全放行——这与服务端 getCurrentAccountId() 修复后的
 * 判定相矛盾：服务端会返回 acct_unauthenticated 哨兵，而 proxy 却不把人送去 /login，
 * 结果远程站主看到的是一个没有任何出口的空页面。两侧必须同规则：**远程一律要 session**。
 *
 * 未设密码的远程访客因此落到 /login，那里提供「设置访问密码」表单（app/login/page.tsx）,
 * 站主可以就地设密码并登录，不会被锁死。
 *
 * This does cheap PRESENCE gating for the redirect UX (runs on the Edge runtime,
 * no DB access). The authoritative check — signature + session row + expiry — is
 * server-side in getCurrentAccountId(), which returns a no-data sentinel for an
 * invalid/expired cookie, so reads fail closed even if a stale cookie slips past.
 */
const SESSION_COOKIE_NAME = "mt_session";
// /api/update/busy and /api/update/hold are called by the updater. It has no session
// cookie; those routes check the updater token themselves. Redirecting them to /login
// would break the busy wait and the hold before a swap.
const HANDLER_GUARDED_API_PREFIXES = [
  "/api/health",
  "/api/workflows/",
  "/api/agent/",
  "/api/playback/progress",
  "/api/update/busy",
  "/api/update/hold",
];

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
function hasUnsafeEmbyPathSegment(pathname: string): boolean {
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
function extractRawRequestPathname(rawUrl: string | undefined): string | null {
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
function resolveVirtualEmbyRoute(pathname: string, rawUrl?: string): "pass" | string | null {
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

/** 经隧道的远程请求判定。与 workflow-runtime.isRemoteRequest() 保持一致：
 *  用 cf-ray/cdn-loop 而非仅 cf-connecting-ip（后者可被 zone 规则删除 → fail-open）。 */
function isRemoteRequest(request: NextRequest): boolean {
  return (
    request.headers.has("cf-ray") ||
    request.headers.has("cdn-loop") ||
    request.headers.has("cf-connecting-ip")
  );
}

export function proxy(request: NextRequest): NextResponse {
  // Dispatch Virtual Emby routes BEFORE the web session gate so both LAN and remote
  // Emby clients work with or without a `/emby` path prefix. `/emby/[[...path]]/route.ts`
  // enforces `isVirtualEmbyEnabled` (404 when off) and Emby token auth (401 when missing).
  const embyTarget = resolveVirtualEmbyRoute(request.nextUrl.pathname, request.url);
  if (embyTarget === "pass") {
    return NextResponse.next();
  }
  if (embyTarget !== null) {
    const url = request.nextUrl.clone();
    url.pathname = embyTarget;
    if (url.pathname === "/emby" || url.pathname.startsWith("/emby/")) {
      return NextResponse.rewrite(url);
    }
  }

  const multiUser = process.env.MEDIA_TRACK_MULTI_USER === "1";
  const gated = multiUser || isRemoteRequest(request);
  const rawPathname = extractRawRequestPathname(request.url);
  const hasUnsafeDotSegment =
    hasUnsafeEmbyPathSegment(request.nextUrl.pathname) ||
    (rawPathname !== null && hasUnsafeEmbyPathSegment(rawPathname));
  if (!gated) {
    if (hasUnsafeDotSegment) {
      return new NextResponse("Bad Request", { status: 400 });
    }
    return NextResponse.next();
  }
  if (HANDLER_GUARDED_API_PREFIXES.some((prefix) => request.nextUrl.pathname.startsWith(prefix))) {
    return NextResponse.next();
  }
  // Allow read-only Desktop mpv subtitle fetches authenticated by Bearer Agent API token
  // (tightly scoped to `/api/subtitles/lsub_<hex>` IDs; handler fail-closed verifies `verifyAgentApiToken`;
  // search routes like `/api/subtitles/assrt` and mutating POST/DELETE stay strictly session-gated).
  if (
    request.method === "GET" &&
    /^\/api\/subtitles\/lsub_[a-f0-9]{16,64}$/i.test(request.nextUrl.pathname) &&
    request.headers.has("authorization")
  ) {
    return NextResponse.next();
  }
  const hasSession = Boolean(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (hasSession) {
    if (hasUnsafeDotSegment) {
      return new NextResponse("Bad Request", { status: 400 });
    }
    return NextResponse.next();
  }
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  // Gate pages; exclude the auth API, the login page, Next internals and assets.
  matcher: ["/((?!api/auth|login|_next/static|_next/image|favicon.ico).*)"],
};
