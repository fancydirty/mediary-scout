import { guardQrCreation } from "../../cloud-family/qrcode-auth";
import { NextResponse } from "next/server";
import { TianyiQrLoginClient } from "@media-track/workflow";

// The returned session carries the STATEFUL login cookie jar (session.cookies)
// harvested from unifyLoginForPC — the browser must round-trip it through
// /status (which returns an UPDATED jar each poll) and finally /confirm.
export async function POST(request: Request): Promise<NextResponse> {
  const denied = await guardQrCreation(request);
  if (denied) return denied;
  try {
    const session = await new TianyiQrLoginClient().getQrSession();
    return NextResponse.json({ ok: true, session });
  } catch {
    return NextResponse.json({ ok: false, error: "无法生成二维码，请稍后再试。" }, { status: 502 });
  }
}
