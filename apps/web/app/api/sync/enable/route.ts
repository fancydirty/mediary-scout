import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { enableMediarySync } from "../../../../lib/sync";

const headers = { "Cache-Control": "no-store" };
const inputSchema = z.object({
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
      .then((bytes) => bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) as unknown : {})
      .catch(() => null);
    const input = inputSchema.safeParse(body);
    if (!input.success) {
      return NextResponse.json({ ok: false, code: "invalid_input", message: "请检查同步服务地址、本机名称和角色。" }, { status: 400, headers });
    }
    const { serverUrl, deviceLabel, role, driveModes } = input.data;
    const result = await enableMediarySync({
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(driveModes !== undefined ? { driveModes } : {}),
    });
    const status = result.ok ? 200 : /^(remote_|sync_failed$|not_wired$)/.test(result.code) ? 502 : 400;
    return NextResponse.json(result, { status, headers });
  } catch {
    // Never log or return exceptions from operations that handle key material.
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法开启同步，请重试。" }, { status: 500, headers });
  }
}
