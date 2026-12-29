import { connection, type NextRequest } from "next/server";
import { isHostEndpointKind, parseHostEndpoints } from "@media-track/workflow/sync";
import { isDemoMode } from "../../../../lib/demo-mode";
import { readBoundedBodyBytes } from "../../../../lib/bounded-body";
import { localControlOrigin } from "../../../../lib/remote-identity";
import { isSameOriginMutation } from "../../../../lib/request-origin";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { managedFor } from "../../../../lib/sync/v2-access";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };
const denied = (status: number) => new Response(null, { status, headers });

async function handle(req: NextRequest) {
  await connection();
  if (isDemoMode() || ["mobile", "portal"].includes(process.env.MEDIA_TRACK_PLATFORM_KIND ?? "")) return denied(403);
  if (req.method === "POST" && !isSameOriginMutation(req)) return denied(403);
  const scope = req.headers.get("X-Mediary-View");
  if (!scope || !/^[a-f0-9]{32}$/.test(scope) || req.nextUrl.search) return denied(400);
  try {
    if (!await resolveCurrentIsOwner()) return denied(401);
    const service = managedFor(getWorkflowRepository());
    if (!service) return denied(403);
    if (req.method === "POST") {
      const kind = req.headers.get("X-Mediary-Endpoint-Kind");
      if (!isHostEndpointKind(kind) || !await readBoundedBodyBytes(req, 0).then(() => true, () => false)) return denied(400);
      return new Response(null, { status: await service.rememberHostEndpoint(scope, kind) ? 204 : 409, headers });
    }
    const view = await service.hostEndpoints(scope, localControlOrigin(req.headers));
    if (!view) return denied(409);
    return Response.json({ endpoints: parseHostEndpoints(view.endpoints),
      ...(isHostEndpointKind(view.preferred) && { preferred: view.preferred }) }, { headers });
  } catch { return denied(503); }
}

export const GET = handle;
export const POST = handle;
