import { connection, NextResponse, type NextRequest } from "next/server";
import { resolveIsDesktop } from "../../../../lib/playback-mode";
import { canManageRemoteAccess } from "../../../../lib/sync/access";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE,
  isPublicIngressActive,
  isRemoteRequest,
  PASSWORD_BODY_LIMIT_BYTES,
  REMOTE_SESSION_COOKIE,
} from "../../../../lib/request-boundary";
import { verifiedTailnet } from "../../../../lib/tailnet-media";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import {
  getWorkflowRepository, hasLoginPassword, setSingleUserPassword, clearSingleUserPassword,
  requireAuthenticatedAccountId, UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers });

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request) || isDemoMode()) return fail("不允许修改访问密码。", 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return fail("请求必须使用 JSON 格式", 415);
  let body: { password?: unknown; clear?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, PASSWORD_BODY_LIMIT_BYTES)));
  } catch (error) {
    return fail("请检查请求。", error instanceof BodyTooLargeError ? 413 : 400);
  }
  if (!body || typeof body !== "object") return fail("请检查请求。", 400);
  const state = await hasLoginPassword();
  if (state === "unknown") return fail("暂时无法确认密码状态，请重试。", 503);
  const isVerifiedTailnet = verifiedTailnet(request.headers);
  const external = isRemoteRequest(request.headers) && !isVerifiedTailnet;
  if (!state && external) return fail("请从本机、局域网或 Tailscale 首次设置访问密码。", 403);
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) return fail(error.message, 401);
    throw error;
  }
  if (resolveIsDesktop()) return fail("请在影院主机上管理访问密码。", 403);
  let allowed: boolean;
  try {
    allowed = await canManageRemoteAccess(accountId, getWorkflowRepository());
  } catch {
    return fail("暂时无法确认管理权限，请稍后重试。", 503);
  }
  if (!allowed) return fail("请在影院主机上管理访问密码。", 403);
  if (body.clear === true) {
    if (isPublicIngressActive(request.headers, { verifiedTailnet: isVerifiedTailnet })) {
      return fail(CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE, 409);
    }
    const access = process.env.MEDIA_TRACK_REMOTE_ACCESS === "1"
      ? (await import("../../../../lib/remote-access")).remoteAccess() : null;
    if (!access) await clearSingleUserPassword();
    else if (!await access.clearPasswordIfOff()) return fail(CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE, 409);
  } else {
    const password = typeof body.password === "string" ? body.password : "";
    const result = state ? await setSingleUserPassword(password) : await setSingleUserPassword(password, true);
    if (!result.ok) return fail(result.error, 400);
  }
  const response = NextResponse.json({ ok: true, passwordSet: body.clear !== true }, { headers });
  if (external) response.cookies.set(REMOTE_SESSION_COOKIE, "", {
    httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 0,
  });
  return response;
}
