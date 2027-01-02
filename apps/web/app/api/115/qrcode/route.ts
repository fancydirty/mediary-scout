import { guardQrCreation } from "../../cloud-family/qrcode-auth";
import { NextResponse } from "next/server";
import { Pan115QrLoginClient } from "@media-track/workflow";

export async function POST(request: Request): Promise<NextResponse> {
  const denied = await guardQrCreation(request);
  if (denied) return denied;
  try {
    const session = await new Pan115QrLoginClient().getToken();
    return NextResponse.json({ ok: true, session });
  } catch {
    return NextResponse.json({ ok: false, error: "无法生成二维码，请稍后再试。" }, { status: 502 });
  }
}
