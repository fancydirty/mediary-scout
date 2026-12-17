import { createHmac } from "node:crypto";
import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveIsDesktop } from "../../../../lib/playback-mode";
import { isRemoteRequest } from "../../../../lib/request-boundary";

export { agentSourceSetup as POST } from "../../../../lib/agent-api/source-grant";

// Electron listens on a random loopback port. Authenticate it before the helper
// sends its bearer to that socket, even if a stale discovery file was left behind.
export async function GET(request: NextRequest) {
  await connection();
  const challenge = request.nextUrl.searchParams.get("challenge");
  const key = process.env.MEDIA_TRACK_AGENT_TOKEN;
  const headers = { "Cache-Control": "private, no-store" };
  if (!resolveIsDesktop() || isDemoMode() || isRemoteRequest(request.headers) ||
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(request.headers.get("host") ?? "") ||
      !key || !/^[a-f0-9]{64}$/.test(key) || !challenge || !/^[\w-]{43}$/.test(challenge)) {
    return NextResponse.json({ error: "not found" }, { status: 404, headers });
  }
  const proof = createHmac("sha256", key).update("mediary-desktop-source-v1:" + challenge).digest("base64url");
  return NextResponse.json({ proof }, { headers });
}
