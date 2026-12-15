import { connection, NextResponse, type NextRequest } from "next/server";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { tailnetPath } from "../../../../lib/tailnet-media";
import { getCurrentAccountId } from "../../../../lib/workflow-runtime";

/** Only the requesting viewer's active route. No peer list or administrative state. */
export async function GET(req: NextRequest) {
  await connection();
  const headers = { "Cache-Control": "private, no-store" };
  const path = tailnetPath(req.headers);
  if (!path || (await getCurrentAccountId()) !== DEFAULT_ACCOUNT_ID) {
    return NextResponse.json({ error: "仅供已登录的私网设备使用。" }, { status: 403, headers });
  }
  return NextResponse.json({ path }, { headers });
}
