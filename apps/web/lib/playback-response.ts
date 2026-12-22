import { mediaSignal, mediaDenial } from "../lib/sync/v2-access";
import { isDriveFileNotFoundError, type VirtualEmbyResult, type WorkflowRepository } from "@media-track/workflow";
import {
  getDownloadLinkCache, getVirtualEmbyCatalogCache, resolveCachedDriveDownloadLink, streamProxiedDownload,
} from "./virtual-emby-proxy";

export const MAX_PROXY_FAILOVER_ATTEMPTS = 6;

/** null means this copy is confirmed missing. Retry with that exact file excluded. */
export async function proxyVideoOrRetry(
  request: Request,
  repository: WorkflowRepository,
  result: Extract<VirtualEmbyResult, { kind: "proxy" }>,
  excludeCopyKeys: Set<string>,
  corsHeaders: Record<string, string> = {},
) {
  const denied = await mediaDenial(repository);
  if (denied) return denied;
  const cache = getDownloadLinkCache();
  const catalogCache = getVirtualEmbyCatalogCache();
  const userAgent = request.headers.get("user-agent") ?? undefined;
  try {
    return await streamProxiedDownload({
      method: request.method,
      rangeHeader: request.headers.get("range"),
      signal: mediaSignal(repository, request.signal),
      link: result.link,
      storageId: result.storage.id,
      fileId: result.fileId,
      cache,
      corsHeaders,
      resolveFreshLink: (signal) =>
        resolveCachedDriveDownloadLink({
          repository, storage: result.storage,
          fileId: result.fileId,
          ...(userAgent ? { userAgent } : {}),
          cache,
          signal,
        }),
    });
  } catch (error) {
    if (isDriveFileNotFoundError(error)) {
      const nowIso = new Date().toISOString();
      if (repository.markEpisodeCopyFileMissing) {
        await repository
          .markEpisodeCopyFileMissing({
            trackedSeasonId: result.trackedSeasonId,
            episodeCode: result.episodeCode,
            storageId: result.storage.id,
            fileId: result.fileId,
            verifiedAt: nowIso,
          })
          .catch(() => undefined);
      } else {
        await repository
          .setEpisodeCopyFileStatus?.({
            trackedSeasonId: result.trackedSeasonId,
            episodeCode: result.episodeCode,
            storageId: result.storage.id,
            fileStatus: "missing_on_drive",
            verifiedAt: nowIso,
          })
          .catch(() => undefined);
      }
      excludeCopyKeys.add(`${result.storage.id}::${result.fileId}`);
      catalogCache.invalidate(result.storage.accountId);
      return null;
    }
    return new Response("Upstream media stream unavailable", {
      status: 502,
      headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
