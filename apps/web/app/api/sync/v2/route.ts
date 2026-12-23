import { connection, type NextRequest } from "next/server";
import { SYNC_ERROR_CODES, SyncHttpError } from "@media-track/workflow/sync";
import { tailnetPath } from "../../../../lib/tailnet-media";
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
  if (isDemoMode() || request && tailnetPath(request.headers) || ["mobile", "portal"].includes(process.env.MEDIA_TRACK_PLATFORM_KIND ?? "")) return denied("unavailable", 403);
  if (request && request.method !== "GET" && !isSameOriginMutation(request)) return denied("cross_origin", 403);
  try {
    if (!await resolveCurrentIsOwner()) return denied("unauthorized", 401);
    const service = managedFor(getWorkflowRepository());
    if (!service) return denied("unavailable", 503);
    if (request?.nextUrl.search) return denied("invalid_input", 400);
    if (!request || request.method === "GET") return Response.json({ ok: true, status: await service.accountView() }, { headers });
    const scope = request.headers.get("X-Mediary-View") ?? undefined;
    if (request.method === "DELETE") {
      // Next can expose an empty stream for a browser DELETE. Inspect the
      // bounded bytes instead of using stream presence as a body check.
      if (!await readBoundedBodyBytes(request, 0).then(() => true, () => false)) {
        return denied("invalid_input", 400);
      }
      await service.action({ op: "revoke-quick" }, scope);
      return new Response(null, { status: 204, headers });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return denied("json_required", 415);
    const body = await readBoundedBodyBytes(request, 8192).then(bytes => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null);
    const parsed = managedAction.safeParse(body);
    if (!parsed.success || parsed.data.op === "revoke-quick") return denied("invalid_input", 400);
    const result = await service.action(parsed.data, scope);
    const status = await service.accountView(result);
    return Response.json({ ok: true, status }, { headers, status: parsed.data.op === "delete-account" ? 202 : 200 });
  } catch (err) {
    if (err instanceof CinemaError) return denied(err.code, err.status);
    if (err instanceof SyncHttpError) return denied(err.code ?? "sync_failed", err.status);
    // Instrumentation and route handlers can run in separate Next module
    // graphs. The shared service's error constructor may be a distinct copy.
    if (err instanceof Error && "status" in err && "code" in err && Number.isInteger(err.status) &&
        typeof err.status === "number" && err.status >= 400 && err.status <= 599) {
      if (err.name === "SyncHttpError") return denied(SYNC_ERROR_CODES.find(code => code === err.code) ?? "sync_failed", err.status);
      if (err.name === "CinemaError" && typeof err.code === "string" && /^[a-z_]{1,48}$/.test(err.code)) return denied(err.code, err.status);
    }
    // Transport errors carry no entitlement information. Do not forward
    // request bodies, installation proofs, raw grants or upstream messages.
    return denied("sync_unavailable", 503);
  }
}

export async function GET(request?: NextRequest) { return handle(request); }
export async function POST(request: NextRequest) { return handle(request); }
export async function DELETE(request: NextRequest) { return handle(request); }
