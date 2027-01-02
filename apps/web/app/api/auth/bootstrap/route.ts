import { connection, NextResponse, type NextRequest } from "next/server";
import { isRemoteRequest, publicScope } from "../../../../lib/request-boundary";
import { verifiedTailnet } from "../../../../lib/tailnet-media";
import { currentBrowser, hasLoginPassword, lanAuthRequired } from "../../../../lib/workflow-runtime";
import { resolveIsDesktop } from "../../../../lib/playback-mode";

export async function GET(request: NextRequest) {
  await connection();
  const bypass = resolveIsDesktop() || verifiedTailnet(request.headers);
  const remote = !bypass && isRemoteRequest(request.headers);
  const scope = remote ? publicScope(request.headers) : null;
  let passwordSet = bypass ? false : await hasLoginPassword();
  let entry = scope?.remoteEntry;
  if (!remote && passwordSet === true) {
    try {
      if (await lanAuthRequired(passwordSet)) entry = "lan";
    } catch { passwordSet = "unknown"; }
  }
  const authenticated = !bypass && passwordSet === true && Boolean(await currentBrowser(request.headers).catch(() => null));
  return NextResponse.json({
    passwordSet,
    remote,
    ...(authenticated ? { authenticated: true } : {}),
    ...(entry ? { entry } : {}),
  }, {
    status: passwordSet === "unknown" ? 503 : 200, headers: { "Cache-Control": "private, no-store" },
  });
}
