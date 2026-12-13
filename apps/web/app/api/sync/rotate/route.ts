import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { rotateMediarySyncKey } from "../../../../lib/sync";
import { syncHttpStatus } from "../mutation";

const headers = { "Cache-Control": "no-store" };
const inputSchema = z.object({ wipePreviousRemoteVault: z.boolean().optional() });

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
      return NextResponse.json({ ok: false, code: "invalid_input", message: "无效的密钥轮换选项。" }, { status: 400, headers });
    }
    const { wipePreviousRemoteVault } = input.data;
    const result = await rotateMediarySyncKey(wipePreviousRemoteVault === undefined ? {} : { wipePreviousRemoteVault });
    return NextResponse.json(result, { status: syncHttpStatus(result), headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法轮换同步密钥，请重试。" }, { status: 500, headers });
  }
}
