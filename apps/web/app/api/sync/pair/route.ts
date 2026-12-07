import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { pairMediarySync } from "../../../../lib/sync";

const headers = { "Cache-Control": "no-store" };
const inputSchema = z.object({
  keyOrUri: z.string().max(512).trim().min(1),
  serverUrl: z.string().trim().max(2048).regex(/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i).pipe(z.url()).optional(),
  deviceLabel: z.string().trim().max(128).optional(),
  role: z.enum(["primary", "follower"]).optional(),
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
    const { keyOrUri, serverUrl, deviceLabel, role } = input.data;
    const result = await pairMediarySync({
      keyOrUri,
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(role !== undefined ? { role } : {}),
    });
    if (!result.ok) {
      // A service/parser error could include the supplied secret. Never echo it.
      return NextResponse.json({ ok: false, code: result.code, message: "无法接入同步库，请检查配对信息和同步服务地址。" }, { status: 400, headers });
    }
    return NextResponse.json({ ok: true, status: result.status }, { headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法接入同步库，请重试。" }, { status: 500, headers });
  }
}
