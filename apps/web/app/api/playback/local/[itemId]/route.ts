import { connection, type NextRequest } from "next/server";
import { resolveScopedPlayback } from "@media-track/workflow";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { resolveIsDesktop } from "../../../../../lib/playback-mode";
import { MAX_PROXY_FAILOVER_ATTEMPTS, proxyVideoOrRetry } from "../../../../../lib/playback-response";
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
  const ticket = query.get("ticket");
  if (!ticket) return new Response(null, { status: 401, headers: noStore });
  const repository = getWorkflowRepository();
  const cache = getDownloadLinkCache();
  const excludeCopyKeys = new Set<string>();
  for (let attempt = 0; attempt < MAX_PROXY_FAILOVER_ATTEMPTS; attempt++) {
    const result = await resolveScopedPlayback({
      ticket, itemId, mediaSourceId: query.get("MediaSourceId") ?? undefined,
      userAgent: request.headers.get("user-agent") ?? undefined, excludeCopyKeys,
    }, {
      repository, catalogCache: getVirtualEmbyCatalogCache(), allowProxyStreams: true,
      resolveDownloadLink: input => resolveCachedDriveDownloadLink({ ...input, cache, signal: request.signal }),
    });
    if (result.kind === "json") return new Response(null, { status: result.status, headers: noStore });
    if (result.kind === "redirect") {
      return new Response(null, { status: 302, headers: { ...noStore, Location: result.location } });
    }
    const response = await proxyVideoOrRetry(request, repository, result, excludeCopyKeys);
    if (response) return response;
  }
  return new Response(null, { status: 404, headers: noStore });
}

export const HEAD = GET;
