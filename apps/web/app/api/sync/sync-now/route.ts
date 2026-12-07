import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { runMediarySyncNow } from "../../../../lib/sync";

const headers = { "Cache-Control": "no-store" };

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
    const result = await runMediarySyncNow();
    const status = result.ok ? 200 : /^(remote_|sync_failed$|not_wired$)/.test(result.code) ? 502 : 400;
    return NextResponse.json(result, { status, headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法立即同步，请重试。" }, { status: 500, headers });
  }
}
