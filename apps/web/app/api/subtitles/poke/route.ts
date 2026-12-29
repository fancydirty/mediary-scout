import { connection, type NextRequest } from "next/server";
import { readBoundedBodyBytes } from "../../../../lib/bounded-body";
import { isDemoMode } from "../../../../lib/demo-mode";
import { managedFor } from "../../../../lib/sync/v2-access";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function POST(request: NextRequest) {
  await connection();
  const headers = { "Cache-Control": "private, no-store" };
  const deny = () => new Response(null, { status: 403, headers });
  if (isDemoMode() || request.headers.get("content-type")?.split(";")[0] !== "application/json") return deny();
  try {
    const input: unknown = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 128)));
    if (!Array.isArray(input) || input.length !== 3) return deny();
    const service = managedFor(getWorkflowRepository());
    if (!service || !await service.receiveSubtitlePoke(input)) return deny();
    return Response.json({ ok: true }, { headers });
  } catch { return deny(); }
}
