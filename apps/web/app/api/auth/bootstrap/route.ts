import { connection, NextResponse, type NextRequest } from "next/server";
import { isRemoteRequest } from "../../../../lib/request-boundary";
import { verifiedTailnet } from "../../../../lib/tailnet-media";
import { hasLoginPassword } from "../../../../lib/workflow-runtime";

export async function GET(request: NextRequest) {
  await connection();
  const passwordSet = await hasLoginPassword();
  const remote = isRemoteRequest(request.headers) && !verifiedTailnet(request.headers);
  return NextResponse.json({ passwordSet, remote }, {
    status: passwordSet === "unknown" ? 503 : 200, headers: { "Cache-Control": "private, no-store" },
  });
}
