import { connection, NextResponse, type NextRequest } from "next/server";
import type { ZodType } from "zod";
import { isDemoMode } from "../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../lib/subtitle-api-auth";
import type { SyncActionResult } from "../../../lib/sync-types";

const headers = { "Cache-Control": "no-store" };

export function syncHttpStatus(result: { ok: true } | { ok: false; code: string }): number {
  if (result.ok) return 200;
  if (result.code === "payment_required") return 402;
  if (result.code === "unauthorized") return 401;
  if (["device_limit_reached", "device_evicted", "demo_mode", "host_required"].includes(result.code)) return 403;
  return /^(remote_|sync_failed$|not_wired$)/.test(result.code) ? 502 : 400;
}

export const pairingFailureMessage: Readonly<Record<string, string>> = {
  merge_required: "这台设备已有片库或网盘。请确认合并范围和每个网盘的登录方式。",
  drive_consent_required: "请刷新页面，为每个本机网盘确认登录方式。",
  invalid_key: "无法识别这个邀请码或邀请链接，请重新复制或扫码。",
  vault_not_found: "未找到该邀请码对应的同步组，请确认创建它的设备已完成首次同步。",
  invalid_endpoint: "自定义同步服务必须使用公网 HTTPS 地址，除非部署方已明确允许。",
  device_limit_reached: "同步组已满 5 台设备，请先在其他设备上移除一台后再加入。",
  device_evicted: "这台设备已被移出同步组。",
  payment_required: "这个同步组需要开通订阅后才能继续使用或添加设备。",
  vault_reset: "这个同步组已在其他设备上被清空或更换了密钥，请用新邀请码重新加入。",
  already_enabled: "这台设备已经在同步组中。",
  unauthorized: "同步组未授权，请确认邀请码是否有效。",
  demo_mode: "演示模式不支持修改同步组。",
};

export function syncMutation<T>(schema: ZodType<T>, run: (input: T) => Promise<SyncActionResult>) {
  return async (request: NextRequest) => {
    await connection();
    const error = (status: number, code: string, message: string) => NextResponse.json({ ok: false, code, message }, { status, headers });
    if (isDemoMode()) return error(403, "demo_read_only", "演示站只读");
    if (!isSameOriginMutation(request)) return error(403, "cross_origin", "跨站写入请求已被拦截");
    try {
      if (!await resolveCurrentIsOwner()) return error(401, "unauthorized", "请先登录");
      const body = await readBoundedBodyBytes(request, 8192)
        .then(bytes => bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) as unknown : {})
        .catch(() => null);
      const input = schema.safeParse(body);
      if (!input.success) return error(400, "invalid_input", "请检查同步组操作参数。");
      const result = await run(input.data);
      return NextResponse.json(result, { status: syncHttpStatus(result), headers });
    } catch {
      return error(500, "internal_error", "无法完成同步组操作，请重试。");
    }
  };
}
