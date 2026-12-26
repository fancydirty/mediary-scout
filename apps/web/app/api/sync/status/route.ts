import { connection, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { deviceSummary } from "../../../../lib/sync/device-summary";
import { managedFor } from "../../../../lib/sync/v2-access";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest) {
  await connection();
  if (isDemoMode()) return Response.json({ ok: false, code: "unavailable" }, { status: 403, headers });
  try {
    if (!await resolveCurrentIsOwner()) return Response.json({ ok: false, code: "unauthorized" }, { status: 401, headers });
    if (request.nextUrl.search) return Response.json({ ok: false, code: "invalid_input" }, { status: 400, headers });
    const service = managedFor(getWorkflowRepository());
    const scope = request.headers.get("X-Mediary-Join-View");
    if (service && scope !== null) {
      const status = await service.joinStatus(scope);
      if (!status) return Response.json({ ok: false, code: "partition_changed" }, { status: 409, headers });
      return Response.json({ ok: true, status }, { headers });
    }
    if (service) return Response.json({ ok: true, status: deviceSummary(await service.summary()) }, { headers });
  } catch { /* No local errors or partial identities in the response. */ }
  return Response.json({ ok: false, code: "unavailable" }, { status: 503, headers });
}
