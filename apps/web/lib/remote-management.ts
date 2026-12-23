import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "./demo-mode";
import { tailnetAccess } from "./tailnet-access";
import { remoteAccess } from "./remote-access";
import { localControlOrigin } from "./remote-identity";
import { resolveRequestOriginOrNull } from "./request-origin";
import { isSameOriginMutation, readBoundedBodyBytes } from "./subtitle-api-auth";
import { canManageRemoteAccess } from "./sync/access";
import { getWorkflowRepository, hasLoginPassword, requireAuthenticatedAccountId, UnauthenticatedAccountError } from "./workflow-runtime";

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function manageAccess(req: NextRequest, write: boolean, kind: "tailscale" | "opentunnel") {
  await connection();
  if (isDemoMode() || (write && (!isSameOriginMutation(req) || !req.headers.get("origin") ||
      req.headers.get("origin") !== resolveRequestOriginOrNull(req.headers)))) return reply({ error: "不允许此操作。" }, 403);
  try {
    const account = await requireAuthenticatedAccountId();
    if (!await canManageRemoteAccess(account, getWorkflowRepository())) return reply({ error: "请在影院主机上操作。" }, 403);
    const node = kind === "tailscale" ? tailnetAccess() : null;
    const access = kind === "tailscale" ? node : remoteAccess();
    if (!access) return reply({ error: "这台设备不提供远程入口。" }, 404);
    if (write) {
      if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
        return reply({ error: "请求格式不正确。" }, 415);
      const input = await readBoundedBodyBytes(req, 1024)
        .then(bytes => JSON.parse(new TextDecoder().decode(bytes)) as { action?: unknown }).catch(() => null);
      const lan = localControlOrigin(req.headers);
      if (input?.action === "disable") await access.disable();
      else if (input?.action === "enable") {
        if (node) await node.enable(lan, node.status().https);
        else {
          const state = await hasLoginPassword();
          if (state !== true) return reply({ error: state === false ? "请先设置实例访问密码。" : "暂时无法确认密码状态，请重试。" }, state === false ? 409 : 503);
          await access.enable(lan);
        }
      } else if (node && (input?.action === "https" || input?.action === "private-ip")) {
        const state = node.status();
        if (!state.enabled || (input.action === "https" && !state.canHttps))
          return reply({ error: "请先在 Tailscale 管理台允许 HTTPS。" }, 409);
        await node.enable(lan, input.action === "https");
      } else return reply({ error: "操作无效。" }, 400);
    }
    return reply(await access.reconcile());
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) return reply({ error: "请重新解锁。" }, 401);
    return reply({ error: "暂时无法管理远程访问，请检查主机网络与数据目录。" }, 503);
  }
}
