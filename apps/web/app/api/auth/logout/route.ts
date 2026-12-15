import { NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { isCookieSecure, logoutSession } from "../../../../lib/workflow-runtime";
import { sessionCookieName } from "../../../../lib/request-boundary";

/** Destroy the session + clear the cookie. */
export async function POST(request: NextRequest) {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const name = sessionCookieName(request.headers);
  const cookie = request.cookies.get(name)?.value;
  await logoutSession(cookie);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(name, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isCookieSecure(request),
    path: "/",
    maxAge: 0,
  });
  return response;
}
