import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { pairMediarySync } from "../../../../lib/sync";

const headers = { "Cache-Control": "no-store" };
const inputSchema = z.object({
  keyOrUri: z.string().max(2500).trim().min(1),
  serverUrl: z.string().trim().max(2048).regex(/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i).pipe(z.url()).optional(),
  deviceLabel: z.string().trim().max(128).optional(),
  role: z.enum(["primary", "follower"]).optional(),
  driveModes: z.record(z.string().min(1).max(256), z.enum(["synced", "local_override"])).optional(),
});

export async function POST(request: NextRequest) {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json({ ok: false, code: "demo_read_only", message: "演示站只读" }, { status: 403, headers });
  }
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ ok: false, code: "cross_origin", message: "跨站写入请求已被拦截" }, { status: 403, headers });
  }
  try {
    if (!(await resolveCurrentIsOwner())) {
      return NextResponse.json({ ok: false, code: "unauthorized", message: "请先登录" }, { status: 401, headers });
    }
    const body = await readBoundedBodyBytes(request, 8192)
      .then((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as unknown)
      .catch(() => null);
    const input = inputSchema.safeParse(body);
    if (!input.success) {
      return NextResponse.json({ ok: false, code: "invalid_input", message: "请检查同步密钥或配对链接、服务地址和本机设置。" }, { status: 400, headers });
    }
    const { keyOrUri, serverUrl, deviceLabel, role, driveModes } = input.data;
    const result = await pairMediarySync({
      keyOrUri,
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(driveModes !== undefined ? { driveModes } : {}),
    });
    if (!result.ok) {
      // Only return fixed copy; never echo an error containing the supplied key.
      const isUpstream = /^(remote_|sync_failed$|not_wired$)/.test(result.code);
      const message = isUpstream ? "暂时无法连接 Mediary Sync 服务器，请稍后重试。"
        : result.code === "vault_not_found" ? "未找到该密钥对应的云端同步库，请确认首台设备已开启同步并完成首次推送。"
        : result.code === "invalid_endpoint" ? "自定义同步服务必须使用公网 HTTPS 地址，除非部署方已明确允许。"
        : "无法接入同步库，请检查配对信息和同步服务地址。";
      return NextResponse.json({ ok: false, code: result.code, message }, { status: isUpstream ? 502 : 400, headers });
    }
    return NextResponse.json({ ok: true, status: result.status }, { headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法接入同步库，请重试。" }, { status: 500, headers });
  }
}
