import { tailnetPath } from "../../../../lib/tailnet-media";
import { REMOTE_INGRESS_HEADER, sessionCookieName } from "../../../../lib/request-boundary";
import { isDemoMode } from "../../../../lib/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { buildThrottleKey } from "../../../../lib/login-throttle";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import {
  isCookieSecure,
  hasLoginPassword,
  loginAccount,
} from "../../../../lib/workflow-runtime";

const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, seconds

/** Authenticate username+password → set the signed httpOnly session cookie. */
export async function POST(request: NextRequest) {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) return Response.json({ error: "演示站只读" }, { status: 403 });
  // 单用户仅在已设密码后开放登录（未设密码时无密码可验）。
  // hasLoginPassword() 读不出状态时返回 "unknown"，此时放行到 loginAccount——
  // 那里会因为拿不到有效 hash 而失败，不会误发 session。
  if ((await hasLoginPassword()) === false) {
    return NextResponse.json({ error: "这台实例未设置访问密码，无需登录。" }, { status: 404 });
  }
  let body: { username?: unknown; password?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 16 * 1024)));
  } catch (error) {
    return NextResponse.json({ error: "请检查登录信息。" }, { status: error instanceof BodyTooLargeError ? 413 : 400 });
  }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "请检查登录信息。" }, { status: 400 });
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  // 限流身份必须与登录身份一致。单用户模式忽略用户名（永远登录 acct_default），
  // 所以限流也不能按用户名分桶——否则攻击者每次换个用户名就换一个桶，
  // 限流形同虚设而每次仍要付一次 scrypt 的代价。
  const throttleIdentity = "";
  const key = buildThrottleKey(request.headers, throttleIdentity);
  if (tailnetPath(request.headers) && request.headers.get("x-forwarded-proto") === "http" &&
      process.env.MEDIA_TRACK_COOKIE_SECURE === "1") {
    return NextResponse.json({ error: "主机要求 HTTPS，请在局域网启用私网 HTTPS 地址。" }, { status: 403 });
  }
  const gateway = !request.headers.has(REMOTE_INGRESS_HEADER) ? undefined : tailnetPath(request.headers)
    ? (await import("../../../../lib/tailnet-access")).tailnetAccess()
    : (await import("../../../../lib/remote-access")).remoteAccess();
  const result = gateway !== undefined
    ? await gateway?.login(
        password, key, request.headers.get("origin"), request.headers.get("user-agent") ?? "",
      )
    : await loginAccount(username, password, key);
  if (!result) return NextResponse.json({ error: "远程访问已关闭。" }, { status: 403 });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 401 });
  }
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(sessionCookieName(request.headers), result.signedCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: isCookieSecure(request),
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
  return response;
}
