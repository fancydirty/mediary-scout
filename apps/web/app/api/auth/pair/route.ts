import { NextResponse, type NextRequest } from "next/server";
import { remoteAccess } from "../../../../lib/remote-access";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE, REMOTE_SESSION_COOKIE } from "../../../../lib/request-boundary";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";

export async function POST(req: NextRequest) {
  const deny = () => NextResponse.json({ error: "这个登录码已失效，请在家里的巡影重新生成。" },
    { status: 403, headers: { "Cache-Control": "no-store" } });
  const origin = req.headers.get("origin");
  if (req.headers.get(REMOTE_INGRESS_HEADER) !== REMOTE_INGRESS_VALUE || !origin ||
      origin !== "https://" + req.headers.get("host") || !isSameOriginMutation(req) ||
      req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return deny();
  const input = await readBoundedBodyBytes(req, 1024)
    .then(bytes => JSON.parse(new TextDecoder().decode(bytes)) as { code?: unknown }).catch(() => null);
  if (typeof input?.code !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(input.code)) return deny();
  const cookie = await remoteAccess()?.pair(input.code, origin, req.headers.get("user-agent") ?? "");
  if (!cookie) return deny();
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(REMOTE_SESSION_COOKIE, cookie, {
    httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 30 * 24 * 3600,
  });
  return response;
}
