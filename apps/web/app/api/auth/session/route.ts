import { connection, type NextRequest } from "next/server";
import { resolveIsDesktop } from "../../../../lib/playback-mode";
import { canManageRemoteAccess } from "../../../../lib/sync/access";
import { isDemoMode } from "../../../../lib/demo-mode";
import { deviceKey, revokeRemoteBrowsers } from "../../../../lib/remote-identity";
import { BodyTooLargeError, isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { currentBrowser, getWorkflowRepository, requireAuthenticatedAccountId, UnauthenticatedAccountError } from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };
const denied = (status: number) => Response.json({ ok: false }, { status, headers });

export async function GET(request: NextRequest) {
  await connection();
  try {
    const session = await currentBrowser(request.headers);
    return session ? Response.json({ key: deviceKey(session.id) }, { headers }) : denied(401);
  } catch { return denied(503); }
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (isDemoMode() || !isSameOriginMutation(request)) return denied(403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return denied(415);
  try {
    const accountId = await requireAuthenticatedAccountId(request.headers);
    const repo = getWorkflowRepository();
    if (resolveIsDesktop() || !await canManageRemoteAccess(accountId, repo)) return denied(403);
    let input: { key?: unknown } | null;
    try {
      input = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 256)));
    } catch (error) {
      return denied(error instanceof BodyTooLargeError ? 413 : 400);
    }
    if (typeof input?.key !== "string" || !/^[\w-]{43}$/.test(input.key)) return denied(400);
    const current = await currentBrowser(request.headers);
    if (current && input.key === deviceKey(current.id)) return denied(409);
    await revokeRemoteBrowsers(repo, { key: input.key });
    return Response.json({ ok: true }, { headers });
  } catch (error) { return denied(error instanceof UnauthenticatedAccountError ? 401 : 503); }
}
