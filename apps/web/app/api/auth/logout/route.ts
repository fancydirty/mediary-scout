import { connection, NextResponse, type NextRequest } from "next/server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { isCookieSecure, logoutSession } from "../../../../lib/workflow-runtime";
import { isRemoteRequest, publicScope, sessionCookieName, singleCookie } from "../../../../lib/request-boundary";

export async function POST(request: NextRequest) {
  await connection();
  const headers = { "Cache-Control": "private, no-store" };
  const h = request.headers;
  const scope = publicScope(h);
  if (!isSameOriginMutation(request) || (isRemoteRequest(h) && (!scope || h.get("origin") !== scope.remoteOrigin)))
    return NextResponse.json({ error: "请在当前影院内锁定浏览器。" }, { status: 403, headers });
  const name = sessionCookieName(h);
  const cookie = singleCookie(h);
  if (!cookie && request.cookies.has(name)) return NextResponse.json({ ok: false }, { status: 400, headers });
  try {
    if (scope) await logoutSession(cookie, scope);
    else await logoutSession(cookie);
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers });
  }
  const response = NextResponse.json({ ok: true }, { headers });
  response.cookies.set(name, "", { httpOnly: true, sameSite: "lax", secure: !!scope || isCookieSecure(request), path: "/", maxAge: 0 });
  return response;
}
