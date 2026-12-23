import { connection, NextResponse, type NextRequest } from "next/server";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { isCookieSecure, logoutSession } from "../../../../lib/workflow-runtime";
import { isRemoteRequest, publicScope, sessionCookieName, singleCookie } from "../../../../lib/request-boundary";

export async function POST(request: NextRequest) {
  await connection();
  const headers = { "Cache-Control": "private, no-store" };
  const h = request.headers;
  const scope = publicScope(h);
  if (!isSameOriginMutation(request) || (isRemoteRequest(h) && (!scope || h.get("origin") !== scope.remoteOrigin)))
    return NextResponse.json({ error: "请在当前影院内锁定浏览器。" }, { status: 403, headers });
  let expectedSessionKey: string | undefined;
  if (h.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json") {
    try {
      const raw = await readBoundedBodyBytes(request, 256);
      if (raw.length > 0) {
        const parsed = JSON.parse(new TextDecoder().decode(raw)) as { sessionKey?: unknown } | null;
        if (!parsed || typeof parsed !== "object" ||
            (parsed.sessionKey !== undefined && (typeof parsed.sessionKey !== "string" || !/^[\w-]{43}$/.test(parsed.sessionKey)))) {
          return NextResponse.json({ ok: false }, { status: 400, headers });
        }
        expectedSessionKey = parsed.sessionKey;
      }
    } catch (error) {
      return NextResponse.json({ ok: false }, { status: error instanceof BodyTooLargeError ? 413 : 400, headers });
    }
  }
  const name = sessionCookieName(h);
  const cookie = singleCookie(h);
  if (!cookie && request.cookies.has(name)) return NextResponse.json({ ok: false }, { status: 400, headers });
  let outcome: "logged_out" | "mismatch" | void;
  try {
    outcome = expectedSessionKey !== undefined
      ? await logoutSession(cookie, scope ?? undefined, expectedSessionKey)
      : scope
        ? await logoutSession(cookie, scope)
        : await logoutSession(cookie);
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers });
  }
  if (outcome === "mismatch") {
    return NextResponse.json({ ok: false, mismatch: true }, { status: 409, headers });
  }
  const response = NextResponse.json({ ok: true }, { headers });
  response.cookies.set(name, "", { httpOnly: true, sameSite: "lax", secure: !!scope || isCookieSecure(request), path: "/", maxAge: 0 });
  return response;
}
