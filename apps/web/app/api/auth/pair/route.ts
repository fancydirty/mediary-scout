import { tailnetPath } from "../../../../lib/tailnet-media";
import { NextResponse, type NextRequest } from "next/server";
import { remoteAccess } from "../../../../lib/remote-access";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE, sessionCookieName } from "../../../../lib/request-boundary";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";

export async function POST(req: NextRequest) {
  const deny = () => NextResponse.json({ error: "这个登录码已失效，请在家里的巡影重新生成。" },
    { status: 403, headers: { "Cache-Control": "no-store" } });
  const origin = req.headers.get("origin");
  const privateEntry = !!tailnetPath(req.headers);
  const secure = !privateEntry || req.headers.get("x-forwarded-proto") !== "http";
  if (!secure && process.env.MEDIA_TRACK_COOKIE_SECURE === "1") return deny();
  if ((!privateEntry && req.headers.get(REMOTE_INGRESS_HEADER) !== REMOTE_INGRESS_VALUE) || !origin ||
      origin !== (secure ? "https://" : "http://") + req.headers.get("host") || !isSameOriginMutation(req) ||
      req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return deny();
  const input = await readBoundedBodyBytes(req, 1024)
    .then(bytes => JSON.parse(new TextDecoder().decode(bytes)) as { code?: unknown }).catch(() => null);
  if (typeof input?.code !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(input.code)) return deny();
  const access = privateEntry ? (await import("../../../../lib/tailnet-access")).tailnetAccess() : remoteAccess();
  const cookie = await access?.pair(input.code, origin, req.headers.get("user-agent") ?? "");
  if (!cookie) return deny();
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(sessionCookieName(req.headers), cookie, {
    httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 30 * 24 * 3600,
  });
  return response;
}
