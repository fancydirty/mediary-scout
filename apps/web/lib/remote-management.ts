import { connection, NextResponse, type NextRequest } from "next/server";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { tailnetAccess } from "./tailnet-access";
import { remoteAccess } from "./remote-access";
import { localControlOrigin, remoteBrowsers, revokeRemoteBrowsers } from "./remote-identity";
import { isSameOriginMutation, readBoundedBodyBytes } from "./subtitle-api-auth";
import { canManageCinema } from "./sync/access";
import { getWorkflowRepository } from "./workflow-runtime";

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}
export async function manageAccess(req: NextRequest, write: boolean, kind: "tailscale" | "opentunnel") {
  await connection();
  const origin = localControlOrigin(req.headers);
  if (!origin || (write && (!isSameOriginMutation(req) || req.headers.get("origin") !== origin))) {
    return reply({ error: "请在局域网内打开巡影管理远程访问。" }, 403);
  }
  try {
    const privateEntry = kind === "tailscale";
    const node = privateEntry ? tailnetAccess() : null;
    const access = privateEntry ? node : remoteAccess();
    if (!access) return reply({ error: "这台设备不提供远程入口。" }, 404);
    const repo = getWorkflowRepository();
    if (write) {
      if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
        return reply({ error: "请求格式不正确。" }, 415);
      const input = await readBoundedBodyBytes(req, 1024)
        .then((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as { action?: unknown; key?: unknown })
        .catch(() => null);
      if (input?.action === "disable") await access.disable();
      else if (
        (input?.action === "cancel" || input?.action === "revoke") &&
        typeof input.key === "string" &&
        /^[a-zA-Z0-9_-]{43}$/.test(input.key)
      ) {
        if (input.action === "cancel") await access.cancelPairing(input.key);
        else await revokeRemoteBrowsers(repo, input.key, privateEntry);
      } else if (!(await canManageCinema(DEFAULT_ACCOUNT_ID, repo))) {
        return reply({ error: "请在影院主机上操作。" }, 403);
      } else if (input?.action === "enable") {
        const generated = node ? await node.enable(origin, node.status().https) : await access.enable(origin);
        // Never throw away the only copy of a new password on a later DB read.
        if (generated) return reply({ ...access.status(), generated, devices: [] });
      } else if (node && (input?.action === "https" || input?.action === "private-ip")) {
        const state = node.status();
        if (!state.enabled || (input.action === "https" && !state.canHttps)) {
          return reply({ error: "请先在 Tailscale 管理台允许 HTTPS。" }, 409);
        }
        const generated = await node.enable(origin, input.action === "https");
        if (generated) return reply({ ...access.status(), generated, devices: [] });
      } else if (input?.action === "pair") {
        return reply(await access.issuePairing());
      } else return reply({ error: "操作无效。" }, 400);
    }
    const state = await access.reconcile();
    const devices = await remoteBrowsers(repo, privateEntry);
    return reply({ ...state, devices, pairing: access.pairingStatus() });
  } catch {
    return reply({ error: "暂时无法管理远程访问，请检查主机网络与数据目录。" }, 503);
  }
}
