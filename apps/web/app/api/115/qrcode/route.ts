import { isDemoMode } from "../../../../lib/demo-mode";
import { NextResponse } from "next/server";
import { Pan115QrLoginClient } from "@media-track/workflow";

export async function POST(): Promise<NextResponse> {
  if (isDemoMode()) return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  try {
    const session = await new Pan115QrLoginClient().getToken();
    return NextResponse.json({ ok: true, session });
  } catch {
    return NextResponse.json({ ok: false, error: "无法生成二维码，请稍后再试。" }, { status: 502 });
  }
}
