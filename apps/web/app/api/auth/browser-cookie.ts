import type { NextRequest, NextResponse } from "next/server";
import { REMEMBER_SECONDS, sessionCookieName, type BrowserScope } from "../../../lib/request-boundary";
import { isCookieSecure } from "../../../lib/workflow-runtime";

/** Reject incompatible deployments before changing the password or starting a session. */
export function browserCookieError(scope: BrowserScope) {
  if (scope.remoteEntry === "lan" && scope.remoteOrigin.startsWith("http://") && process.env.MEDIA_TRACK_COOKIE_SECURE?.trim() === "1") {
    return "已强制使用安全 Cookie。请通过 HTTPS 访问或取消 MEDIA_TRACK_COOKIE_SECURE=1 后重试。";
  }
  return null;
}

export function setBrowserCookie(response: NextResponse, request: NextRequest,
  session: { signedCookie: string; expiresAt: string; remember: boolean } | null) {
  response.cookies.set(sessionCookieName(request.headers), session?.signedCookie ?? "", {
    httpOnly: true, sameSite: "lax", secure: isCookieSecure(request), path: "/",
    ...(!session ? { maxAge: 0 } : session.remember ? { maxAge: REMEMBER_SECONDS, expires: new Date(session.expiresAt) } : {}),
  });
}
