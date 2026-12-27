import { mediaDenial, managedFor } from "../lib/sync/v2-access";
/**
 * Zero-buffering HTTP Range proxy + singleton download-link cache for Virtual Emby.
 *
 * Design invariants (verified against live Quark/UC CDNs + peach-study §5):
 *  1. NEVER buffer video bytes in memory (stream chunks directly from upstream reader).
 *  2. Propagate incoming `request.signal` AND downstream body cancellation into an
 *     upstream `AbortController` so seeking or closing the player cancels upstream TCP
 *     downloads immediately and detaches listeners cleanly.
 *  3. Chunk open-ended (`Range: bytes=start-`), no-Range, and large bounded Range
 *     requests into bounded 16 MiB upstream sub-ranges seamlessly stitched into the
 *     exact `200`/`206` byte span requested by the player. Live-verified 2026-11-29:
 *     Quark & UC CDNs (`dl-pc-zb.drive.{quark,uc}.cn`) hard-throttle any single request
 *     spanning >~128 MB (including open-ended `bytes=0-`) to ~100 KB/s even on SVIP,
 *     whereas 16 MiB bounded sub-ranges stream at 7–10 MB/s (70–100× faster).
 *  4. Self-heal on stale signed CDN links / rotated `__puus` cookies: if upstream
 *     answers `403`, `412`, or `404` on the initial request — OR `403`/`412` mid-stream
 *     on a subsequent 16 MiB chunk during a multi-hour movie — cancel its body,
 *     invalidate the link cache, resolve a fresh download link ONCE, and retry (or let
 *     `DriveFileNotFoundError` bubble on initial lookup for tombstoning + failover).
 *  5. Connection-time SSRF enforcement: validate initial URL and every manual redirect
 *     hop via `assertSafeExternalHttpUrl` AND connect through a dedicated non-keepalive
 *     undici Agent using `createGuardedDnsLookup` so DNS rebinding cannot reach private IPs.
 *  6. Isolate active web content: never serve upstream HTML/SVG/JS error pages inline
 *     on the application origin (`nosniff` + `sandbox` CSP + safe media Content-Type).
 */
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import {
  assertSafeExternalHttpUrl,
  buildDriveDownloadCacheKey,
  createGuardedDnsLookup,
  DriveDirectoryTreeCache,
  DriveDownloadLinkCache,
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  VirtualEmbyCatalogCache,
  type ConnectedStorage, type WorkflowRepository,
  type DriveDownloadLink,
  type PackageTreeFile,
} from "@media-track/workflow";
import { createPlaybackExecutorForStorage } from "./workflow-runtime";

const PROXY_CONNECT_TIMEOUT_MS = 25_000;
const SUBTITLE_FETCH_TIMEOUT_MS = 15_000;
const MAX_PROXY_REDIRECT_HOPS = 5;
/** Upper bound per upstream sub-range request (16 MiB). Keeps Quark & UC CDNs in
 *  their unthrottled fast lane (~7–10 MB/s vs ~100 KB/s on open-ended ranges). */
export const DEFAULT_PROXY_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_PAN115_MAX_CONCURRENT_STREAMS = 2;

export function parseStreamConcurrencyLimit(
  rawUrl: string,
  opts?: { provider?: string | undefined; userAgentBound?: boolean | undefined },
): number | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return opts?.provider === "pan115" || opts?.userAgentBound ? DEFAULT_PAN115_MAX_CONCURRENT_STREAMS : null;
  }
  const limits: number[] = [];
  for (const val of url.searchParams.getAll("c")) {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) limits.push(parsed);
  }
  if (limits.length > 0) return Math.min(...limits);
  const host = url.hostname.toLowerCase();
  const is115 =
    opts?.provider === "pan115" ||
    opts?.userAgentBound === true ||
    host.endsWith(".115cdn.net") ||
    host.endsWith(".115cdn.com") ||
    host.endsWith(".anxia.com") ||
    host === "115.com" ||
    host.endsWith(".115.com");
  return is115 ? DEFAULT_PAN115_MAX_CONCURRENT_STREAMS : null;
}

interface ConcurrencyHolder {
  limit: number;
}
interface ConcurrencyWaiter {
  limit: number;
  resolve: (release: () => void) => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}
interface ConcurrencyBucket {
  active: Set<ConcurrencyHolder>;
  waiters: ConcurrencyWaiter[];
}

export class UpstreamConcurrencyLimiter {
  private readonly buckets = new Map<string, ConcurrencyBucket>();

  private effectiveLimit(bucket: ConcurrencyBucket, extraLimit?: number): number {
    let cap = extraLimit ?? Infinity;
    for (const holder of bucket.active) {
      if (holder.limit < cap) cap = holder.limit;
    }
    for (const waiter of bucket.waiters) {
      if (waiter.limit < cap) cap = waiter.limit;
    }
    return cap;
  }

  private createRelease(key: string, bucket: ConcurrencyBucket, holder: ConcurrencyHolder): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      bucket.active.delete(holder);
      this.pump(key, bucket);
    };
  }

  private pump(key: string, bucket: ConcurrencyBucket) {
    while (bucket.waiters.length > 0) {
      const next = bucket.waiters[0]!;
      if (next.signal?.aborted) {
        bucket.waiters.shift();
        if (next.onAbort && next.signal) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        next.reject(next.signal.reason ?? new Error("Playback aborted"));
        continue;
      }
      if (bucket.active.size >= this.effectiveLimit(bucket)) {
        break;
      }
      bucket.waiters.shift();
      if (next.onAbort && next.signal) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      const holder: ConcurrencyHolder = { limit: next.limit };
      bucket.active.add(holder);
      next.resolve(this.createRelease(key, bucket, holder));
    }
    if (bucket.active.size === 0 && bucket.waiters.length === 0) {
      this.buckets.delete(key);
    }
  }

  acquire(key: string, limit: number | null, signal?: AbortSignal): Promise<() => void> {
    if (limit === null || limit <= 0) {
      return Promise.resolve(() => {});
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Playback aborted"));
    }
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { active: new Set(), waiters: [] };
      this.buckets.set(key, bucket);
    }
    if (bucket.waiters.length === 0 && bucket.active.size < this.effectiveLimit(bucket, limit)) {
      const holder: ConcurrencyHolder = { limit };
      bucket.active.add(holder);
      return Promise.resolve(this.createRelease(key, bucket, holder));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: ConcurrencyWaiter = { limit, resolve, reject, signal, onAbort: undefined };
      if (signal) {
        const onAbort = () => {
          const idx = bucket!.waiters.indexOf(waiter);
          if (idx >= 0) bucket!.waiters.splice(idx, 1);
          // Recompute effective limit from remaining holders/waiters and wake eligible callers.
          this.pump(key, bucket!);
          reject(signal.reason ?? new Error("Playback aborted"));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      bucket!.waiters.push(waiter);
    });
  }

  activeCount(key: string): number {
    return this.buckets.get(key)?.active.size ?? 0;
  }
}

const UNSAFE_INLINE_CONTENT_TYPE_RE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/javascript|application\/javascript|application\/ecmascript|text\/xml|application\/xml)\b/i;

const VIRTUAL_EMBY_SUBTITLE_TREE_DEPTH = 3;
const MAX_CONCURRENT_LISTS_PER_STORAGE = 2;
const MAX_CONCURRENT_BUFFERED_SUBTITLES = 4;

const globalForVirtualEmby = globalThis as typeof globalThis & {
  __mediaryDownloadLinkCache?: DriveDownloadLinkCache;
  __mediaryDirectoryTreeCache?: DriveDirectoryTreeCache;
  __mediaryCatalogCache?: VirtualEmbyCatalogCache;
  __mediaryActiveTreeListsByStorage?: Map<string, number>;
  __mediaryActiveBufferedSubtitles?: number;
  __mediaryGuardedProxyAgent?: Agent;
  __mediaryUpstreamConcurrencyLimiter?: UpstreamConcurrencyLimiter;
};

export function getUpstreamConcurrencyLimiter(): UpstreamConcurrencyLimiter {
  if (!globalForVirtualEmby.__mediaryUpstreamConcurrencyLimiter) {
    globalForVirtualEmby.__mediaryUpstreamConcurrencyLimiter = new UpstreamConcurrencyLimiter();
  }
  return globalForVirtualEmby.__mediaryUpstreamConcurrencyLimiter;
}

export function getDownloadLinkCache(): DriveDownloadLinkCache {
  if (!globalForVirtualEmby.__mediaryDownloadLinkCache) {
    globalForVirtualEmby.__mediaryDownloadLinkCache = new DriveDownloadLinkCache();
  }
  return globalForVirtualEmby.__mediaryDownloadLinkCache;
}

export function getDirectoryTreeCache(): DriveDirectoryTreeCache {
  if (!globalForVirtualEmby.__mediaryDirectoryTreeCache) {
    globalForVirtualEmby.__mediaryDirectoryTreeCache = new DriveDirectoryTreeCache();
  }
  return globalForVirtualEmby.__mediaryDirectoryTreeCache;
}

export function getVirtualEmbyCatalogCache(): VirtualEmbyCatalogCache {
  if (!globalForVirtualEmby.__mediaryCatalogCache) {
    globalForVirtualEmby.__mediaryCatalogCache = new VirtualEmbyCatalogCache();
  }
  return globalForVirtualEmby.__mediaryCatalogCache;
}

function getActiveTreeListsByStorage(): Map<string, number> {
  if (!globalForVirtualEmby.__mediaryActiveTreeListsByStorage) {
    globalForVirtualEmby.__mediaryActiveTreeListsByStorage = new Map();
  }
  return globalForVirtualEmby.__mediaryActiveTreeListsByStorage;
}

/** List a cloud drive directory at fixed depth (`VIRTUAL_EMBY_SUBTITLE_TREE_DEPTH = 3`)
 *  through the shared singleflight TTL cache.
 *
 *  `StorageExecutor.listTree` is non-abortable (bounded by each drive client's own HTTP
 *  timeout), so we intentionally hold a per-storage slot (`MAX_CONCURRENT_LISTS_PER_STORAGE = 2`)
 *  until the call settles and shed excess cold misses WITHOUT writing a negative cache entry. */
export async function listCachedDriveDirectoryTree(input: {
  storage: ConnectedStorage;
  directoryId: string;
  cache?: DriveDirectoryTreeCache;
  cacheOnly?: boolean;
  signal?: AbortSignal;
}): Promise<PackageTreeFile[] | null> {
  if (!input.directoryId.trim()) return null;
  const cache = input.cache ?? getDirectoryTreeCache();
  const cached = cache.peek(input.storage.id, input.directoryId);
  if (cached.hit) {
    return cached.files;
  }
  if (input.cacheOnly) {
    return null;
  }
  const activeByStorage = getActiveTreeListsByStorage();
  if (
    !cache.hasInFlight(input.storage.id, input.directoryId) &&
    (activeByStorage.get(input.storage.id) ?? 0) >= MAX_CONCURRENT_LISTS_PER_STORAGE
  ) {
    return null;
  }
  return cache.getOrList(
    input.storage.id,
    input.directoryId,
    async () => {
      activeByStorage.set(input.storage.id, (activeByStorage.get(input.storage.id) ?? 0) + 1);
      try {
        const executor = createPlaybackExecutorForStorage(input.storage);
        return await executor.listTree({
          directoryId: input.directoryId,
          maxDepth: VIRTUAL_EMBY_SUBTITLE_TREE_DEPTH,
        });
      } finally {
        const next = (activeByStorage.get(input.storage.id) ?? 1) - 1;
        if (next <= 0) {
          activeByStorage.delete(input.storage.id);
        } else {
          activeByStorage.set(input.storage.id, next);
        }
      }
    },
    input.signal,
  );
}

function getGuardedProxyAgent(): Agent {
  if (!globalForVirtualEmby.__mediaryGuardedProxyAgent) {
    // Dedicated non-keepalive agent: every upstream media connection passes through
    // `createGuardedDnsLookup`, closing both pooled-socket bypass and DNS-rebinding windows.
    globalForVirtualEmby.__mediaryGuardedProxyAgent = new Agent({
      keepAliveTimeout: 1,
      keepAliveMaxTimeout: 1,
      pipelining: 0,
      connect: {
        lookup: createGuardedDnsLookup("VIRTUAL_EMBY_PROXY"),
      },
    });
  }
  return globalForVirtualEmby.__mediaryGuardedProxyAgent;
}

const permitChecks = new WeakMap<object, { signal: AbortSignal; promise: Promise<unknown> }>();

/** Resolve a drive download link through the shared singleflight TTL cache. */
export async function resolveCachedDriveDownloadLink(input: {
  repository?: WorkflowRepository;
  storage: ConnectedStorage;
  fileId: string;
  userAgent?: string;
  cache?: DriveDownloadLinkCache;
  signal?: AbortSignal;
}): Promise<DriveDownloadLink> {
  const cache = input.cache ?? getDownloadLinkCache();
  const service = managedFor(input.repository);
  const signal = service?.signal;
  if (service?.attached && signal) {
    const existing = permitChecks.get(service);
    let check = existing && existing.signal === signal ? existing.promise : undefined;
    if (!check) {
      check = service.playbackPermit(true).finally(() => {
        if (permitChecks.get(service)?.promise === check) permitChecks.delete(service);
      });
      permitChecks.set(service, { signal, promise: check });
    }
    await check;
  }
  if (input.signal?.aborted || signal?.aborted || await mediaDenial(input.repository)) throw new Error("Playback unavailable");
  const key = buildDriveDownloadCacheKey({
    storageId: input.storage.id,
    provider: input.storage.provider,
    fileId: input.fileId,
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
  });
  const result = await cache.getOrResolve(
    key,
    async (sharedSignal) => {
      const executor = createPlaybackExecutorForStorage(input.storage);
      if (!executor.getDownloadUrl) {
        throw new Error(`Storage provider ${input.storage.provider} does not support direct playback`);
      }
      return executor.getDownloadUrl({
        fileId: input.fileId,
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        signal: sharedSignal,
      });
    },
    signal ? AbortSignal.any(input.signal ? [signal, input.signal] : [signal]) : input.signal,
  );
  if (signal?.aborted || await mediaDenial(input.repository)) throw new Error("Playback unavailable");
  return result;
}

export type ProxyFetchFn = (url: string, init: RequestInit) => Promise<Response>;

async function defaultGuardedProxyFetch(url: string, init: RequestInit): Promise<Response> {
  const dispatcher = getGuardedProxyAgent();
  const res = await undiciFetch(url, {
    ...(init as unknown as UndiciRequestInit),
    dispatcher,
  });
  return res as unknown as Response;
}

type ParsedByteRange =
  | { kind: "none" }
  | { kind: "range"; start: number; end: number | null }
  | { kind: "passthrough" };

function parseSingleByteRange(rangeHeader: string | null): ParsedByteRange {
  const trimmed = rangeHeader?.trim() ?? "";
  if (!trimmed) return { kind: "none" };
  const match = /^bytes=(\d+)-(\d*)$/i.exec(trimmed);
  if (!match) return { kind: "passthrough" };
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (!Number.isSafeInteger(start) || start < 0) {
    return { kind: "passthrough" };
  }
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) {
    return { kind: "passthrough" };
  }
  return { kind: "range", start, end };
}

interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

function parseContentRangeHeader(value: string | null): ParsedContentRange | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

function stripCredentialsOnCrossOrigin(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "cookie" || lower === "authorization" || lower === "proxy-authorization") {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Shared SSRF-guarded upstream GET with manual redirect validation, cross-origin
 * credential stripping, deadline timeout, and parent AbortSignal propagation.
 * Used by both video Range proxy and external subtitle proxy so security invariants
 * never drift between them.
 */
const CANCEL_RELEASE_TIMEOUT_MS = 10_000;

async function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reader.cancel(reason).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CANCEL_RELEASE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function guardedUpstreamGet(input: {
  targetLink: DriveDownloadLink;
  upstreamRange: string | null;
  deadlineMs: number;
  errorPrefix: string;
  timeoutMessage: string;
  fetchImpl: ProxyFetchFn;
  parentSignal?: AbortSignal;
  concurrencyKey?: string;
  provider?: string;
  limiter?: UpstreamConcurrencyLimiter;
}): Promise<{ upstream: Response; controller: AbortController; cleanup: () => void }> {
  const remainingMs = input.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new Error(input.timeoutMessage);
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(input.parentSignal?.reason);
  let cleaned = false;
  let releaseSlot: () => void = () => {};
  const bindSlotRelease = (release: () => void) => {
    releaseSlot = release;
    if (controller.signal.aborted) {
      releaseSlot();
      releaseSlot = () => {};
      throw controller.signal.reason ?? new Error("Playback aborted");
    }
  };
  const releaseHeldSlot = () => {
    releaseSlot();
    releaseSlot = () => {};
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (input.parentSignal) {
      input.parentSignal.removeEventListener("abort", onParentAbort);
    }
    releaseHeldSlot();
  };
  if (input.parentSignal) {
    if (input.parentSignal.aborted) {
      controller.abort(input.parentSignal.reason);
    } else {
      input.parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const connectTimer = setTimeout(() => {
    controller.abort(new Error(input.timeoutMessage));
  }, remainingMs);

  try {
    let headers: Record<string, string> = { ...input.targetLink.headers };
    if (input.upstreamRange) {
      headers["Range"] = input.upstreamRange;
    }
    let currentUrl = assertSafeExternalHttpUrl(input.targetLink.url, input.errorPrefix);
    let currentOrigin = new URL(currentUrl).origin;
    const limiter = input.concurrencyKey ? (input.limiter ?? getUpstreamConcurrencyLimiter()) : undefined;
    let heldLimit: number | null = null;
    if (input.concurrencyKey && limiter) {
      const limit = parseStreamConcurrencyLimit(currentUrl, {
        provider: input.provider,
        userAgentBound: input.targetLink.userAgentBound,
      });
      // Slot is acquired ONLY right before sending upstream HTTP and held until
      // cleanup() runs at response body EOF / cancel / error / abort (never at headers).
      if (limit !== null) {
        heldLimit = limit;
        bindSlotRelease(await limiter.acquire(input.concurrencyKey, limit, controller.signal));
      }
    }
    let upstream: Response | null = null;
    for (let hop = 0; hop <= MAX_PROXY_REDIRECT_HOPS; hop += 1) {
      const res = await input.fetchImpl(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      const isRedirect =
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308;
      if (isRedirect) {
        const location = res.headers.get("location")?.trim();
        await res.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_PROXY_REDIRECT_HOPS) {
          throw new Error(`${input.errorPrefix}: invalid or excessive redirects from upstream CDN`);
        }
        const nextUrl = assertSafeExternalHttpUrl(
          new URL(location, currentUrl).toString(),
          input.errorPrefix,
        );
        const nextOrigin = new URL(nextUrl).origin;
        if (nextOrigin !== currentOrigin) {
          headers = stripCredentialsOnCrossOrigin(headers);
          currentOrigin = nextOrigin;
        }
        if (input.concurrencyKey && limiter) {
          const nextLimit = parseStreamConcurrencyLimit(nextUrl, {
            provider: input.provider,
            userAgentBound: input.targetLink.userAgentBound,
          });
          if (nextLimit !== null && (heldLimit === null || nextLimit < heldLimit)) {
            // Release old hop slot before acquiring the stricter cap to avoid self-deadlock.
            releaseHeldSlot();
            heldLimit = nextLimit;
            bindSlotRelease(await limiter.acquire(input.concurrencyKey, nextLimit, controller.signal));
          }
        }
        currentUrl = nextUrl;
        continue;
      }
      upstream = res;
      break;
    }
    clearTimeout(connectTimer);
    if (!upstream) {
      throw new Error(`${input.errorPrefix}: upstream CDN did not return a terminal response`);
    }
    return { upstream, controller, cleanup };
  } catch (error) {
    clearTimeout(connectTimer);
    cleanup();
    throw error;
  }
}

async function refreshLinkWithBudget(input: {
  cache: DriveDownloadLinkCache;
  storageId: string;
  fileId: string;
  deadlineMs: number;
  timeoutMessage: string;
  abortMessage: string;
  resolveFreshLink: (signal: AbortSignal) => Promise<DriveDownloadLink>;
  parentSignal?: AbortSignal;
}): Promise<DriveDownloadLink> {
  input.cache.invalidateFile(input.storageId, input.fileId);
  const refreshBudgetMs = input.deadlineMs - Date.now();
  if (refreshBudgetMs <= 0) {
    throw new Error(input.timeoutMessage);
  }
  const refreshController = new AbortController();
  const onRefreshParentAbort = () => refreshController.abort(input.parentSignal?.reason);
  if (input.parentSignal) {
    if (input.parentSignal.aborted) {
      refreshController.abort(input.parentSignal.reason);
    } else {
      input.parentSignal.addEventListener("abort", onRefreshParentAbort, { once: true });
    }
  }
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const refreshPromise = input.resolveFreshLink(refreshController.signal);
    // Prevent unhandled rejections if timeout/abort wins the race while the resolver finishes later.
    refreshPromise.catch(() => undefined);
    return await Promise.race([
      refreshPromise,
      new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(refreshController.signal.reason ?? new Error(input.abortMessage));
        if (refreshController.signal.aborted) {
          onAbort();
          return;
        }
        refreshController.signal.addEventListener("abort", onAbort, { once: true });
        refreshTimer = setTimeout(() => {
          refreshController.abort(new Error(input.timeoutMessage));
        }, refreshBudgetMs);
      }),
    ]);
  } finally {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    if (input.parentSignal) {
      input.parentSignal.removeEventListener("abort", onRefreshParentAbort);
    }
  }
}

/** Stream a non-redirectable cloud CDN file (Quark / UC) with bounded sub-range chunking,
 *  mid-stream signed-link refresh, HEAD support, and full Abort/cancel propagation. */
export async function streamProxiedDownload(input: {
  method: string;
  rangeHeader: string | null;
  signal?: AbortSignal;
  link: DriveDownloadLink;
  storageId: string;
  provider?: string;
  fileId: string;
  resolveFreshLink: (signal: AbortSignal) => Promise<DriveDownloadLink>;
  cache?: DriveDownloadLinkCache;
  fetchImpl?: ProxyFetchFn;
  limiter?: UpstreamConcurrencyLimiter;
  corsHeaders?: Record<string, string>;
  /** Override the upstream sub-range chunk size (defaults to 16 MiB). */
  chunkSizeBytes?: number;
}): Promise<Response> {
  const fetchImpl = input.fetchImpl ?? defaultGuardedProxyFetch;
  const cache = input.cache ?? getDownloadLinkCache();
  const isHead = input.method.toUpperCase() === "HEAD";
  const chunkSizeBytes = input.chunkSizeBytes ?? DEFAULT_PROXY_CHUNK_BYTES;
  const concurrencyKey = `${input.storageId}::${input.fileId}`;

  const attemptFetch = (
    targetLink: DriveDownloadLink,
    upstreamRange: string | null,
    deadlineMs: number,
    parentSignal?: AbortSignal,
  ) =>
    guardedUpstreamGet({
      targetLink,
      upstreamRange,
      deadlineMs,
      errorPrefix: "VIRTUAL_EMBY_PROXY",
      timeoutMessage: "Upstream CDN response headers timed out",
      fetchImpl,
      concurrencyKey,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.limiter ? { limiter: input.limiter } : {}),
      ...(parentSignal ? { parentSignal } : {}),
    });

  const refreshDownloadLink = (deadlineMs: number, parentSignal?: AbortSignal) =>
    refreshLinkWithBudget({
      cache,
      storageId: input.storageId,
      fileId: input.fileId,
      deadlineMs,
      timeoutMessage: "Upstream CDN link refresh timed out",
      abortMessage: "Upstream CDN link refresh aborted",
      resolveFreshLink: input.resolveFreshLink,
      ...(parentSignal ? { parentSignal } : {}),
    });

  const fetchWithSelfHeal = async (
    currentLink: DriveDownloadLink,
    upstreamRange: string | null,
    deadlineMs: number,
    retryOn404: boolean,
    parentSignal?: AbortSignal,
  ): Promise<{
    link: DriveDownloadLink;
    upstream: Response;
    controller: AbortController;
    cleanup: () => void;
  }> => {
    let link = currentLink;
    let attempt = await attemptFetch(link, upstreamRange, deadlineMs, parentSignal);
    const status = attempt.upstream.status;
    if (status === 403 || status === 412 || (retryOn404 && status === 404)) {
      await attempt.upstream.body?.cancel().catch(() => undefined);
      attempt.controller.abort();
      attempt.cleanup();
      link = await refreshDownloadLink(deadlineMs, parentSignal);
      attempt = await attemptFetch(link, upstreamRange, deadlineMs, parentSignal);
    }
    return { link, ...attempt };
  };

  const parsedRange = parseSingleByteRange(input.rangeHeader);
  const shouldChunk =
    !isHead &&
    chunkSizeBytes > 0 &&
    ((parsedRange.kind === "range" &&
      (parsedRange.end === null || parsedRange.end - parsedRange.start + 1 > chunkSizeBytes)) ||
      (parsedRange.kind === "none" &&
        input.link.fileSize !== undefined &&
        input.link.fileSize > chunkSizeBytes));

  const clientStart = parsedRange.kind === "range" ? parsedRange.start : 0;
  const clientRequestedEnd = parsedRange.kind === "range" ? parsedRange.end : null;
  let firstChunkEnd: number | null = null;
  let initialUpstreamRange = input.rangeHeader;
  if (shouldChunk) {
    firstChunkEnd = clientStart + chunkSizeBytes - 1;
    if (clientRequestedEnd !== null) {
      firstChunkEnd = Math.min(firstChunkEnd, clientRequestedEnd);
    }
    initialUpstreamRange = `bytes=${clientStart}-${firstChunkEnd}`;
  }

  const startupDeadline = Date.now() + PROXY_CONNECT_TIMEOUT_MS;
  const firstAttempt = await fetchWithSelfHeal(
    input.link,
    initialUpstreamRange,
    startupDeadline,
    true,
    input.signal,
  );
  let activeLink = firstAttempt.link;
  const { upstream, controller, cleanup } = firstAttempt;

  const outHeaders = new Headers(input.corsHeaders);
  outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") ?? "bytes");
  outHeaders.set("Cache-Control", "no-store");
  outHeaders.set("X-Content-Type-Options", "nosniff");
  outHeaders.set("Content-Security-Policy", "sandbox");

  // Never relay upstream error HTML/SVG/JS bodies inline on the application origin.
  if (upstream.status >= 400 && upstream.status !== 416) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    outHeaders.set("Content-Type", "text/plain; charset=utf-8");
    return new Response(isHead ? null : `Upstream media server returned HTTP ${upstream.status}`, {
      status: upstream.status,
      headers: outHeaders,
    });
  }

  const passthroughHeaders = ["content-length", "content-range", "etag", "last-modified"] as const;
  for (const name of passthroughHeaders) {
    const val = upstream.headers.get(name);
    if (val) {
      outHeaders.set(name, val);
    }
  }

  const upstreamContentType = upstream.headers.get("content-type")?.trim() ?? "";
  if (upstreamContentType && !UNSAFE_INLINE_CONTENT_TYPE_RE.test(upstreamContentType)) {
    outHeaders.set("content-type", upstreamContentType);
  } else {
    outHeaders.set("content-type", inferMimeType(activeLink.fileName));
  }

  if (activeLink.fileName && !outHeaders.has("content-disposition")) {
    const encoded = encodeURIComponent(activeLink.fileName);
    outHeaders.set("content-disposition", `inline; filename*=UTF-8''${encoded}`);
  }

  if (isHead || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    // A chunked GET without an upstream body (other than 304/416) is a malformed CDN response.
    if (!isHead && shouldChunk && upstream.status !== 304 && upstream.status !== 416) {
      outHeaders.delete("content-length");
      outHeaders.delete("content-range");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response("Upstream media server returned an empty response body", {
        status: 502,
        headers: outHeaders,
      });
    }
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }
  const initialBody = upstream.body;

  // Multi-chunk streaming path: stitch bounded 16 MiB upstream sub-ranges into the
  // player's exact requested 200 or 206 byte range without buffering chunks in memory.
  if (shouldChunk) {
    // When shouldChunk is true, we sent an explicit bounded sub-range request upstream;
    // a 200 response means the CDN ignored Range and must not be passed through blindly.
    if (upstream.status === 200) {
      await initialBody.cancel().catch(() => undefined);
      controller.abort();
      cleanup();
      outHeaders.delete("content-length");
      outHeaders.delete("content-range");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response("Upstream media server ignored Range request", {
        status: 502,
        headers: outHeaders,
      });
    } else if (upstream.status === 206) {
      const firstContentRange = parseContentRangeHeader(upstream.headers.get("content-range"));
      const expectedFirstEnd =
        firstContentRange && firstChunkEnd !== null
          ? Math.min(firstChunkEnd, firstContentRange.total - 1)
          : null;
      const expectedFirstLen =
        expectedFirstEnd !== null ? expectedFirstEnd - clientStart + 1 : null;
      const firstRawCl = upstream.headers.get("content-length");
      const firstLengthMismatch =
        firstRawCl !== null &&
        (!/^\d+$/.test(firstRawCl.trim()) || Number(firstRawCl.trim()) !== expectedFirstLen);
      if (
        !firstContentRange ||
        firstContentRange.start !== clientStart ||
        expectedFirstEnd === null ||
        firstContentRange.end !== expectedFirstEnd ||
        firstLengthMismatch
      ) {
        await initialBody.cancel().catch(() => undefined);
        controller.abort();
        cleanup();
        outHeaders.delete("content-length");
        outHeaders.delete("content-range");
        outHeaders.set("Content-Type", "text/plain; charset=utf-8");
        return new Response("Upstream media server returned mismatched Content-Range", {
          status: 502,
          headers: outHeaders,
        });
      }

      const totalSize = firstContentRange.total;
      const clientEnd =
        clientRequestedEnd !== null ? Math.min(clientRequestedEnd, totalSize - 1) : totalSize - 1;
      if (clientEnd < clientStart) {
        await initialBody.cancel().catch(() => undefined);
        controller.abort();
        cleanup();
        outHeaders.delete("content-length");
        outHeaders.set("Content-Range", `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers: outHeaders });
      }

      const totalResponseBytes = clientEnd - clientStart + 1;
      const responseStatus = parsedRange.kind === "none" ? 200 : 206;
      outHeaders.set("Content-Length", String(totalResponseBytes));
      if (responseStatus === 206) {
        outHeaders.set("Content-Range", `bytes ${clientStart}-${clientEnd}/${totalSize}`);
      } else {
        outHeaders.delete("Content-Range");
      }

      const expectedEtag = upstream.headers.get("etag")?.trim() || null;

      // Combined abort signal for BOTH the first chunk AND subsequent chunks: aborts
      // immediately on incoming client disconnect (`input.signal`) OR stream `.cancel()`.
      const streamAbort = new AbortController();
      let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = initialBody.getReader();
      let currentController: AbortController | null = controller;
      let currentCleanup: (() => void) | null = cleanup;
      let currentChunkRemaining = Math.min(
        firstContentRange.end - firstContentRange.start + 1,
        totalResponseBytes,
      );
      let nextByte = firstContentRange.start + currentChunkRemaining;
      let cancelled = false;
      let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

      const closeCurrentChunk = async (abortReason?: unknown) => {
        const r = currentReader;
        const c = currentController;
        const fn = currentCleanup;
        currentReader = null;
        currentController = null;
        currentCleanup = null;
        try {
          if (abortReason !== undefined) {
            c?.abort(abortReason);
          }
          if (r) {
            await cancelReaderSafely(r, abortReason);
          }
        } finally {
          fn?.();
        }
      };

      const onRequestAbort = () => {
        if (cancelled) return;
        cancelled = true;
        const reason = input.signal?.reason ?? new Error("Playback aborted");
        streamAbort.abort(reason);
        void closeCurrentChunk(reason);
        const ctrl = streamControllerRef;
        streamControllerRef = null;
        try {
          ctrl?.error(reason);
        } catch {
          // Stream may already be closed or errored.
        }
      };
      if (input.signal?.aborted) {
        const reason = input.signal.reason ?? new Error("Playback aborted");
        await closeCurrentChunk(reason);
        throw reason;
      }
      if (input.signal) {
        input.signal.addEventListener("abort", onRequestAbort, { once: true });
      }
      const releaseStreamAbort = () => {
        if (input.signal) {
          input.signal.removeEventListener("abort", onRequestAbort);
        }
      };

      const openNextChunk = async (): Promise<void> => {
        const chunkStart = nextByte;
        const chunkEnd = Math.min(clientEnd, chunkStart + chunkSizeBytes - 1);
        const chunkRange = `bytes=${chunkStart}-${chunkEnd}`;
        const chunkDeadline = Date.now() + PROXY_CONNECT_TIMEOUT_MS;
        const next = await fetchWithSelfHeal(
          activeLink,
          chunkRange,
          chunkDeadline,
          false,
          streamAbort.signal,
        );
        activeLink = next.link;

        const nextCr =
          next.upstream.status === 206
            ? parseContentRangeHeader(next.upstream.headers.get("content-range"))
            : null;
        const nextEtag = next.upstream.headers.get("etag")?.trim() || null;
        const etagMismatch = expectedEtag !== nextEtag;
        const expectedSpan = chunkEnd - chunkStart + 1;
        const nextRawCl = next.upstream.headers.get("content-length");
        const nextLengthMismatch =
          nextRawCl !== null &&
          (!/^\d+$/.test(nextRawCl.trim()) || Number(nextRawCl.trim()) !== expectedSpan);

        if (
          cancelled ||
          !next.upstream.body ||
          !nextCr ||
          nextCr.start !== chunkStart ||
          nextCr.end !== chunkEnd ||
          nextCr.total !== totalSize ||
          etagMismatch ||
          nextLengthMismatch
        ) {
          await next.upstream.body?.cancel().catch(() => undefined);
          next.controller.abort();
          next.cleanup();
          if (cancelled) return;
          if (etagMismatch) {
            throw new Error("VIRTUAL_EMBY_PROXY: upstream file changed mid-stream (ETag mismatch)");
          }
          throw new Error(
            `VIRTUAL_EMBY_PROXY: unexpected upstream response for sub-range ${chunkRange} (HTTP ${next.upstream.status})`,
          );
        }

        const spanBytes = chunkEnd - chunkStart + 1;
        currentReader = next.upstream.body.getReader();
        currentController = next.controller;
        currentCleanup = next.cleanup;
        currentChunkRemaining = spanBytes;
        nextByte = chunkStart + spanBytes;
      };

      const chunkedStream = new ReadableStream<Uint8Array>({
        start(c) {
          streamControllerRef = c;
          if (cancelled) {
            streamControllerRef = null;
            try {
              c.error(input.signal?.reason ?? new Error("Playback aborted"));
            } catch {
              // Already closed or errored.
            }
          }
        },
        async pull(streamController) {
          try {
            while (true) {
              if (cancelled) return;
              if (!currentReader) {
                if (nextByte > clientEnd) {
                  streamControllerRef = null;
                  releaseStreamAbort();
                  streamController.close();
                  return;
                }
                await openNextChunk();
                if (cancelled) {
                  await closeCurrentChunk("cancelled");
                  return;
                }
              }
              const reader = currentReader!;
              const { done, value } = await reader.read();
              if (done) {
                if (cancelled) return;
                const leftover = currentChunkRemaining;
                if (leftover > 0) {
                  currentController?.abort(new Error("VIRTUAL_EMBY_PROXY: upstream CDN truncated sub-range"));
                }
                currentCleanup?.();
                currentCleanup = null;
                currentReader = null;
                currentController = null;
                if (leftover > 0) {
                  throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN truncated sub-range before Content-Range end");
                }
                if (nextByte > clientEnd) {
                  streamControllerRef = null;
                  releaseStreamAbort();
                  streamController.close();
                  return;
                }
                continue;
              }
              if (!value || value.byteLength === 0) {
                continue;
              }
              if (value.byteLength > currentChunkRemaining) {
                throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN exceeded declared sub-range length");
              }
              currentChunkRemaining -= value.byteLength;
              streamController.enqueue(value);
              return;
            }
          } catch (error) {
            streamControllerRef = null;
            streamAbort.abort(error);
            await closeCurrentChunk(error);
            releaseStreamAbort();
            if (!cancelled) {
              streamController.error(error);
            }
          }
        },
        async cancel(reason) {
          cancelled = true;
          streamControllerRef = null;
          streamAbort.abort(reason);
          await closeCurrentChunk(reason);
          releaseStreamAbort();
        },
      });

      return new Response(chunkedStream, {
        status: responseStatus,
        headers: outHeaders,
      });
    } else if (upstream.status !== 416 && upstream.status !== 304) {
      await initialBody.cancel().catch(() => undefined);
      controller.abort();
      cleanup();
      outHeaders.delete("content-length");
      outHeaders.delete("content-range");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response(`Upstream media server returned unexpected HTTP ${upstream.status}`, {
        status: 502,
        headers: outHeaders,
      });
    }
  }

  if (upstream.status === 304 || upstream.status === 416) {
    await initialBody.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }

  // Standard single-response zero-buffering passthrough stream (small bounded ranges,
  // suffix/multi-ranges, or upstreams returning 200 without Content-Range).
  const reader = initialBody.getReader();
  let closing: Promise<void> | null = null;
  let closed = false;
  let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const finishPassthrough = (abortReason?: unknown): Promise<void> => {
    if (!closing) {
      closed = true;
      if (input.signal) {
        input.signal.removeEventListener("abort", onPassthroughAbort);
      }
      closing = (async () => {
        try {
          if (abortReason !== undefined) {
            controller.abort(abortReason);
          }
          await cancelReaderSafely(reader, abortReason);
        } finally {
          cleanup();
        }
      })();
    }
    return closing;
  };
  const onPassthroughAbort = () => {
    if (closed) return;
    const reason = input.signal?.reason ?? new Error("Playback aborted");
    void finishPassthrough(reason);
    const ctrl = streamControllerRef;
    streamControllerRef = null;
    try {
      ctrl?.error(reason);
    } catch {
      // Stream may already be closed or errored.
    }
  };
  if (input.signal?.aborted) {
    const reason = input.signal.reason ?? new Error("Playback aborted");
    await finishPassthrough(reason);
    throw reason;
  }
  if (input.signal) {
    input.signal.addEventListener("abort", onPassthroughAbort, { once: true });
  }
  const passthrough = new ReadableStream<Uint8Array>({
    start(streamController) {
      streamControllerRef = streamController;
    },
    async pull(streamController) {
      if (closed) return;
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          closed = true;
          streamControllerRef = null;
          if (input.signal) {
            input.signal.removeEventListener("abort", onPassthroughAbort);
          }
          cleanup();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (error) {
        streamControllerRef = null;
        await finishPassthrough(error);
        try {
          streamController.error(error);
        } catch {
          // Stream may already be errored by abort.
        }
      }
    },
    async cancel(reason) {
      streamControllerRef = null;
      await finishPassthrough(reason);
    },
  });

  return new Response(passthrough, {
    status: upstream.status,
    headers: outHeaders,
  });
}

function inferMimeType(fileName?: string): string {
  const lower = (fileName ?? "").toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".ts") || lower.endsWith(".m2ts")) return "video/mp2t";
  if (lower.endsWith(".avi")) return "video/x-msvideo";
  return "video/x-matroska";
}

const ALLOWED_SUBTITLE_CONTENT_TYPES = new Set([
  "text/plain; charset=utf-8",
  "text/x-ssa; charset=utf-8",
  "text/vtt; charset=utf-8",
  "application/octet-stream",
]);

function safeSubtitleContentType(contentType: string): string {
  const normalized = contentType.trim().toLowerCase();
  return ALLOWED_SUBTITLE_CONTENT_TYPES.has(normalized) ? normalized : "application/octet-stream";
}

function detectUtf16Encoding(chunks: readonly Uint8Array[]): "utf-16le" | "utf-16be" | null {
  let b0: number | undefined;
  let b1: number | undefined;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.byteLength; i += 1) {
      if (b0 === undefined) {
        b0 = chunk[i];
      } else {
        b1 = chunk[i];
        break;
      }
    }
    if (b1 !== undefined) break;
  }
  if (b0 === 0xff && b1 === 0xfe) return "utf-16le";
  if (b0 === 0xfe && b1 === 0xff) return "utf-16be";
  return null;
}

/**
 * Fetch and return an external subtitle file from any cloud drive CDN with full
 * connection-time SSRF protection, manual redirect checking, single self-heal on
 * expired signed URLs (`403`/`412`/`404`), and a strict 20 MiB upper size bound.
 */
export async function streamProxiedSubtitle(input: {
  method: string;
  signal?: AbortSignal;
  link: DriveDownloadLink;
  storageId: string;
  provider?: string;
  fileId: string;
  fileName: string;
  isText: boolean;
  contentType: string;
  resolveFreshLink: (signal: AbortSignal) => Promise<DriveDownloadLink>;
  cache?: DriveDownloadLinkCache;
  fetchImpl?: ProxyFetchFn;
  limiter?: UpstreamConcurrencyLimiter;
  corsHeaders?: Record<string, string>;
  cacheControl?: string;
  maxBytes?: number;
}): Promise<Response> {
  const fetchImpl = input.fetchImpl ?? defaultGuardedProxyFetch;
  const cache = input.cache ?? getDownloadLinkCache();
  const isHead = input.method.toUpperCase() === "HEAD";
  const maxBytes = input.maxBytes ?? MAX_VIRTUAL_EMBY_SUBTITLE_BYTES;
  const deadlineMs = Date.now() + SUBTITLE_FETCH_TIMEOUT_MS;
  const concurrencyKey = `${input.storageId}::${input.fileId}`;

  const attemptFetch = (targetLink: DriveDownloadLink) =>
    guardedUpstreamGet({
      targetLink,
      upstreamRange: null,
      deadlineMs,
      errorPrefix: "VIRTUAL_EMBY_SUBTITLE",
      timeoutMessage: "Upstream subtitle download timed out",
      fetchImpl,
      concurrencyKey,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.limiter ? { limiter: input.limiter } : {}),
      ...(input.signal ? { parentSignal: input.signal } : {}),
    });

  let attempt = await attemptFetch(input.link);
  if (attempt.upstream.status === 403 || attempt.upstream.status === 412 || attempt.upstream.status === 404) {
    await attempt.upstream.body?.cancel().catch(() => undefined);
    attempt.controller.abort();
    attempt.cleanup();
    const refreshed = await refreshLinkWithBudget({
      cache,
      storageId: input.storageId,
      fileId: input.fileId,
      deadlineMs,
      timeoutMessage: "Upstream subtitle link refresh timed out",
      abortMessage: "Upstream subtitle link refresh aborted",
      resolveFreshLink: input.resolveFreshLink,
      ...(input.signal ? { parentSignal: input.signal } : {}),
    });
    attempt = await attemptFetch(refreshed);
  }

  const { upstream, controller, cleanup } = attempt;
  const outHeaders = new Headers(input.corsHeaders);
  outHeaders.set("Cache-Control", input.cacheControl ?? "private, max-age=300");
  outHeaders.set("X-Content-Type-Options", "nosniff");
  outHeaders.set("Content-Security-Policy", "sandbox");

  if (upstream.status !== 200) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("Content-Type", "text/plain; charset=utf-8");
    const responseStatus = upstream.status >= 400 ? upstream.status : 502;
    return new Response(isHead ? null : `Upstream subtitle server returned HTTP ${upstream.status}`, {
      status: responseStatus,
      headers: outHeaders,
    });
  }

  const upstreamCt = upstream.headers.get("content-type")?.trim() ?? "";
  if (upstreamCt && UNSAFE_INLINE_CONTENT_TYPE_RE.test(upstreamCt)) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("Content-Type", "text/plain; charset=utf-8");
    return new Response(isHead ? null : "Upstream subtitle server returned unexpected content type", {
      status: 502,
      headers: outHeaders,
    });
  }

  // Undici transparently decompresses gzip/br responses while preserving the compressed
  // Content-Length header; treat encoded responses as unknown-length so decoded bytes are
  // bounded and reported accurately.
  const contentEncoding = upstream.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  const rawCl = upstream.headers.get("content-length")?.trim() ?? "";
  const declaredLen =
    (!contentEncoding || contentEncoding === "identity") && /^\d+$/.test(rawCl) ? Number(rawCl) : null;
  if (declaredLen !== null && declaredLen > maxBytes) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("Content-Type", "text/plain; charset=utf-8");
    return new Response(isHead ? null : "External subtitle exceeds maximum allowed size", {
      status: 502,
      headers: outHeaders,
    });
  }

  outHeaders.set("Content-Type", safeSubtitleContentType(input.contentType));
  outHeaders.set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(input.fileName)}`);

  if (isHead || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    controller.abort();
    cleanup();
    if (!isHead && declaredLen !== null && declaredLen > 0) {
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response("Upstream subtitle server returned an empty response body", {
        status: 502,
        headers: outHeaders,
      });
    }
    // Omit Content-Length on HEAD for text subtitles because UTF-16 BOM files transcode
    // to shorter UTF-8 on GET; binary subtitles (.sup) keep their exact byte length.
    if (declaredLen !== null && !input.isText) {
      outHeaders.set("Content-Length", String(declaredLen));
    }
    return new Response(null, { status: 200, headers: outHeaders });
  }

  // Delivery strategy combining bounded memory AND clean pre-header size enforcement:
  //  1. When upstream provides an unencoded `Content-Length` (<= maxBytes), stream
  //     zero-buffering with O(1) memory while rejecting overflow or early truncation.
  //  2. When upstream omits `Content-Length` (chunked or compressed transfer), incrementally
  //     convert UTF-16 chunks to UTF-8 on the fly while enforcing `maxBytes` on both raw
  //     and output bytes BEFORE sending HTTP 200.
  const reader = upstream.body.getReader();
  let readTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    controller.abort(new Error("Upstream subtitle body read timed out"));
  }, Math.max(1_000, deadlineMs - Date.now()));

  const stopReadTimer = () => {
    if (readTimer !== null) {
      clearTimeout(readTimer);
      readTimer = null;
    }
  };

  // Collect bounded subtitle chunks into a single Blob (avoiding duplicate contiguous buffer copies
  // while guarding peak memory via MAX_CONCURRENT_BUFFERED_SUBTITLES). Used for unknown-length/gzip
  // responses AND UTF-16 BOM transcoding so output size is always verified <= maxBytes before HTTP 200.
  const collectIntoBoundedBlobResponse = async (opts: {
    initialChunks: Uint8Array[];
    initialDone: boolean;
    initialRawTotal: number;
    expectedRawLength: number | null;
    fixedUtf16Encoding: "utf-16le" | "utf-16be" | null;
    detectBom: boolean;
  }): Promise<Response> => {
    const activeBuffered = globalForVirtualEmby.__mediaryActiveBufferedSubtitles ?? 0;
    if (activeBuffered >= MAX_CONCURRENT_BUFFERED_SUBTITLES) {
      stopReadTimer();
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
      controller.abort();
      cleanup();
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response("Too many concurrent subtitle transcode/buffer requests", {
        status: 503,
        headers: outHeaders,
      });
    }
    globalForVirtualEmby.__mediaryActiveBufferedSubtitles = activeBuffered + 1;

    const outParts: BlobPart[] = [];
    let rawTotal = opts.initialRawTotal;
    let outTotal = 0;
    const rawLimit =
      opts.expectedRawLength !== null ? Math.min(maxBytes, opts.expectedRawLength) : maxBytes;
    const bomProbe: Uint8Array[] = [];
    let bomProbeBytes = 0;
    let bomChecked = !opts.detectBom;
    let decoder = opts.fixedUtf16Encoding ? new TextDecoder(opts.fixedUtf16Encoding) : null;
    let encoder = opts.fixedUtf16Encoding ? new TextEncoder() : null;
    let strippedBom = false;

    const pushOut = (chunk: Uint8Array): boolean => {
      if (chunk.byteLength === 0) return true;
      outTotal += chunk.byteLength;
      if (outTotal > maxBytes) return false;
      const part: Uint8Array<ArrayBuffer> =
        chunk.buffer instanceof ArrayBuffer
          ? (chunk as Uint8Array<ArrayBuffer>)
          : Uint8Array.from(chunk);
      outParts.push(part);
      return true;
    };

    const convertAndPush = (chunk: Uint8Array, flush: boolean): boolean => {
      if (!decoder || !encoder) return pushOut(chunk);
      let text = decoder.decode(chunk, { stream: !flush });
      if (!strippedBom) {
        strippedBom = true;
        text = text.replace(/^\uFEFF/, "");
      }
      return text.length > 0 ? pushOut(encoder.encode(text)) : true;
    };

    const rejectWith = async (message: string): Promise<Response> => {
      stopReadTimer();
      await reader.cancel().catch(() => undefined);
      controller.abort();
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("Content-Type", "text/plain; charset=utf-8");
      return new Response(message, { status: 502, headers: outHeaders });
    };

    try {
      for (const chunk of opts.initialChunks) {
        if (!convertAndPush(chunk, false)) {
          return await rejectWith("External subtitle exceeds maximum allowed size");
        }
      }
      if (!opts.initialDone) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          rawTotal += value.byteLength;
          if (rawTotal > rawLimit) {
            return await rejectWith("External subtitle exceeds maximum allowed size");
          }
          if (!bomChecked) {
            bomProbe.push(value);
            bomProbeBytes += value.byteLength;
            if (bomProbeBytes >= 2) {
              bomChecked = true;
              const detected = detectUtf16Encoding(bomProbe);
              if (detected) {
                decoder = new TextDecoder(detected);
                encoder = new TextEncoder();
              }
              for (const probed of bomProbe) {
                if (!convertAndPush(probed, false)) {
                  return await rejectWith("External subtitle exceeds maximum allowed size");
                }
              }
              bomProbe.length = 0;
            }
            continue;
          }
          if (!convertAndPush(value, false)) {
            return await rejectWith("External subtitle exceeds maximum allowed size");
          }
        }
      }
      if (opts.expectedRawLength !== null && rawTotal !== opts.expectedRawLength) {
        return await rejectWith("Upstream subtitle truncated before Content-Length end");
      }
      if (!bomChecked && bomProbe.length > 0) {
        for (const probed of bomProbe) {
          if (!pushOut(probed)) {
            return await rejectWith("External subtitle exceeds maximum allowed size");
          }
        }
      } else if (decoder && encoder) {
        if (!convertAndPush(new Uint8Array(0), true)) {
          return await rejectWith("External subtitle exceeds maximum allowed size");
        }
      }
    } catch (error) {
      controller.abort(error);
      await reader.cancel(error).catch(() => undefined);
      throw error;
    } finally {
      globalForVirtualEmby.__mediaryActiveBufferedSubtitles = Math.max(
        0,
        (globalForVirtualEmby.__mediaryActiveBufferedSubtitles ?? 1) - 1,
      );
      stopReadTimer();
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
      cleanup();
    }

    const blob = new Blob(outParts, { type: safeSubtitleContentType(input.contentType) });
    outParts.length = 0;
    outHeaders.set("Content-Length", String(blob.size));
    return new Response(blob, { status: 200, headers: outHeaders });
  };

  if (declaredLen === null) {
    return collectIntoBoundedBlobResponse({
      initialChunks: [],
      initialDone: false,
      initialRawTotal: 0,
      expectedRawLength: null,
      fixedUtf16Encoding: null,
      detectBom: input.isText,
    });
  }

  // Known unencoded Content-Length (<= maxBytes): peek <= 2 leading bytes for UTF-16 BOM.
  const initialChunks: Uint8Array[] = [];
  let totalRead = 0;
  let initialDone = false;
  const effectiveByteLimit = Math.min(maxBytes, declaredLen);

  try {
    const minPeekBytes = input.isText ? 2 : 1;
    while (totalRead < minPeekBytes) {
      const { done, value } = await reader.read();
      if (done) {
        initialDone = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalRead += value.byteLength;
      if (totalRead > effectiveByteLimit) {
        stopReadTimer();
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        controller.abort();
        cleanup();
        outHeaders.set("Cache-Control", "no-store");
        outHeaders.set("Content-Type", "text/plain; charset=utf-8");
        return new Response("External subtitle exceeds declared size limit", {
          status: 502,
          headers: outHeaders,
        });
      }
      initialChunks.push(value);
    }
  } catch (error) {
    stopReadTimer();
    await reader.cancel(error).catch(() => undefined);
    reader.releaseLock();
    controller.abort(error);
    cleanup();
    throw error;
  }

  if (initialDone && totalRead < declaredLen) {
    stopReadTimer();
    reader.releaseLock();
    controller.abort();
    cleanup();
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Upstream subtitle truncated before Content-Length end", {
      status: 502,
      headers: outHeaders,
    });
  }

  const utf16Encoding = input.isText ? detectUtf16Encoding(initialChunks) : null;
  if (utf16Encoding) {
    // Preflight UTF-16 -> UTF-8 transcoding before returning HTTP 200 so CJK byte
    // expansion exceeding `maxBytes` cleanly yields HTTP 502 instead of a truncated 200.
    return collectIntoBoundedBlobResponse({
      initialChunks,
      initialDone,
      initialRawTotal: totalRead,
      expectedRawLength: declaredLen,
      fixedUtf16Encoding: utf16Encoding,
      detectBom: false,
    });
  }

  // Known Content-Length, no transcoding needed (UTF-8 text & binary `.sup`): pure O(1) passthrough stream.
  outHeaders.set("Content-Length", String(declaredLen));
  let pendingIndex = 0;
  let released = false;
  const finishStream = () => {
    if (released) return;
    released = true;
    stopReadTimer();
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
    cleanup();
  };

  const bodyStream = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        while (pendingIndex < initialChunks.length) {
          const chunk = initialChunks[pendingIndex]!;
          pendingIndex += 1;
          if (chunk.byteLength > 0) {
            streamController.enqueue(chunk);
            return;
          }
        }
        if (initialDone) {
          finishStream();
          streamController.close();
          return;
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            initialDone = true;
            if (totalRead !== declaredLen) {
              const err = new Error("Upstream subtitle truncated before Content-Length end");
              controller.abort(err);
              finishStream();
              streamController.error(err);
              return;
            }
            finishStream();
            streamController.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          totalRead += value.byteLength;
          if (totalRead > effectiveByteLimit) {
            const err = new Error("External subtitle exceeds declared size limit");
            controller.abort(err);
            await reader.cancel(err).catch(() => undefined);
            finishStream();
            streamController.error(err);
            return;
          }
          streamController.enqueue(value);
          return;
        }
      } catch (error) {
        controller.abort(error);
        await reader.cancel(error).catch(() => undefined);
        finishStream();
        streamController.error(error);
      }
    },
    async cancel(reason) {
      controller.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
      finishStream();
    },
  });

  return new Response(bodyStream, {
    status: 200,
    headers: outHeaders,
  });
}
