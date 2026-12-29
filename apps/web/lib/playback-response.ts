import { managedFor, mediaSignal, mediaDenial, wakeProgressSync } from "../lib/sync/v2-access";
import {
  isDriveFileNotFoundError,
  type ConnectedStorage,
  type DriveDownloadLinkCache,
  type VirtualEmbyResult,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  getDownloadLinkCache, getVirtualEmbyCatalogCache, resolveCachedDriveDownloadLink, streamProxiedDownload,
} from "./virtual-emby-proxy";

export const MAX_PROXY_FAILOVER_ATTEMPTS = 6;

/** Shared uncached second-chance confirmation for `DriveFileNotFoundError`.
 *  Returns `true` ONLY on a second authoritative missing-file verdict; returns
 *  `false` when a fresh download link succeeded (now warm in `cache`); rethrows
 *  transient/upstream errors so callers never delete inventory on uncertainty. */
export async function confirmDriveFileMissing(input: {
  storage: ConnectedStorage;
  fileId: string;
  userAgent?: string | undefined;
  cache: DriveDownloadLinkCache;
  signal?: AbortSignal | undefined;
  repository: WorkflowRepository;
}): Promise<boolean> {
  input.cache.invalidateFile(input.storage.id, input.fileId);
  try {
    await resolveCachedDriveDownloadLink({
      storage: input.storage,
      fileId: input.fileId,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      cache: input.cache,
      ...(input.signal ? { signal: input.signal } : {}),
      repository: input.repository,
    });
    return false;
  } catch (error) {
    if (isDriveFileNotFoundError(error) && error.confirmedAbsent && error.provider === input.storage.provider &&
        error.fileId === input.fileId) return true;
    throw error;
  }
}

/** null means this copy is confirmed missing. Retry with that exact file excluded. */
export async function proxyVideoOrRetry(
  request: Request,
  repository: WorkflowRepository,
  result: Extract<VirtualEmbyResult, { kind: "proxy" }>,
  excludeCopyKeys: Set<string>,
  corsHeaders: Record<string, string> = {},
  permitScopeKey?: string,
) {
  const denied = await mediaDenial(repository);
  if (denied) return denied;
  const managed = managedFor(repository);
  const canMutateInventory = !managed?.attached || managed.role === "host";
  const cache = getDownloadLinkCache();
  const catalogCache = getVirtualEmbyCatalogCache();
  const userAgent = request.headers.get("user-agent") ?? undefined;
  const signal = mediaSignal(repository, request.signal);
  const resolveFreshLink = (s: AbortSignal) =>
    resolveCachedDriveDownloadLink({
      repository,
      storage: result.storage,
      fileId: result.fileId,
      ...(userAgent ? { userAgent } : {}),
      cache,
      signal: s,
      ...(permitScopeKey ? { permitScopeKey } : {}),
    });
  const streamOnce = (link: typeof result.link) =>
    streamProxiedDownload({
      ...(permitScopeKey ? { ticket: permitScopeKey, prepare: request.headers.get("x-mediary-prepare") === "1" } : {}),
      ...(managed ? { authority: managed.signal } : {}),
      method: request.method,
      rangeHeader: request.headers.get("range"),
      signal,
      link,
      storageId: result.storage.id,
      provider: result.storage.provider,
      fileId: result.fileId,
      cache,
      corsHeaders,
      resolveFreshLink,
    });
  const upstreamErrorResponse = () =>
    new Response("Upstream media stream unavailable", {
      status: 502,
      headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  try {
    return await streamOnce(result.link);
  } catch (error) {
    if (isDriveFileNotFoundError(error) && error.confirmedAbsent && error.provider === result.storage.provider &&
        error.fileId === result.fileId && !signal.aborted) {
      if (!canMutateInventory) {
        void import("./sync/copy-checks").then(m => m.reportMissingCopy(repository, result)).catch(() => {});
      }
      if (canMutateInventory) {
        let confirmed: boolean;
        try {
          confirmed = await confirmDriveFileMissing({
            storage: result.storage,
            fileId: result.fileId,
            userAgent,
            cache,
            signal,
            repository,
          });
        } catch {
          return upstreamErrorResponse();
        }
        if (!confirmed) {
          try {
            const recovered = await resolveFreshLink(signal);
            return await streamOnce(recovered);
          } catch {
            return upstreamErrorResponse();
          }
        }
        const nowIso = new Date().toISOString();
        let mutated = false;
        if (repository.markEpisodeCopyFileMissing) {
          const res = await repository
            .markEpisodeCopyFileMissing({
              trackedSeasonId: result.trackedSeasonId,
              episodeCode: result.episodeCode,
              storageId: result.storage.id,
              fileId: result.fileId,
              verifiedAt: nowIso,
            })
            .catch(() => false);
          mutated = res !== false;
        } else if (repository.setEpisodeCopyFileStatus) {
          const ok = await repository
            .setEpisodeCopyFileStatus({
              trackedSeasonId: result.trackedSeasonId,
              episodeCode: result.episodeCode,
              storageId: result.storage.id,
              fileStatus: "missing_on_drive",
              verifiedAt: nowIso,
            })
            .then(() => true, () => false);
          mutated = ok;
        }
        if (mutated) {
          catalogCache.invalidate(result.storage.accountId);
          wakeProgressSync(repository, result.storage.accountId);
        }
      }
      excludeCopyKeys.add(`${result.storage.id}::${result.fileId}`);
      return null;
    }
    return upstreamErrorResponse();
  }
}
