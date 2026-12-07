import { connection, NextResponse } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { getSyncStatusSnapshot } from "../../../../lib/sync";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json({ ok: false, code: "demo_read_only", message: "演示站只读" }, { status: 403, headers });
  }
  try {
    if (!(await resolveCurrentIsOwner())) {
      return NextResponse.json({ ok: false, code: "unauthorized", message: "请先登录" }, { status: 401, headers });
    }
    const status = await getSyncStatusSnapshot(undefined, { probeRemote: true });
    return NextResponse.json({ ok: true, status }, { headers });
  } catch {
    return NextResponse.json({ ok: false, code: "internal_error", message: "无法读取同步状态，请重试。" }, { status: 500, headers });
  }
}
