import { connection, type NextRequest } from "next/server";
import { SyncHttpError } from "@media-track/workflow/sync";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { CinemaError, managedFor } from "../../../../lib/sync/v2-access";
import { managedAction } from "../../../../lib/sync/v2-actions";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };
const denied = (code: string, status: number) => Response.json({ ok: false, code }, { status, headers });

async function handle(request?: NextRequest) {
  await connection();
  if (isDemoMode() || ["mobile", "portal"].includes(process.env.MEDIA_TRACK_PLATFORM_KIND ?? "")) return denied("unavailable", 403);
  if (request && !isSameOriginMutation(request)) return denied("cross_origin", 403);
  try {
    if (!await resolveCurrentIsOwner()) return denied("unauthorized", 401);
    const service = managedFor(getWorkflowRepository());
    if (!service) return denied("unavailable", 503);
    if (!request) return Response.json({ ok: true, status: await service.summary() }, { headers });
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return denied("json_required", 415);
    const body = await readBoundedBodyBytes(request, 8192).then(bytes => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null);
    const parsed = managedAction.safeParse(body);
    if (!parsed.success) return denied("invalid_input", 400);
    const status = await service.action(parsed.data);
    return Response.json({ ok: true, status }, { headers });
  } catch (err) {
    if (err instanceof CinemaError) return denied(err.code, err.status);
    if (err instanceof SyncHttpError) return denied(err.code ?? "sync_failed", err.status);
    // Transport errors carry no entitlement information. Do not forward
    // request bodies, installation proofs, raw grants or upstream messages.
    return denied("sync_unavailable", 503);
  }
}

export async function GET() { return handle(); }
export async function POST(request: NextRequest) { return handle(request); }
