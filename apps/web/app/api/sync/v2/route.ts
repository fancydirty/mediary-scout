import { connection, type NextRequest } from "next/server";
import { SYNC_ERROR_CODES, SyncHttpError } from "@media-track/workflow/sync";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { isSameOriginMutation, readBoundedBodyBytes } from "../../../../lib/subtitle-api-auth";
import { CinemaError, managedFor } from "../../../../lib/sync/v2-access";
import { managedAction, type ManagedReply, type ManagedSummary } from "../../../../lib/sync/v2-actions";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

const headers = { "Cache-Control": "private, no-store" };
const denied = (code: string, status: number) => Response.json({ ok: false, code }, { status, headers });

function tvActionView(result: ManagedReply, op: "tv-preview" | "tv-decide"): ManagedSummary & Pick<ManagedReply, "tvPreview" | "tvDecision"> {
  return {
    scope: result.scope,
    revision: result.revision,
    ...(result.detailsRevision && { detailsRevision: result.detailsRevision }),
    surface: result.surface,
    phase: result.phase,
    enabled: result.enabled,
    localLabel: result.localLabel,
    role: result.role,
    access: result.access,
    online: result.online,
    observedAt: result.observedAt,
    serverNow: result.serverNow,
    lastSuccessAt: result.lastSuccessAt,
    passEnd: result.passEnd,
    ...(result.hostExpired !== undefined ? { hostExpired: result.hostExpired } : {}),
    ...(result.purgeAt !== undefined ? { purgeAt: result.purgeAt } : {}),
    ...(result.accountState !== undefined ? { accountState: result.accountState } : {}),
    mayBill: result.mayBill,
    mayRequestOwnDeletion: result.mayRequestOwnDeletion,
    ...(result.legacy !== undefined ? { legacy: result.legacy } : {}),
    ...(result.deletionPending !== undefined ? { deletionPending: result.deletionPending } : {}),
    ...(result.hasCinema !== undefined ? { hasCinema: result.hasCinema } : {}),
    ...(result.hasLocalLibrary !== undefined ? { hasLocalLibrary: result.hasLocalLibrary } : {}),
    ...(result.hasLocalDrives !== undefined ? { hasLocalDrives: result.hasLocalDrives } : {}),
    ...(result.draining !== undefined ? { draining: result.draining } : {}),
    ...(result.needsEmail !== undefined ? { needsEmail: result.needsEmail } : {}),
    ...(result.devices !== undefined ? {
      devices: result.devices.map(d => ({
        slot: d.slot,
        kind: d.kind,
        role: d.role,
        self: d.self,
        lastSeenAt: d.lastSeenAt,
        ...(d.ownerVerified !== undefined ? { ownerVerified: d.ownerVerified } : {}),
        ...(d.displayName && { displayName: d.displayName }),
      })),
    } : {}),
    mayDispatch: result.mayDispatch,
    mayRunCinemaJobs: result.mayRunCinemaJobs,
    epoch: result.epoch,
    ...(result.remoteReleasePending !== undefined ? { remoteReleasePending: result.remoteReleasePending } : {}),
    ...(op === "tv-preview" && result.tvPreview !== undefined ? { tvPreview: result.tvPreview } : {}),
    ...(op === "tv-decide" && result.tvDecision !== undefined ? { tvDecision: result.tvDecision } : {}),
  };
}

async function handle(request?: NextRequest) {
  await connection();
  if (isDemoMode() || ["mobile", "portal"].includes(process.env.MEDIA_TRACK_PLATFORM_KIND ?? "")) return denied("unavailable", 403);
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
    if ((parsed.data.op === "tv-preview" || parsed.data.op === "tv-decide") && !scope) return denied("partition_changed", 409);
    const { reply: result, accepted } = typeof service.actionWithPreparingWait === "function"
      ? await service.actionWithPreparingWait(parsed.data, scope)
      : { reply: await service.action(parsed.data, scope), accepted: false };
    if (parsed.data.op === "tv-preview" || parsed.data.op === "tv-decide") {
      return Response.json({ ok: true, status: tvActionView(result, parsed.data.op) }, { headers });
    }
    const status = await service.accountView(result);
    return Response.json({ ok: true, status }, { headers, status: parsed.data.op === "delete-account" || accepted ? 202 : 200 });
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
