import { connection, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { deviceKey, revokeRemoteBrowsers } from "../../../../lib/remote-identity";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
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
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return denied(415);
  try {
    await requireAuthenticatedAccountId();
    const input = await readBoundedBodyBytes(request, 256)
      .then(bytes => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null);
    if (typeof input?.key !== "string" || !/^[\w-]{43}$/.test(input.key)) return denied(400);
    const current = await currentBrowser(request.headers);
    if (current && input.key === deviceKey(current.id)) return denied(409);
    await revokeRemoteBrowsers(getWorkflowRepository(), { key: input.key });
    return Response.json({ ok: true }, { headers });
  } catch (error) { return denied(error instanceof UnauthenticatedAccountError ? 401 : 503); }
}
