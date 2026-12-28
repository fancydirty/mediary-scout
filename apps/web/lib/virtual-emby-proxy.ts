import { mediaDenial, managedFor } from "../lib/sync/v2-access";
/**
 * HTTP Range proxy + singleton download-link cache for Virtual Emby.
 *
 * Design invariants (verified against live Quark/UC CDNs + peach-study §5):
 *  1. NAS streams directly. Desktop streams the head with a bounded read-ahead window.
 *  2. Propagate incoming `request.signal` AND downstream body cancellation into an
 *     upstream `AbortController` so seeking or closing the player cancels upstream TCP
 *     downloads immediately and detaches listeners cleanly.
 *  3. Chunk open-ended (`Range: bytes=start-`), no-Range, and large bounded Range
 *     requests into bounded upstream sub-ranges seamlessly stitched into the
 *     exact `200`/`206` byte span requested by the player. Live-verified 2026-11-29:
 *     Quark & UC CDNs (`dl-pc-zb.drive.{quark,uc}.cn`) hard-throttle any single request
 *     spanning >~128 MB (including open-ended `bytes=0-`) to ~100 KB/s even on SVIP,
 *     whereas 16 MiB bounded sub-ranges stream at 7–10 MB/s (70–100× faster).
 *  4. Self-heal on stale signed CDN links / rotated `__puus` cookies: if upstream
 *     answers `403`, `412`, or `404` on the initial request — OR `403`/`412` mid-stream
 *     on a subsequent chunk during a multi-hour movie — cancel its body,
 *     invalidate the link cache, resolve a fresh download link ONCE, and retry (or let
 *     `DriveFileNotFoundError` bubble on initial lookup for tombstoning + failover).
 *  5. Connection-time SSRF enforcement: validate initial URL and every manual redirect
 *     hop via `assertSafeExternalHttpUrl` AND connect through a dedicated guarded
 *     undici Agent using `createGuardedDnsLookup` so DNS rebinding cannot reach private IPs.
 *  6. Isolate active web content: never serve upstream HTML/SVG/JS error pages inline
 *     on the application origin (`nosniff` + `sandbox` CSP + safe media Content-Type).
 */
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import {
  assertSafeExternalHttpUrl,
  buildDriveDownloadCacheKey,
  createGuardedDnsLookup,
  DEFAULT_DOWNLOAD_LINK_TTL_MS,
  DriveDirectoryTreeCache,
  DriveDownloadLinkCache,
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  VirtualEmbyCatalogCache,
  type ConnectedStorage, type WorkflowRepository,
  type DriveDownloadLink,
  type PackageTreeFile,
} from "@media-track/workflow";
import { resolveIsDesktop } from "./playback-mode";
import { createPlaybackExecutorForStorage } from "./workflow-runtime";

const PROXY_CONNECT_TIMEOUT_MS = 25_000;
const SUBTITLE_FETCH_TIMEOUT_MS = 15_000;
const MAX_PROXY_REDIRECT_HOPS = 5;
/** Upper bound per upstream sub-range request (16 MiB). Keeps Quark & UC CDNs in
 *  their unthrottled fast lane (~7–10 MB/s vs ~100 KB/s on open-ended ranges). */
export const DEFAULT_PROXY_CHUNK_BYTES = 16 * 1024 * 1024;
const DESKTOP_CHUNK_BYTES = 8 * 1024 * 1024;
const DESKTOP_PROBE_BYTES = 512 * 1024;
const DESKTOP_SMALL_RANGE = 1024 * 1024;
const DESKTOP_MAX_READERS = 3;
const DESKTOP_WINDOW = 8;
const PAN115_WINDOW = 6;
const DESKTOP_START_PREFETCH_BYTES = 64 * 1024;
const DESKTOP_BUFFER_BUDGET = 48 * 1024 * 1024;
const SLOW_GRACE_MS = 2_500;
const SLOW_SAMPLE_MS = 2_000;
const SLOW_BYTES_PER_SECOND = 384 * 1024;
class SlowRangeError extends Error { override name = "SlowRangeError"; }
const DESKTOP_IDLE_MS = 8_000;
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
  private reserved = 0;

  // Shared across overlapping seeks/players. A lack of space suppresses only
  // speculative work, never the next demanded range.
  reserveTail(bytes: number) {
    if (this.reserved + bytes > DESKTOP_BUFFER_BUDGET) return;
    this.reserved += bytes;
    return () => { this.reserved -= bytes; };
  }

  private readonly buckets = new Map<string, ConcurrencyBucket>();
  private readonly holders = new WeakMap<() => void, ConcurrencyHolder>();

  tighten(release: () => void, limit: number) {
    const holder = this.holders.get(release);
    if (holder) holder.limit = Math.min(holder.limit, limit);
  }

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
    const release = () => {
      if (!bucket.active.delete(holder)) return;
      this.holders.delete(release);
      this.pump(key, bucket);
    };
    this.holders.set(release, holder);
    return release;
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
    return Promise.resolve(this.acquireOrQueue(key, limit, signal));
  }

  // Preserve immediate dispatch on a free slot. Only a queued grant needs to yield.
  acquireOrQueue(key: string, limit: number | null, signal?: AbortSignal): (() => void) | Promise<() => void> {
    if (limit === null || limit <= 0) return () => {};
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
      return this.createRelease(key, bucket, holder);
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

// Keep original issue time across cache hits and the viewer's shallow copy.
// A symbol survives object spread but is not sent as a header or serialized.
const issuedAt = Symbol.for("mediary.downloadIssuedAt");
const linkTime = (link: DriveDownloadLink & { [issuedAt]?: number }) => link[issuedAt] ?? Date.now();

const PERMIT_TTL_MS = 15_000;
type PermitCheck = { promise: Promise<unknown>; expires: number };
const permitChecks = new WeakMap<object, { signal: AbortSignal; revision: number | null; tickets: Map<string, PermitCheck> }>();

async function checkPlaybackPermit(service: NonNullable<ReturnType<typeof managedFor>>, ticket = "") {
  const { signal, playbackRevision: revision } = service;
  signal.throwIfAborted();
  let scope = permitChecks.get(service);
  if (scope?.signal !== signal) {
    scope = { signal, revision, tickets: new Map() };
    permitChecks.set(service, scope);
    signal.addEventListener("abort", () => {
      if (permitChecks.get(service)?.signal === signal) permitChecks.delete(service);
    }, { once: true });
  }
  const { tickets } = scope;
  if (revision !== scope.revision) {
    tickets.clear();
    scope.revision = revision;
  }
  const now = performance.now();
  for (const [key, check] of tickets) if (check.expires <= now) tickets.delete(key);
  const prior = tickets.get(ticket);
  if (prior) return prior.promise;
  // Offline or unticketed requests share only the in-flight call. Never
  // reuse a completed decision across Emby requests or across revisions.
  const check = { promise: service.playbackPermit(true), expires: Infinity };
  tickets.set(ticket, check);
  try {
    await check.promise;
    if (ticket && revision !== null && service.playbackRevision === revision && !signal.aborted) {
      check.expires = performance.now() + PERMIT_TTL_MS;
      if (tickets.size > 32) {
        for (const [key, entry] of tickets) {
          if (entry.expires !== Infinity) { tickets.delete(key); break; }
        }
      }
    }
  } finally {
    if (check.expires === Infinity && tickets.get(ticket) === check) tickets.delete(ticket);
  }
}

/** Resolve a drive download link through the shared singleflight TTL cache. */
export async function resolveCachedDriveDownloadLink(input: {
  repository?: WorkflowRepository;
  permitScopeKey?: string;
  storage: ConnectedStorage;
  fileId: string;
  userAgent?: string;
  cache?: DriveDownloadLinkCache;
  signal?: AbortSignal;
}): Promise<DriveDownloadLink> {
  const cache = input.cache ?? getDownloadLinkCache();
  const service = managedFor(input.repository);
  const signal = service?.signal;
  if (service?.attached) await checkPlaybackPermit(service, input.permitScopeKey);
  if (await mediaDenial(input.repository) || input.signal?.aborted || signal?.aborted) throw new Error("Playback unavailable");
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
      const link = await executor.getDownloadUrl({
        fileId: input.fileId,
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        signal: sharedSignal,
      });
      return { ...link, [issuedAt]: Date.now() };
    },
    signal ? AbortSignal.any(input.signal ? [signal, input.signal] : [signal]) : input.signal,
  );
  if (await mediaDenial(input.repository) || input.signal?.aborted || signal?.aborted) throw new Error("Playback unavailable");
  return result;
}

export type ProxyFetchFn = (url: string, init: RequestInit) => Promise<Response>;

async function defaultGuardedProxyFetch(url: string, init: RequestInit, dispatcher = getGuardedProxyAgent()): Promise<Response> {
  const res = await undiciFetch(url, {
    ...(init as unknown as UndiciRequestInit),
    dispatcher,
  });
  return res as unknown as Response;
}

// A transport belongs to one desktop response. Retire the old pool on link
// rotation without interrupting healthy siblings already reading from it.
type Redirect = { url: string; headers: Record<string, string>; expires: number; bytes: number; generation: number };
class DesktopTransport {
  redirect?: Redirect;
  generation = 0;
  private agent?: Agent;
  private readonly draining = new Set<Agent>();
  constructor(private readonly limit: number) {}

  get warm() { return !!this.agent; }

  readonly fetch: ProxyFetchFn = (url, init) => {
    this.agent ??= new Agent({
      connect: { lookup: createGuardedDnsLookup("VIRTUAL_EMBY_PROXY") },
      keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000,
      // Undici sends Connection: close at 0. One outstanding request per socket.
      pipelining: 1, connections: Math.max(4, this.limit + 1),
    });
    return defaultGuardedProxyFetch(url, init, this.agent);
  };

  rotate() {
    this.generation++;
    delete this.redirect;
    const agent = this.agent;
    if (!agent) return;
    delete this.agent;
    this.draining.add(agent);
    void agent.close().catch(() => agent.destroy()).finally(() => this.draining.delete(agent));
  }

  destroy() {
    delete this.redirect;
    void this.agent?.destroy();
    delete this.agent;
    for (const agent of this.draining) void agent.destroy();
    this.draining.clear();
  }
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

// Bound the player's wait, never the slot lifetime. A late cancel settlement
// still releases exactly once, even after the player has moved on.
async function waitForCancellation(pending: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: unknown,
  cleanup: () => void,
) {
  return waitForCancellation(reader.cancel(reason).catch(() => undefined).then(cleanup));
}

async function discardResponse(attempt: Awaited<ReturnType<typeof guardedUpstreamGet>>, reason?: unknown) {
  attempt.controller.abort(reason);
  const body = attempt.upstream.body;
  if (body) return cancelReaderSafely(body.getReader(), reason, attempt.cleanup);
  attempt.cleanup();
  return true;
}

/**
 * Shared SSRF-guarded upstream GET with manual redirect validation, cross-origin
 * credential stripping, deadline timeout, and parent AbortSignal propagation.
 * Used by both video Range proxy and external subtitle proxy so security invariants
 * never drift between them.
 */
async function guardedUpstreamGet(input: {
  targetLink: DriveDownloadLink;
  upstreamRange: string | null;
  deadlineMs: number;
  errorPrefix: string;
  timeoutMessage: string;
  fetchImpl: ProxyFetchFn;
  parentSignal?: AbortSignal;
  concurrencyKey?: string;
  limitForHop?: (limit: number | null) => number | null;
  onSlotWait?: (milliseconds: number) => void;
  onTimeout?: () => void;
  terminalOnly?: boolean;
  cacheGeneration?: number;
  provider?: string;
  limiter?: UpstreamConcurrencyLimiter;
}): Promise<{ upstream: Response; controller: AbortController; cleanup: () => void; terminal?: Redirect }> {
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
  let deadline = input.deadlineMs;
  const armTimer = () => setTimeout(() => {
    controller.abort(new DOMException(input.timeoutMessage, "TimeoutError"));
  }, Math.max(0, deadline - Date.now()));
  let connectTimer = armTimer();
  let pendingClose: Promise<void> | undefined;
  const closeHop = async (res: Response) => {
    if (!res.body) return;
    pendingClose = res.body.cancel().catch(() => undefined);
    if (!(await waitForCancellation(pendingClose))) throw new Error("Upstream redirect cancellation timed out");
    pendingClose = undefined;
  };

  try {
    let headers: Record<string, string> = { ...input.targetLink.headers };
    let currentUrl = assertSafeExternalHttpUrl(input.targetLink.url, input.errorPrefix);
    let currentOrigin = new URL(currentUrl).origin;
    const limiter = input.concurrencyKey ? (input.limiter ?? getUpstreamConcurrencyLimiter()) : undefined;
    const limitForHop = (url: string) => {
      const limit = parseStreamConcurrencyLimit(url, {
        provider: input.provider,
        userAgentBound: input.targetLink.userAgentBound,
      });
      return input.limitForHop ? input.limitForHop(limit) : limit;
    };
    let heldLimit: number | null = null;
    let upstream: Response | null = null;
    let terminal: Redirect | undefined;
    for (let hop = 0; hop <= MAX_PROXY_REDIRECT_HOPS; hop += 1) {
      const limit = limitForHop(currentUrl);
      if (input.concurrencyKey && limiter && limit !== null && (heldLimit === null || limit < heldLimit)) {
        // Register the tighter cap BEFORE releasing the old slot: release pumps
        // waiters synchronously. Only wait for the grant once the old slot is free.
        const queuedAt = Date.now();
        if (input.onSlotWait) clearTimeout(connectTimer);
        const grant = limiter.acquireOrQueue(input.concurrencyKey, limit, controller.signal);
        releaseHeldSlot();
        heldLimit = limit;
        bindSlotRelease(typeof grant === "function" ? grant : await grant);
        if (input.onSlotWait) {
          const waited = Date.now() - queuedAt;
          input.onSlotWait(waited);
          deadline += waited;
          connectTimer = armTimer();
        }
      }
      controller.signal.throwIfAborted();
      const res = await input.fetchImpl(currentUrl, {
        method: "GET",
        headers: input.upstreamRange ? { ...headers, Range: input.upstreamRange } : headers,
        redirect: "manual",
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        await closeHop(res);
        throw controller.signal.reason;
      }
      const isRedirect =
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308;
      if (isRedirect && !input.terminalOnly) {
        let nextUrl: string;
        try {
          const location = res.headers.get("location")?.trim();
          if (!location || hop === MAX_PROXY_REDIRECT_HOPS) {
            throw new Error(`${input.errorPrefix}: invalid or excessive redirects from upstream CDN`);
          }
          nextUrl = assertSafeExternalHttpUrl(new URL(location, currentUrl).toString(), input.errorPrefix);
          // A competing request may release its own slot during body cancellation.
          // Tighten this holder immediately, then reacquire before the next hop.
          const nextLimit = limitForHop(nextUrl);
          if (nextLimit !== null) limiter?.tighten(releaseSlot, nextLimit);
        } finally {
          await closeHop(res);
        }
        const nextOrigin = new URL(nextUrl).origin;
        if (nextOrigin !== currentOrigin) {
          headers = stripCredentialsOnCrossOrigin(headers);
          currentOrigin = nextOrigin;
        }
        currentUrl = nextUrl;
        continue;
      }
      if (hop > 0 && res.status === 206 && input.cacheGeneration !== undefined) {
        const cr = parseContentRangeHeader(res.headers.get("content-range"));
        if (cr) terminal = {
          url: currentUrl, headers, expires: performance.now() + 90_000,
          bytes: cr.end - cr.start + 1, generation: input.cacheGeneration,
        };
      }
      upstream = res;
      break;
    }
    clearTimeout(connectTimer);
    if (!upstream) {
      throw new Error(`${input.errorPrefix}: upstream CDN did not return a terminal response`);
    }
    return { upstream, controller, cleanup, ...(terminal ? { terminal } : {}) };
  } catch (error) {
    clearTimeout(connectTimer);
    if (isUpstreamTimeout(error)) input.onTimeout?.();
    controller.abort(error);
    if (pendingClose) void pendingClose.then(cleanup);
    else cleanup();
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

function upstreamErrorCode(error: unknown) {
  const cause = error instanceof Error ? error.cause ?? error : error;
  return typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";
}

function isUpstreamTimeout(error: unknown): boolean {
  return (error instanceof Error && error.name === "TimeoutError") ||
    ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(upstreamErrorCode(error));
}

function isEdgeTlsFailure(error: unknown) {
  const code = upstreamErrorCode(error);
  return code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || code.startsWith("CERT_") ||
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN"].includes(code);
}

function isEdgeDisconnect(error: unknown) {
  return ["ECONNRESET", "ECONNREFUSED", "EPIPE", "UND_ERR_SOCKET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]
    .includes(upstreamErrorCode(error));
}

/** Stream a non-redirectable cloud CDN file with bounded sub-range chunking,
 *  mid-stream signed-link refresh, HEAD support, and full Abort/cancel propagation. */
type DownloadInput = {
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
  /** Desktop ramps up to 8 MiB, NAS defaults to 16 MiB. */
  chunkSizeBytes?: number;
};

export async function streamProxiedDownload(input: DownloadInput): Promise<Response> {
  const pan115 = input.provider === "pan115" || input.link.userAgentBound === true;
  const limit = pan115 ? DEFAULT_PAN115_MAX_CONCURRENT_STREAMS : DESKTOP_MAX_READERS;
  const transport = resolveIsDesktop() ? new DesktopTransport(limit) : undefined;
  let streaming = false;
  const dispose = () => {
    input.signal?.removeEventListener("abort", dispose);
    transport?.destroy();
  };
  if (transport) input.signal?.addEventListener("abort", dispose, { once: true });
  try {
    return await openDownload(input, transport, limit, () => { streaming = true; }, dispose);
  } finally {
    if (!streaming) dispose();
  }
}

async function openDownload(input: DownloadInput, transport: DesktopTransport | undefined, desktopLimit: number,
  streaming: () => void, dispose: () => void): Promise<Response> {
  const fetchImpl = input.fetchImpl ?? transport?.fetch ?? defaultGuardedProxyFetch;
  const cache = input.cache ?? getDownloadLinkCache();
  const isHead = input.method.toUpperCase() === "HEAD";
  const desktop = !!transport;
  const requestedChunkSize = input.chunkSizeBytes ?? DEFAULT_PROXY_CHUNK_BYTES;
  const chunkSizeBytes = desktop ? Math.min(requestedChunkSize, DESKTOP_CHUNK_BYTES) : requestedChunkSize;
  // Never relax a stricter cap seen on an earlier hop or before link renewal.
  const limiter = input.limiter ?? getUpstreamConcurrencyLimiter();
  const desktopWindow = desktopLimit === DEFAULT_PAN115_MAX_CONCURRENT_STREAMS ? PAN115_WINDOW : DESKTOP_WINDOW;
  let streamLimit: number | null = desktop ? desktopLimit : null;
  const limitForHop = (limit: number | null) => {
    if (limit !== null) streamLimit = Math.min(streamLimit ?? Infinity, limit);
    // Uncapped bodies count too: another player's redirect can tighten the cap.
    return streamLimit ?? Infinity;
  };
  const concurrencyKey = `${input.storageId}::${input.fileId}`;

  let invalidated: DriveDownloadLink | undefined;
  let rangeBound = false;
  const evict = (link: DriveDownloadLink, redirect?: Redirect) => {
    if (link !== activeLink) return;
    if (redirect) {
      if (transport?.generation === redirect.generation && transport.redirect?.url === redirect.url) transport.rotate();
    } else {
      invalidated = link;
      transport?.rotate();
    }
  };
  const attemptFetch = (
    targetLink: DriveDownloadLink,
    upstreamRange: string | null,
    deadlineMs: number,
    parentSignal?: AbortSignal,
    onSlotWait?: (milliseconds: number) => void,
    redirect?: Redirect,
  ) =>
    guardedUpstreamGet({
      targetLink: redirect ? { ...targetLink, url: redirect.url, headers: redirect.headers } : targetLink,
      // A cached terminal URL that redirects again is stale. Never follow
      // an extra hop from it. Replay through the original guarded chain.
      terminalOnly: !!redirect,
      ...(transport ? { cacheGeneration: transport.generation } : {}),
      upstreamRange,
      deadlineMs,
      errorPrefix: "VIRTUAL_EMBY_PROXY",
      timeoutMessage: "Upstream CDN response headers timed out",
      fetchImpl,
      concurrencyKey,
      limitForHop,
      onTimeout: () => evict(targetLink, redirect),
      ...(onSlotWait ? { onSlotWait } : {}),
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

  let activeLink = input.link;
  let activeSince = linkTime(activeLink);
  let refreshing: Promise<DriveDownloadLink> | undefined;
  let optionalRenewal = false;
  // Several prefetches can see the same expired URL. Invalidate once and never
  // overwrite a refreshed link with a successful but older in-flight response.
  const renew = async (stale: DriveDownloadLink, deadline: number, signal?: AbortSignal, optional = false) => {
    signal?.throwIfAborted();
    if (stale !== activeLink) return activeLink;
    // Speed-only renewal must not stall or fail healthy sibling ranges.
    // An actual stale-link response upgrades the shared lookup to mandatory.
    if (!refreshing || !optional) optionalRenewal = optional;
    refreshing ??= refreshDownloadLink(deadline, signal)
      .then(link => {
        transport?.rotate();
        activeSince = linkTime(link);
        activeLink = link;
        rangeBound = false;
        invalidated = undefined;
        return link;
      })
      .finally(() => { refreshing = undefined; });
    return refreshing;
  };

  const fetchWithSelfHeal = async (
    upstreamRange: string | null,
    deadlineMs: number,
    initial: boolean,
    parentSignal?: AbortSignal,
    retryOf?: DriveDownloadLink,
    resume?: "origin" | "renewed",
  ) => {
    const speculative = desktop && !initial;
    const span = parseSingleByteRange(upstreamRange);
    const bytes = span.kind === "range" && span.end !== null ? span.end - span.start + 1 : 0;
    const revalidate = new Error("Queued download link changed");
    const retryOrigin = new Error("Queued redirect expired");
    let retried = !!retryOf || resume === "renewed";
    let bypassRedirect = !!resume || !!retryOf;
    let retriedSocket = false;
    if (retryOf) await renew(retryOf, deadlineMs, parentSignal);
    for (;;) {
      // Undici returns a completed socket to its pool on the next turn.
      // Yield before choosing and validating the current signed link and edge.
      if (transport?.warm) await new Promise<void>(resolve => setImmediate(resolve));
      if (refreshing && !optionalRenewal) await refreshing;
      parentSignal?.throwIfAborted();
      const link = activeLink;
      // Waiting behind another player is not a network timeout. If the URL
      // aged out or was replaced in the queue, release and acquire on the new
      // link before dispatching any bytes. This does not spend an HTTP retry.
      const onSlotWait = desktop ? (wait: number) => {
        deadlineMs += wait;
        const ttl = link.ttlMs ?? DEFAULT_DOWNLOAD_LINK_TTL_MS;
        if (invalidated === link || (refreshing && !optionalRenewal) || activeLink !== link || (ttl > 0 && Date.now() - activeSince >= ttl)) {
          throw revalidate;
        }
        if (redirect && (transport?.redirect !== redirect || performance.now() >= redirect.expires)) throw retryOrigin;
      } : undefined;
      const edge = transport?.redirect;
      // A range-bound probe replay would overflow a shorter tail.
      const redirect = !retried && !bypassRedirect && edge && bytes >= edge.bytes && edge.expires > performance.now()
        ? edge : undefined;
      let attempt;
      const retryTimeout = speculative && !retried;
      try {
        const deadline = retryTimeout ? Math.min(deadlineMs, Date.now() + DESKTOP_IDLE_MS) : deadlineMs;
        attempt = await attemptFetch(link, upstreamRange, deadline, parentSignal, onSlotWait, redirect);
      } catch (error) {
        if (redirect && !parentSignal?.aborted && (error === retryOrigin || isUpstreamTimeout(error) || isEdgeDisconnect(error) || isEdgeTlsFailure(error))) {
          if (error !== retryOrigin) evict(link, redirect);
          bypassRedirect = true;
          continue;
        }
        if (transport && !retriedSocket && !parentSignal?.aborted && isEdgeDisconnect(error)) {
          // The CDN may have closed an idle socket just as it was reused.
          if (link === activeLink) transport.rotate();
          retriedSocket = true;
          bypassRedirect = true;
          continue;
        }
        if (error === revalidate) {
          await renew(link, deadlineMs, parentSignal);
          continue;
        }
        if (!retryTimeout || !isUpstreamTimeout(error) || parentSignal?.aborted) throw error;
      }
      if (attempt) {
        if (attempt.terminal && transport && attempt.terminal.generation === transport.generation && link === activeLink &&
            !parentSignal?.aborted && !invalidated && !rangeBound) {
          transport.redirect = attempt.terminal;
        }
        const status = attempt.upstream.status;
        const stale = status === 403 || status === 412 || (initial && status === 404) ||
          (desktop && (status === 401 || status === 404 || status === 410));
        if (redirect && !attempt.upstream.ok) {
          evict(link, redirect);
          if (!(await discardResponse(attempt))) throw new Error("VIRTUAL_EMBY_PROXY: upstream cancellation timed out");
          bypassRedirect = true;
          continue;
        }
        if (retried || (!stale && !(retryTimeout && (status === 408 || status === 504)))) {
          return { link, ...attempt, retried, redirect };
        }
        // Make the stale link unusable before cleanup wakes a queued sibling.
        evict(link);
        if (!(await discardResponse(attempt))) throw new Error("VIRTUAL_EMBY_PROXY: upstream cancellation timed out");
      }
      await renew(link, deadlineMs, parentSignal);
      retried = true;
    }
  };

  const parsedRange = parseSingleByteRange(input.rangeHeader);
  const probeSize = desktop ? Math.min(chunkSizeBytes, DESKTOP_PROBE_BYTES) : chunkSizeBytes;
  const shouldChunk =
    !isHead &&
    chunkSizeBytes > 0 &&
    ((parsedRange.kind === "range" &&
      (desktop || parsedRange.end === null || parsedRange.end - parsedRange.start + 1 > chunkSizeBytes)) ||
      // Some desktop links (notably Tianyi) have no size until the first 206.
      (parsedRange.kind === "none" &&
        (input.link.fileSize === undefined ? desktop : input.link.fileSize > probeSize)));

  const clientStart = parsedRange.kind === "range" ? parsedRange.start : 0;
  const clientRequestedEnd = parsedRange.kind === "range" ? parsedRange.end : null;
  const probe = desktop && (clientStart === 0 ||
    (clientRequestedEnd !== null && clientRequestedEnd - clientStart + 1 <= DESKTOP_SMALL_RANGE));
  let nextSize = desktop ? Math.min(chunkSizeBytes, DESKTOP_SMALL_RANGE) : chunkSizeBytes;
  const firstSize = probe ? probeSize : nextSize;
  let firstChunkEnd: number | null = null;
  let initialUpstreamRange = input.rangeHeader;
  if (shouldChunk) {
    firstChunkEnd = clientStart + firstSize - 1;
    if (clientRequestedEnd !== null) {
      firstChunkEnd = Math.min(firstChunkEnd, clientRequestedEnd);
    }
    initialUpstreamRange = `bytes=${clientStart}-${firstChunkEnd}`;
  }

  const startupDeadline = Date.now() + PROXY_CONNECT_TIMEOUT_MS;
  const firstAttempt = await fetchWithSelfHeal(
    initialUpstreamRange,
    startupDeadline,
    true,
    input.signal,
  );
  const { upstream, controller, cleanup } = firstAttempt;

  const outHeaders = new Headers(input.corsHeaders);
  outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") ?? "bytes");
  outHeaders.set("Cache-Control", "no-store");
  outHeaders.set("X-Content-Type-Options", "nosniff");
  outHeaders.set("Content-Security-Policy", "sandbox");

  // Never relay upstream error HTML/SVG/JS bodies inline on the application origin.
  if (upstream.status >= 400 && upstream.status !== 416) {
    await discardResponse(firstAttempt);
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

  const wholeFileProbe = shouldChunk && parsedRange.kind === "none" && input.link.fileSize === undefined;
  if (wholeFileProbe && upstream.status === 416 && upstream.headers.get("content-range")?.trim() === "bytes */0") {
    await discardResponse(firstAttempt);
    outHeaders.delete("content-range");
    outHeaders.set("content-length", "0");
    return new Response(null, { status: 200, headers: outHeaders });
  }
  if (isHead || !upstream.body) {
    await discardResponse(firstAttempt);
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

  // A whole-file client did not require Range. An optional desktop probe
  // may return the full 200, never a short or mismatched known-size file.
  const wholeResponse = desktop && parsedRange.kind === "none" && upstream.status === 200 &&
    (input.link.fileSize === undefined || !upstream.headers.has("content-length") ||
      upstream.headers.get("content-length") === String(input.link.fileSize));
  if (shouldChunk && !wholeResponse) {
    if (upstream.status === 200) {
      await discardResponse(firstAttempt);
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
        await discardResponse(firstAttempt);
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
        await discardResponse(firstAttempt);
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

      const streamAbort = new AbortController();
      const { signal } = streamAbort;
      type Part = {
        start: number;
        end: number;
        received: number;
        buffer?: Uint8Array;
        release?: () => void;
        pause?: () => void;
        resumeRetry?: () => void;
        done: boolean;
        task?: Promise<void>;
        watchRead?: (active: boolean) => void;
      };
      const parts: Part[] = [];
      let nextByte = clientStart;
      let delivered = 0;
      let probing = probe;
      const enqueue = (value: Uint8Array) => {
        delivered += value.byteLength;
        output.enqueue(value);
        // All speculation shares the player's backpressure. A tail waiting
        // behind a paused head is not evidence that a CDN edge has stalled.
        if (!output.desiredSize) parts.forEach(part => part.pause?.());
      };
      const releaseBuffer = (part: Part) => {
        delete part.buffer;
        part.release?.();
        delete part.release;
      };
      let output: ReadableStreamDefaultController<Uint8Array>;
      let resumeHead: (() => void) | undefined;

      const stop = (reason: unknown) => {
        if (signal.aborted) return;
        input.signal?.removeEventListener("abort", onRequestAbort);
        streamAbort.abort(reason);
        dispose();
        resumeHead?.();
        resumeHead = undefined;
        const pending = parts.splice(0);
        for (const part of pending) { part.resumeRetry?.(); releaseBuffer(part); }
        return waitForCancellation(Promise.all(pending.map(part => part.task)));
      };
      const fail = (error: unknown) => {
        if (signal.aborted) return;
        output.error(error);
        void stop(error);
      };
      const onRequestAbort = () => fail(input.signal?.reason ?? new Error("Playback aborted"));

      // Only the head writes to the player. Tails drain concurrently into one
      // fixed-size allocation each, never a list of arbitrary upstream views.
      const readPart = async (part: Part, attempt: typeof firstAttempt) => {
        const { upstream: response, controller: upstreamAbort } = attempt;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let closing: Promise<boolean> | undefined;
        let timeout: DOMException | SlowRangeError | undefined;
        const cancel = (reason: unknown) => {
          if (isUpstreamTimeout(reason)) evict(attempt.link, attempt.redirect);
          upstreamAbort.abort(reason);
          if (reader) closing ??= cancelReaderSafely(reader, reason, attempt.cleanup);
        };
        let sample: ReturnType<typeof setTimeout> | undefined;
        let replacing = false;
        let finished = false;
        let sampleLeft = SLOW_GRACE_MS;
        let sampleSince = 0;
        let baseline: number | undefined;
        const pauseSpeed = () => {
          if (!sample) return;
          clearTimeout(sample);
          sample = undefined;
          sampleLeft = Math.max(0, sampleLeft - Math.max(0, Date.now() - sampleSince));
        };
        const sampleSpeed = () => {
          sample = undefined;
          if (signal.aborted || !output.desiredSize || part.start + part.received > part.end) return;
          if (baseline !== undefined && part.received > baseline && part.received - baseline < SLOW_BYTES_PER_SECOND * SLOW_SAMPLE_MS / 1000) {
            const edge = attempt.redirect ?? attempt.terminal;
            if (edge) evict(attempt.link, edge);
            // A slow connection still delivers bytes. Keep it until a
            // replacement URL is available, even if the drive API fails.
            replacing = true;
            void renew(attempt.link, Date.now() + PROXY_CONNECT_TIMEOUT_MS, signal, true).then(() => {
              if (finished || signal.aborted || timeout || !output.desiredSize || part.start + part.received > part.end) return;
              timeout = new SlowRangeError("Upstream CDN range too slow");
              cancel(timeout);
            }).catch(() => { /* keep reading, the idle timeout still applies */ });
            return;
          }
          baseline = part.received;
          sampleSince = Date.now();
          sampleLeft = SLOW_SAMPLE_MS;
          sample = setTimeout(sampleSpeed, sampleLeft);
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const watchRead = (active: boolean) => {
          if (!active || (!output.desiredSize && part === parts[0])) {
            clearTimeout(timer);
            timer = undefined;
          } else {
            // A slow replacement may still make progress. Enforce the idle
            // timeout but never evict it a second time for low throughput.
            if (output.desiredSize && !attempt.retried && !replacing && !sample && part.start + part.received <= part.end) {
              sampleSince = Date.now();
              sample = setTimeout(sampleSpeed, sampleLeft);
            }
            timer ??= setTimeout(() => {
              timeout = new DOMException("Upstream CDN body timed out", "TimeoutError");
              cancel(timeout);
            }, DESKTOP_IDLE_MS);
          }
        };
        // A paused head waits on the consumer. An outstanding tail still
        // owes a network read and must release its slot on idle timeout.
        if (desktop) part.pause = () => {
          if (part === parts[0]) watchRead(false);
          pauseSpeed();
        };
        const onAbort = () => cancel(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          reader = response.body?.getReader();
          signal.throwIfAborted();
          const start = part.start + part.received;
          const cr = parseContentRangeHeader(response.headers.get("content-range"));
          const length = response.headers.get("content-length");
          const etag = response.headers.get("etag")?.trim() || null;
          if ((response.status === 206 || (response.ok && (reader || etag))) && etag !== expectedEtag) {
            throw new Error("VIRTUAL_EMBY_PROXY: upstream file changed mid-stream (ETag mismatch)");
          }
          if (length !== null && /^\d+$/.test(length.trim()) && Number(length) > part.end - start + 1) {
            throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN exceeded declared sub-range length");
          }
          if (!reader && response.status === 206) {
            throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN truncated sub-range before Content-Range end");
          }
          if (!reader || response.status !== 206 || !cr || cr.start !== start ||
              cr.end !== part.end || cr.total !== totalSize ||
              (length !== null && (!/^\d+$/.test(length.trim()) || Number(length) !== part.end - start + 1))) {
            if (attempt.redirect) {
              // A range-scoped redirect may replay the original probe. No
              // bytes from this response have been consumed or forwarded.
              if (attempt.link === activeLink && cr && (cr.start !== start || cr.end !== part.end)) {
                rangeBound = true;
                transport?.rotate();
              } else evict(attempt.link, attempt.redirect);
              cancel(new Error("Invalid cached CDN range"));
              return "origin";
            }
            throw new Error(`VIRTUAL_EMBY_PROXY: unexpected upstream response for sub-range bytes=${start}-${part.end} (HTTP ${response.status})`);
          }
          const span = part.end - part.start + 1;
          while (!signal.aborted) {
            if (part === parts[0] && !output.desiredSize) {
              await new Promise<void>(resolve => { resumeHead = resolve; });
              signal.throwIfAborted();
            }
            // A paused downstream must never trigger a network idle timeout.
            if (desktop) {
              part.watchRead = watchRead;
              watchRead(true);
            }
            const { done, value } = await reader.read().finally(() => {
              watchRead(false);
              delete part.watchRead;
            });
            signal.throwIfAborted();
            if (timeout) throw timeout;
            if (done) {
              if (part.received !== span) throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN truncated sub-range before Content-Range end");
              return true;
            }
            if (!value.byteLength) continue;
            if (part.received + value.byteLength > span) {
              throw new Error("VIRTUAL_EMBY_PROXY: upstream CDN exceeded declared sub-range length");
            }
            if (part === parts[0]) {
              // A tail may have been promoted and flushed while read() was pending.
              if (!output.desiredSize) {
                await new Promise<void>(resolve => { resumeHead = resolve; });
                signal.throwIfAborted();
              }
              enqueue(value);
              if (probing && delivered >= DESKTOP_START_PREFETCH_BYTES) flush();
            } else {
              part.buffer ??= new Uint8Array(span);
              part.buffer.set(value, part.received);
            }
            part.received += value.byteLength;
          }
          throw signal.reason;
        } catch (error) {
          const failure = timeout ?? error;
          if (desktop && !attempt.retried && !signal.aborted && (isUpstreamTimeout(failure) || failure instanceof SlowRangeError) &&
              part.start + part.received <= part.end) {
            cancel(failure);
            if (failure instanceof SlowRangeError) return "renewed";
            return attempt.redirect ? "origin" : "timeout";
          }
          // Signal siblings before waiting for this reader's cancellation to settle.
          fail(failure);
          cancel(failure);
          throw failure;
        } finally {
          finished = true;
          pauseSpeed();
          delete part.pause;
          signal.removeEventListener("abort", onAbort);
          if (!closing) attempt.cleanup();
          else if (!(await closing)) throw new Error("VIRTUAL_EMBY_PROXY: upstream cancellation timed out");
        }
      };

      const download = async (part: Part) => {
        let attempt = part.start === clientStart ? firstAttempt : await fetchWithSelfHeal(
          `bytes=${part.start}-${part.end}`, Date.now() + PROXY_CONNECT_TIMEOUT_MS, false, signal,
        );
        // A cached edge can fall back to the original redirector, then the
        // signed URL can renew once. A retried body always finishes or throws.
        for (;;) {
          const outcome = await readPart(part, attempt);
          if (outcome === true) break;
          signal.throwIfAborted();
          if (!signal.aborted && !output.desiredSize) {
            await new Promise<void>(resolve => { part.resumeRetry = resolve; });
            delete part.resumeRetry;
          }
          signal.throwIfAborted();
          const start = part.start + part.received;
          const deadline = Date.now() + PROXY_CONNECT_TIMEOUT_MS;
          attempt = await fetchWithSelfHeal(`bytes=${start}-${part.end}`, deadline, false, signal,
            outcome === "timeout" ? attempt.link : undefined, outcome === "timeout" ? undefined : outcome);
        }
        part.done = true;
        flush();
      };

      // A queued Web Stream chunk is not proof of downstream consumption.
      // Only advance the probe when the one-slot output queue drains.
      function flush() {
        while (!signal.aborted && output.desiredSize) {
          if (delivered >= DESKTOP_START_PREFETCH_BYTES) probing = false;
          const head = parts[0];
          if (head?.buffer) {
            // enqueue() may synchronously call pull() again.
            const buffered = head.buffer.subarray(0, head.received);
            delete head.buffer;
            head.watchRead?.(false);
            enqueue(buffered);
            continue;
          }
          if (head?.done) {
            releaseBuffer(head);
            parts.shift();
          }
          const width = desktop && !probing ? desktopWindow : 1;
          let inFlight = parts.filter(part => !part.done).length;
          while (!signal.aborted && parts.length < width && inFlight < (streamLimit ?? Infinity) && nextByte <= clientEnd) {
            const first = nextByte === clientStart;
            const end = Math.min(clientEnd, nextByte + (first ? firstSize : nextSize) - 1);
            const part: Part = { start: nextByte, end, received: 0, done: false };
            if (parts.length) {
              const release = limiter.reserveTail(end - nextByte + 1);
              if (!release) break;
              part.release = release;
            }
            if (desktop && !(first && probe)) nextSize = Math.min(chunkSizeBytes, nextSize * 2);
            inFlight++;
            nextByte = end + 1;
            parts.push(part);
            part.task = download(part).catch(fail);
          }
          if (!parts.length) {
            input.signal?.removeEventListener("abort", onRequestAbort);
            dispose();
            output.close();
            return;
          }
          if (head !== parts[0]) continue;
          for (const part of parts) {
            part.resumeRetry?.();
            part.watchRead?.(true);
          }
          resumeHead?.();
          resumeHead = undefined;
          return;
        }
      }

      if (input.signal?.aborted) {
        await discardResponse(firstAttempt, input.signal.reason);
        throw input.signal.reason;
      }
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(c) {
          output = c;
          input.signal?.addEventListener("abort", onRequestAbort, { once: true });
          flush();
        },
        pull: flush,
        async cancel(reason) {
          await stop(reason);
        },
      });

      streaming();
      return new Response(chunkedStream, {
        status: responseStatus,
        headers: outHeaders,
      });
    } else if (upstream.status !== 416 && upstream.status !== 304) {
      await discardResponse(firstAttempt);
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
    await discardResponse(firstAttempt);
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }

  // Standard single-response zero-buffering passthrough stream (small bounded ranges,
  // suffix/multi-ranges, or upstreams returning 200 without Content-Range).
  const reader = initialBody.getReader();
  let remaining = wholeResponse ? input.link.fileSize : undefined;
  let closing: Promise<void> | null = null;
  let closed = false;
  let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const finishPassthrough = (abortReason?: unknown): Promise<void> => {
    if (!closing) {
      closed = true;
      dispose();
      if (input.signal) {
        input.signal.removeEventListener("abort", onPassthroughAbort);
      }
      closing = (async () => {
        if (abortReason !== undefined) controller.abort(abortReason);
        await cancelReaderSafely(reader, abortReason, cleanup);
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
        if (remaining !== undefined) {
          remaining -= value?.byteLength ?? 0;
          if (remaining < 0 || (done && remaining !== 0)) throw new Error("Upstream media size mismatch");
        }
        if (done) {
          closed = true;
          streamControllerRef = null;
          if (input.signal) {
            input.signal.removeEventListener("abort", onPassthroughAbort);
          }
          cleanup();
          dispose();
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

  streaming();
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
