import { reportMissingCopy } from "../../../../../lib/sync/copy-checks";
import { managedFor, mediaDenial, mediaSignal, wakeProgressSync } from "../../../../../lib/sync/v2-access";
import { connection, type NextRequest } from "next/server";
import { decodeEmbyMediaSourceId, encodeEmbyMediaSourceId, isDriveFileNotFoundError, resolveScopedPlayback } from "@media-track/workflow";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { resolveIsDesktop } from "../../../../../lib/playback-mode";
import { confirmDriveFileMissing, MAX_PROXY_FAILOVER_ATTEMPTS, proxyVideoOrRetry } from "../../../../../lib/playback-response";
import { getDownloadLinkCache, getVirtualEmbyCatalogCache, resolveCachedDriveDownloadLink } from "../../../../../lib/virtual-emby-proxy";
import { getWorkflowRepository, isRemoteRequest } from "../../../../../lib/workflow-runtime";

const noStore = { "Cache-Control": "no-store" };

/** Electron's server binds only to 127.0.0.1 on an ephemeral port. mpv receives a
 * short-lived ticket scoped to this file's episode, never an account credential. */
export async function GET(request: NextRequest, context: { params: Promise<{ itemId: string }> }) {
  await connection();
  if (!resolveIsDesktop() || isDemoMode() || isRemoteRequest(request.headers) ||
      !/^127\.0\.0\.1:\d+$/.test(request.headers.get("host") ?? "")) {
    return new Response(null, { status: 404, headers: noStore });
  }

  const { itemId } = await context.params;
  const query = request.nextUrl.searchParams;
  const mediaSourceId = query.get("MediaSourceId") ?? undefined;
  const strict = query.get("strictSource") === "1";
  const target = strict && mediaSourceId && mediaSourceId.length <= 1027 ? decodeEmbyMediaSourceId(mediaSourceId) : null;
  if (strict && (!target?.storageId || !target.fileId || encodeEmbyMediaSourceId(target.storageId, target.fileId) !== mediaSourceId)) {
    return new Response(null, { status: 400, headers: noStore });
  }
  const ticket = query.get("ticket");
  if (!ticket) return new Response(null, { status: 401, headers: noStore });
  const repository = getWorkflowRepository();
  const denial = await mediaDenial(repository);
  if (denial) return denial;
  const service = managedFor(repository);
  const signal = mediaSignal(repository, request.signal);
  const cache = getDownloadLinkCache();
  const excludeCopyKeys = new Set<string>();
  for (let attempt = 0; attempt < MAX_PROXY_FAILOVER_ATTEMPTS; attempt++) {
    // Ordinary streams can fail over. An explicit OSC edition must match the
    // video, subtitles and badge even if another copy is perfectly healthy.
    let targetFailure = 404;
    const metadata: Record<string, string> = {};
    const result = await resolveScopedPlayback({
      ticket, itemId, mediaSourceId, strictSource: strict,
      userAgent: request.headers.get("user-agent") ?? undefined, excludeCopyKeys,
    }, {
      repository, catalogCache: getVirtualEmbyCatalogCache(), allowProxyStreams: true,
      canMutateInventory: !service?.attached || service.role === "host",
      confirmFileMissing: input => confirmDriveFileMissing({ ...input, cache, signal, repository }),
      onInventoryChanged: accountId => wakeProgressSync(repository, accountId),
      onMissingCopy: copy => { void reportMissingCopy(repository, copy).catch(() => {}); },
      resolveDownloadLink: async input => {
        if (target && (input.storage.id !== target.storageId || input.fileId !== target.fileId)) {
          // Not a missing-file verdict. Never invalidate an unrequested copy.
          throw new Error("Different playback edition");
        }
        const link = await resolveCachedDriveDownloadLink({ ...input, cache, signal, repository, permitScopeKey: ticket }).catch(error => {
          targetFailure = isDriveFileNotFoundError(error) && error.confirmedAbsent &&
            error.provider === input.storage.provider && error.fileId === input.fileId ? 404 : 502;
          throw error;
        });
        if (target && request.method === "HEAD" && link.durationSeconds && link.durationSeconds > 0 &&
            Number.isFinite(link.durationSeconds)) metadata["Content-Duration"] = String(link.durationSeconds);
        // A viewer's mpv stays on the revocable loopback stream even on
        // providers that normally hand off with a 302.
        return service?.role === "viewer" || service?.role === "standby" ? { ...link, supportsRedirect: false } : link;
      },
    });
    const refused = await mediaDenial(repository);
    if (refused || signal.aborted) return refused ?? new Response(null, { status: 403, headers: noStore });
    if (result.kind === "json") {
      const status = target && result.status === 502 ? targetFailure : result.status;
      return new Response(null, { status, headers: { ...noStore, ...result.headers } });
    }
    if (result.kind === "redirect") {
      return new Response(null, { status: 302, headers: { ...noStore, ...metadata, Location: result.location } });
    }
    const response = await proxyVideoOrRetry(request, repository, result, excludeCopyKeys, metadata, ticket);
    if (target && (!response || (response.status >= 400 && response.status !== 416))) {
      await response?.body?.cancel().catch(() => {});
      // A provider's CDN can also return 403. Do not turn its transient
      // failure into a revocation of the viewer's entire playback session.
      const revoked = await mediaDenial(repository);
      if (revoked) return revoked;
      if (signal.aborted) return new Response(null, { status: 403, headers: noStore });
      return response === null
        ? new Response(null, { status: 404, headers: { ...noStore, "X-Mediary-Copy": "missing" } })
        : new Response(null, { status: 502, headers: noStore });
    }
    if (response) return response;
  }
  return new Response(null, { status: 404, headers: noStore });
}

export const HEAD = GET;
