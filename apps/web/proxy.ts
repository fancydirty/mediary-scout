import { extractRawRequestPathname, fromCloudflare, hasUnsafeEmbyPathSegment, isRemoteRequest, resolveVirtualEmbyRoute, sessionCookieName } from "./lib/request-boundary";
import { NextResponse, type NextRequest } from "next/server";

/**
 * §7 P1 auth gate (Next 16 "proxy" convention, formerly middleware).
 *
 * 单用户：**凡是经隧道来的远程请求都门禁**，与是否设过密码无关；局域网直通，零摩擦。
 *
 * 远程门禁不再看 `mt_auth_required`。旧规则是 `passwordSet && isRemote`，于是一台
 * 尚未设密码的实例对公网匿名访客完全放行——这与服务端 getCurrentAccountId() 修复后的
 * 判定相矛盾：服务端会返回 acct_unauthenticated 哨兵，而 proxy 却不把人送去 /login，
 * 结果远程站主看到的是一个没有任何出口的空页面。两侧必须同规则：**远程一律要 session**。
 *
 * 未设密码的远程访客因此落到 /login：首设访问密码仅允许在局域网完成，外网访客会
 * 看到「请回到局域网设置访问密码」提示，防止公网匿名者抢先设密接管实例。
 *
 * This does cheap PRESENCE gating for the redirect UX (runs on the Edge runtime,
 * no DB access). The authoritative check — signature + session row + expiry — is
 * server-side in getCurrentAccountId(), which returns a no-data sentinel for an
 * invalid/expired cookie, so reads fail closed even if a stale cookie slips past.
 */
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

export function proxy(request: NextRequest): NextResponse {
  // Retire just this app on a shared connector without taking unrelated routes offline.
  if (process.env.MEDIA_TRACK_RETIRE_CF_WEB === "1" && fromCloudflare(request.headers)) {
    return new NextResponse(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const path = request.nextUrl.pathname;
  if (path === "/login" || path === "/favicon.ico" || path.startsWith("/api/auth/") ||
      path.startsWith("/_next/static/") || path === "/_next/image") return NextResponse.next();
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

  const gated = isRemoteRequest(request.headers);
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
  const hasSession = Boolean(request.cookies.get(sessionCookieName(request.headers))?.value);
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

export const config = { matcher: ["/:path*"] };
