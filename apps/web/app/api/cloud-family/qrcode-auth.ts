import { NextResponse } from "next/server";
import { isDemoMode } from "../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../lib/request-origin";
import { getCurrentAccountId, UNAUTHENTICATED_ACCOUNT_ID } from "../../../lib/workflow-runtime";

export async function guardQrCreation(request: Request) {
  if (isDemoMode()) return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  if (!isSameOriginMutation(request)) return NextResponse.json({ ok: false, error: "跨站请求被拒绝" }, { status: 403 });
  if (await getCurrentAccountId(request.headers) === UNAUTHENTICATED_ACCOUNT_ID) {
    return NextResponse.json({ ok: false, error: "未登录" }, { status: 401 });
  }
  return null;
}

export async function guardQrRead(request: Request) {
  if (isDemoMode()) return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  if (await getCurrentAccountId(request.headers) === UNAUTHENTICATED_ACCOUNT_ID) {
    return NextResponse.json({ ok: false, error: "未登录" }, { status: 401 });
  }
  return null;
}
