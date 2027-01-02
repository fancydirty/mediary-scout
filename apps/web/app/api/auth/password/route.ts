import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { resolveIsDesktop } from "../../../../lib/playback-mode";
import { canManageRemoteAccess } from "../../../../lib/sync/access";
import { isDemoMode } from "../../../../lib/demo-mode";
import { buildBrowserThrottleKey, recordLoginSuccess } from "../../../../lib/login-throttle";
import { browserLabel } from "../../../../lib/remote-identity";
import {
  browserScope,
  CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE,
  isPublicIngressActive,
  isRemoteRequest,
  PASSWORD_BODY_LIMIT_BYTES,
  TEMPORARY_SESSION_SECONDS,
} from "../../../../lib/request-boundary";
import { verifiedTailnet } from "../../../../lib/tailnet-media";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import {
  currentBrowser, getWorkflowRepository, hasLoginPassword, setSingleUserPassword, clearSingleUserPassword,
  lanAuthRequired, setLanAuth, verifyLoginPassword,
  requireAuthenticatedAccountId, UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";
import { browserCookieError, setBrowserCookie } from "../browser-cookie";

const headers = { "Cache-Control": "private, no-store" };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers });
const currentPassword = z.string().optional();
const passwordChange = z.union([
  z.strictObject({ password: z.string(), currentPassword }),
  z.strictObject({ clear: z.literal(true), currentPassword }),
  z.strictObject({ requireLanAuth: z.boolean(), currentPassword }),
]);

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request) || isDemoMode()) return fail("不允许修改访问密码。", 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return fail("请求必须使用 JSON 格式", 415);
  let raw: unknown;
  try {
    // Rotation can carry two independently valid maximum-length passwords.
    const bytes = await readBoundedBodyBytes(request, 2 * PASSWORD_BODY_LIMIT_BYTES + 256);
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    return fail("请检查请求。", error instanceof BodyTooLargeError ? 413 : 400);
  }
  const parsed = passwordChange.safeParse(raw);
  if (!parsed.success) return fail("请检查请求。", 400);
  const body = parsed.data;
  const toggle = "requireLanAuth" in body;
  const clear = "clear" in body;
  if ("password" in body && Buffer.byteLength(JSON.stringify({ password: body.password })) > PASSWORD_BODY_LIMIT_BYTES) {
    return fail("访问密码过长。", 413);
  }
  const state = await hasLoginPassword();
  if (state === "unknown") return fail("暂时无法确认密码状态，请重试。", 503);
  const isVerifiedTailnet = verifiedTailnet(request.headers);
  const external = isRemoteRequest(request.headers) && !isVerifiedTailnet;
  if (!state && external) return fail("请从本机、局域网或 Tailscale 首次设置访问密码。", 403);
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId(request.headers);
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
  if (clear && isPublicIngressActive(request.headers, { verifiedTailnet: isVerifiedTailnet })) {
    return fail(CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE, 409);
  }
  if (toggle && !state) return fail("请先设置访问密码。", 409);
  if (toggle && process.env.MEDIA_TRACK_REQUIRE_LAN_AUTH?.trim() === "1") return fail("已由环境变量强制开启。", 409);
  if (state && !body.currentPassword) return fail("请输入当前访问密码。", 401);
  try {
    const verified = state && body.currentPassword
      ? await verifyLoginPassword(body.currentPassword, buildBrowserThrottleKey(request.headers, "")) : null;
    if (verified && !verified.ok) return fail(verified.error, 401);
    // Empty expected hash also protects first setup against a concurrent change.
    const expected = verified?.hash ?? "";
    const response = NextResponse.json({ ok: true, passwordSet: !clear }, { headers });
    if (clear) {
      const access = process.env.MEDIA_TRACK_REMOTE_ACCESS === "1"
        ? (await import("../../../../lib/remote-access")).remoteAccess() : null;
      if (access) {
        if (!await access.clearPasswordIfOff(expected)) return fail(CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE, 409);
      } else if (!await clearSingleUserPassword(expected)) return fail("访问密码已改变，请刷新后重试。", 409);
      if (!isVerifiedTailnet) setBrowserCookie(response, request, null);
    } else {
      const scope = browserScope(request.headers);
      const lan = scope?.remoteEntry === "lan";
      const renew = lan && (toggle ? body.requireLanAuth : await lanAuthRequired(true));
      const cookieError = renew && browserCookieError(scope);
      if (cookieError) return fail(cookieError, 409);
      const current = renew && state ? await currentBrowser(request.headers) : null;
      const remember = !current || Date.parse(current.expiresAt) - Date.parse(current.createdAt) > TEMPORARY_SESSION_SECONDS * 1000;
      const browser = renew ? { ...scope, remember, remoteDevice: browserLabel(request.headers.get("user-agent") ?? "") } : undefined;
      const result = toggle
        ? await setLanAuth(body.requireLanAuth, expected, browser)
        : await setSingleUserPassword(body.password, expected, browser);
      if (!result.ok) return fail(result.error, 400);
      if (result.signedCookie && result.expiresAt) {
        setBrowserCookie(response, request, { signedCookie: result.signedCookie, expiresAt: result.expiresAt, remember });
      } else if ((external && !toggle) || (lan && toggle)) setBrowserCookie(response, request, null);
    }
    if (verified) recordLoginSuccess(verified.key);
    return response;
  } catch {
    return fail("暂时无法更新访问设置，请重试。", 503);
  }
}
