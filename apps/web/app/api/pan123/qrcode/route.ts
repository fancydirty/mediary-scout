import { guardQrCreation } from "../../cloud-family/qrcode-auth";
import { NextResponse } from "next/server";
import { Pan123QrLoginClient } from "@media-track/workflow";

// 123网盘 QR generate. Unlike 天翼 there is NO stateful cookie jar to round-trip:
// the session is just { uniID, qrcodeContent } — /status only needs the uniID
// and /confirm only needs the token the poll returns.
export async function POST(request: Request): Promise<NextResponse> {
  const denied = await guardQrCreation(request);
  if (denied) return denied;
  try {
    const session = await new Pan123QrLoginClient().getQrSession();
    return NextResponse.json({ ok: true, session });
  } catch {
    return NextResponse.json({ ok: false, error: "无法生成二维码，请稍后再试。" }, { status: 502 });
  }
}
