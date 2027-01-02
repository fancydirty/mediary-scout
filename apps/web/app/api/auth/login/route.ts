import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { buildBrowserThrottleKey } from "../../../../lib/login-throttle";
import { browserLabel } from "../../../../lib/remote-identity";
import { browserScope, LOGIN_BODY_LIMIT_BYTES } from "../../../../lib/request-boundary";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { hasLoginPassword, lanAuthRequired, loginAccount } from "../../../../lib/workflow-runtime";
import { browserCookieError, setBrowserCookie } from "../browser-cookie";

const headers = { "Cache-Control": "private, no-store" };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers });

export async function POST(request: NextRequest) {
  await connection();
  const h = request.headers;
  const scope = browserScope(h);
  if (isDemoMode() || !scope || !isSameOriginMutation(request) ||
      (scope.remoteEntry !== "lan" && h.get("origin") !== scope.remoteOrigin)) return fail("请从影院的访问地址解锁。", 403);
  if (h.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail("请求必须使用 JSON 格式", 415);
  let body: { password?: unknown; remember?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, LOGIN_BODY_LIMIT_BYTES)));
  } catch (error) {
    return fail("请检查登录信息。", error instanceof BodyTooLargeError ? 413 : 400);
  }
  if (!body || typeof body.password !== "string" || !body.password ||
      body.remember !== undefined && typeof body.remember !== "boolean") return fail("请检查登录信息。", 400);
  const state = await hasLoginPassword();
  if (state === "unknown") return fail("暂时无法确认密码状态，请重试。", 503);
  if (!state) return fail("请先从本机、局域网或 Tailscale 设置实例访问密码。", 403);
  const cookieError = browserCookieError(scope);
  if (cookieError) return fail(cookieError, 409);
  const key = buildBrowserThrottleKey(h, "");
  const agent = h.get("user-agent") ?? "";
  const remember = body.remember === true;
  let result: Awaited<ReturnType<typeof loginAccount>> | null | undefined;
  try {
    if (scope.remoteEntry === "lan" && !await lanAuthRequired(state)) return fail("局域网免密访问已开启。", 403);
    result = scope.remoteEntry === "opentunnel"
      ? await (await import("../../../../lib/remote-access")).remoteAccess()?.login(body.password, key, scope.remoteOrigin, agent, remember)
      : await loginAccount("", body.password, key, { ...scope, remember, remoteDevice: browserLabel(agent) });
  } catch {
    return fail("暂时无法创建登录会话，请重试。", 503);
  }
  if (!result) return fail("远程访问已关闭。", 403);
  if (!result.ok) return fail(result.error, 401);
  const response = NextResponse.json({ ok: true }, { headers });
  setBrowserCookie(response, request, { ...result, remember });
  return response;
}
