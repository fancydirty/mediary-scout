import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { updateMediarySyncRole } from "../../../../lib/sync";

import { syncHttpStatus } from "../mutation";

const headers = { "Cache-Control": "no-store" };
const inputSchema = z.object({
  role: z.enum(["primary", "follower"]).optional(),
  deviceLabel: z.string().trim().max(128).optional(),
  serverUrl: z.string().trim().max(2048).regex(/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i).pipe(z.url()).optional(),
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
      return NextResponse.json({ ok: false, code: "invalid_input", message: "请检查同步服务地址、本机名称和角色。" }, { status: 400, headers });
    }
    const { role, deviceLabel, serverUrl } = input.data;
    const result = await updateMediarySyncRole({
      ...(role !== undefined ? { role } : {}),
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(serverUrl !== undefined ? { serverUrl } : {}),
    });
    return NextResponse.json(result, { status: syncHttpStatus(result), headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法保存本机同步设置，请重试。" }, { status: 500, headers });
  }
}
