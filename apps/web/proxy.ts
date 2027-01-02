import {
  extractRawRequestPathname,
  fromCloudflare,
  hasUnsafeEmbyPathSegment,
  isPublicRequest,
  isRemoteRequest,
  resolveVirtualEmbyRoute,
  singleCookie,
} from "./lib/request-boundary";
import { NextResponse, type NextRequest } from "next/server";

import { verifiedTailnet } from "./lib/tailnet-media";
import { isSameOriginMutation } from "./lib/request-origin";
import { isDemoMode } from "./lib/demo-mode";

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

export async function proxy(request: NextRequest): Promise<NextResponse> {
  // Retire just this app on a shared connector without taking unrelated routes offline.
  if (process.env.MEDIA_TRACK_RETIRE_CF_WEB === "1" && fromCloudflare(request.headers)) {
    return new NextResponse(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const path = request.nextUrl.pathname;
  const action = request.headers.has("next-action");
  const read = request.method === "GET" || request.method === "HEAD";
  // Authenticate the browser and verify the initiating site independently.
  if (action && !read && !isSameOriginMutation(request)) {
    return new NextResponse(null, { status: 403, headers: { "cache-control": "private, no-store" } });
  }
  if (isPublicRequest(request.method, path, action)) {
    return NextResponse.next();
  }
  // Dispatch Virtual Emby routes BEFORE the web session gate so both LAN and remote
  // Emby clients work with or without a `/emby` path prefix. `/emby/[[...path]]/route.ts`
  // enforces `isVirtualEmbyEnabled` (404 when off) and Emby token auth (401 when missing).
  const embyTarget = action ? null : resolveVirtualEmbyRoute(request.nextUrl.pathname, request.url);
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

  const rawPathname = extractRawRequestPathname(request.url);
  const hasUnsafeDotSegment =
    hasUnsafeEmbyPathSegment(request.nextUrl.pathname) ||
    (rawPathname !== null && hasUnsafeEmbyPathSegment(rawPathname));
  if (
    !action && !hasUnsafeDotSegment &&
    (HANDLER_GUARDED_API_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
      (request.method === "GET" && path === "/api/auth/pikpak/callback"))
  ) {
    return NextResponse.next();
  }
  // Allow read-only Desktop mpv subtitle fetches authenticated by Bearer Agent API token
  // (tightly scoped to `/api/subtitles/lsub_<hex>` IDs; handler fail-closed verifies `verifyAgentApiToken`;
  // search routes like `/api/subtitles/assrt` and mutating POST/DELETE stay strictly session-gated).
  if (
    !action && !hasUnsafeDotSegment && request.method === "GET" &&
    /^\/api\/subtitles\/lsub_[a-f0-9]{16,64}$/i.test(request.nextUrl.pathname) &&
    request.headers.has("authorization")
  ) {
    return NextResponse.next();
  }
  try {
    const gated = !isDemoMode() && !verifiedTailnet(request.headers) &&
      (isRemoteRequest(request.headers) || await (await import("./lib/workflow-runtime")).lanAuthRequired());
    if (!gated) return hasUnsafeDotSegment ? new NextResponse("Bad Request", { status: 400 }) : NextResponse.next();
    if (singleCookie(request.headers)) {
      if (hasUnsafeDotSegment) return new NextResponse("Bad Request", { status: 400 });
      const { currentBrowser } = await import("./lib/workflow-runtime");
      if (await currentBrowser(request.headers, gated)) {
        const response = NextResponse.next();
        response.headers.set("cache-control", "private, no-store");
        return response;
      }
    }
  } catch {
    return new NextResponse(null, { status: 503, headers: { "cache-control": "private, no-store" } });
  }
  if (!read || action) return new NextResponse(null, { status: 401, headers: { "cache-control": "private, no-store" } });
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url, { headers: { "cache-control": "private, no-store" } });
}

export const config = { matcher: ["/:path*"] };
