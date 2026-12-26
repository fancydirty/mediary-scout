/**
 * Unified local persistent-volume TMDB image cache ("本地磁盘图片缓存").
 *
 * Shared by Web UI (`/api/tmdb-image/[size]/[file]`), Electron desktop, and
 * Virtual Emby (`/Items/{id}/Images/{type}`):
 *  - Serves cached posters / backdrops / episode stills / actor portraits directly
 *    from local disk (`/app/data/image-cache/`) in ~2ms with 0 external requests.
 *  - On cold miss, tries direct `image.tmdb.org` first (with short timeout + 10-min
 *    cooldown when unreachable behind the GFW), falling back to `tmdb-proxy` ONCE
 *    so mainland users without a VPN see every poster while slashing proxy Worker
 *    traffic by 90%–98%.
 *  - Validates magic bytes (JPEG/PNG/WebP) + size ceiling (4 MiB) before caching so
 *    GFW DNS-hijacked HTML pages can never poison the disk cache.
 *  - Atomic temp-file writes, single-flight coalescing, and bounded LRU eviction.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

export const ALLOWED_TMDB_IMAGE_SIZES = ["w154", "w185", "w342", "w500", "w1280"] as const;
export type TmdbImageSize = (typeof ALLOWED_TMDB_IMAGE_SIZES)[number];

const ALLOWED_SIZE_SET = new Set<string>(ALLOWED_TMDB_IMAGE_SIZES);
const SAFE_TMDB_IMAGE_FILE_RE = /^[A-Za-z0-9_-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;

export const MAX_CACHED_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB per image
export const DEFAULT_IMAGE_CACHE_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB LRU cap
const MIN_IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB floor
const DIRECT_FETCH_TIMEOUT_MS = 1_800;
const PROXY_FETCH_TIMEOUT_MS = 6_000;
const DIRECT_UNREACHABLE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
const PROXY_RATE_LIMIT_DEFAULT_MS = 30 * 1000; // 30 seconds default when 429 omits Retry-After
const MIN_RATE_LIMIT_BACKOFF_MS = 5 * 1000; // 5 seconds
const MAX_RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000; // 10 minutes
const NOT_FOUND_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const MTIME_TOUCH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_EVICT_EVERY_WRITES = 40;
const EVICT_HIGH_WATER_RATIO = 0.85;
const MAX_NOT_FOUND_ENTRIES = 2_000;

export const TMDB_DIRECT_IMAGE_BASE_URL = "https://image.tmdb.org/t/p";
export const DEFAULT_TMDB_PROXY_IMAGE_ORIGIN = "https://tmdb-proxy.mediaryscout.app";

export type LocalTmdbImageResult =
  | {
      kind: "ok";
      data: Buffer;
      contentType: "image/jpeg" | "image/png" | "image/webp";
      source: "disk" | "direct" | "proxy" | "explicit";
    }
  | { kind: "invalid" }
  | { kind: "not_found" }
  | { kind: "upstream_error" };

export type LocalTmdbImageHeadResult =
  | {
      kind: "ok";
      contentType: string;
      contentLength: number | null;
      source: "disk" | "direct" | "proxy" | "explicit";
    }
  | { kind: "invalid" }
  | { kind: "not_found" }
  | { kind: "upstream_error" };

export interface LocalTmdbImageCacheOptions {
  rootDir: string;
  /** Aborted when the owning library is unmounted, never on a single client disconnect. */
  signal?: AbortSignal;
  /** Optional explicit image base override (e.g. `TMDB_IMAGE_BASE_URL`). When set,
   *  upstream misses use ONLY this base URL. */
  explicitImageBaseUrl?: string;
  /** Proxy base origin (e.g. `https://tmdb-proxy.mediaryscout.app`) used when direct
   *  `image.tmdb.org` is unreachable (mainland China without VPN). */
  proxyBaseOrigin?: string;
  /** Maximum total bytes stored on disk before LRU eviction (default 500 MiB). */
  maxBytes?: number;
  /** Run an eviction check every N disk writes (default 40). */
  evictEveryWrites?: number;
  directTimeoutMs?: number;
  proxyTimeoutMs?: number;
  directCooldownMs?: number;
  notFoundCooldownMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export function isAllowedTmdbImageSize(size: string): size is TmdbImageSize {
  return ALLOWED_SIZE_SET.has(size);
}

export function isSafeTmdbImageFileName(fileName: string): boolean {
  return SAFE_TMDB_IMAGE_FILE_RE.test(fileName);
}

/** Map thumbnail sizes not present in older `tmdb-proxy` deployments to `w342`. */
export function mapSizeForTmdbProxy(size: TmdbImageSize): "w342" | "w500" | "w1280" {
  if (size === "w500" || size === "w1280") return size;
  return "w342";
}

export function resolveLocalImageCacheRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDataDir = env.MEDIA_TRACK_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.resolve(explicitDataDir, "image-cache");
  }
  const sqlitePath = env.MEDIA_TRACK_SQLITE_PATH?.trim();
  if (sqlitePath) {
    return path.resolve(path.dirname(path.resolve(sqlitePath)), "image-cache");
  }
  return path.resolve(process.cwd(), ".mediary-data", "image-cache");
}

export function resolveLocalImageCacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MEDIA_TRACK_IMAGE_CACHE_MAX_MB?.trim();
  if (!raw) return DEFAULT_IMAGE_CACHE_MAX_BYTES;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) return DEFAULT_IMAGE_CACHE_MAX_BYTES;
  return Math.max(MIN_IMAGE_CACHE_MAX_BYTES, Math.round(mb * 1024 * 1024));
}

/** Sniff real image content type from magic bytes (rejects HTML hijack pages, SVG, etc.). */
export function detectImageContentType(
  bytes: Uint8Array,
): "image/jpeg" | "image/png" | "image/webp" | null {
  if (bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > maxBytes) return null;
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}

type UpstreamFetchAttempt =
  | { kind: "ok"; data: Buffer; contentType: "image/jpeg" | "image/png" | "image/webp" }
  | { kind: "not_found" }
  | { kind: "rate_limited"; retryAfterMs: number }
  | { kind: "rejected" }
  | { kind: "failed" };

type UpstreamHeadAttempt =
  | { kind: "ok"; contentType: string; contentLength: number | null }
  | { kind: "not_found" }
  | { kind: "rate_limited"; retryAfterMs: number }
  | { kind: "rejected" }
  | { kind: "failed" };

function parseRetryAfterMs(header: string | null, nowMs: number): number {
  const raw = header?.trim() ?? "";
  let ms = PROXY_RATE_LIMIT_DEFAULT_MS;
  if (/^\d+$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      ms = parsed - nowMs;
    }
  }
  return Math.max(MIN_RATE_LIMIT_BACKOFF_MS, Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Number.isFinite(ms) ? ms : PROXY_RATE_LIMIT_DEFAULT_MS));
}

const ABANDONED_TMP_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

export class LocalTmdbImageCache {
  private readonly rootAbs: string;
  private readonly signal: AbortSignal | undefined;
  private readonly explicitImageBaseUrl: string | null;
  private readonly proxyBaseOrigin: string;
  private readonly maxBytes: number;
  private readonly evictEveryWrites: number;
  private readonly directTimeoutMs: number;
  private readonly proxyTimeoutMs: number;
  private readonly directCooldownMs: number;
  private readonly notFoundCooldownMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  private readonly inFlight = new Map<string, Promise<LocalTmdbImageResult>>();
  private readonly headInFlight = new Map<string, Promise<LocalTmdbImageHeadResult>>();
  private readonly notFoundUntil = new Map<string, number>();
  private directCooldownUntilMs = 0;
  private directRateLimitUntilMs = 0;
  private proxyRateLimitUntilMs = 0;
  private writesSinceEvict = 0;
  private evictionRunning = false;

  private isDirectBlocked(nowMs: number): boolean {
    return nowMs < this.directCooldownUntilMs || nowMs < this.directRateLimitUntilMs;
  }

  private isProxyBlocked(nowMs: number): boolean {
    return nowMs < this.proxyRateLimitUntilMs;
  }

  constructor(options: LocalTmdbImageCacheOptions) {
    this.rootAbs = path.resolve(options.rootDir);
    this.signal = options.signal;
    this.explicitImageBaseUrl = options.explicitImageBaseUrl?.trim().replace(/\/+$/, "") || null;
    this.proxyBaseOrigin = (options.proxyBaseOrigin?.trim() || DEFAULT_TMDB_PROXY_IMAGE_ORIGIN).replace(/\/+$/, "");
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_IMAGE_CACHE_MAX_BYTES);
    this.evictEveryWrites = Math.max(1, options.evictEveryWrites ?? DEFAULT_EVICT_EVERY_WRITES);
    this.directTimeoutMs = options.directTimeoutMs ?? DIRECT_FETCH_TIMEOUT_MS;
    this.proxyTimeoutMs = options.proxyTimeoutMs ?? PROXY_FETCH_TIMEOUT_MS;
    this.directCooldownMs = options.directCooldownMs ?? DIRECT_UNREACHABLE_COOLDOWN_MS;
    this.notFoundCooldownMs = options.notFoundCooldownMs ?? NOT_FOUND_COOLDOWN_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private resolveSafePath(size: TmdbImageSize, fileName: string): string {
    const resolved = path.resolve(/*turbopackIgnore: true*/ this.rootAbs, size, fileName);
    const prefix = this.rootAbs.endsWith(path.sep) ? this.rootAbs : `${this.rootAbs}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error("LOCAL_IMAGE_CACHE_PATH_ESCAPE");
    }
    return resolved;
  }

  private recordNotFound(key: string, nowMs: number): void {
    if (this.notFoundUntil.size >= MAX_NOT_FOUND_ENTRIES && !this.notFoundUntil.has(key)) {
      const oldest = this.notFoundUntil.keys().next().value;
      if (oldest !== undefined) this.notFoundUntil.delete(oldest);
    }
    this.notFoundUntil.set(key, nowMs + this.notFoundCooldownMs);
  }

  private async fetchFromUrl(url: string, timeoutMs: number): Promise<UpstreamFetchAttempt> {
    try {
      this.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await this.fetchFn(url, {
        method: "GET",
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: "not_found" };
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now());
        await response.body?.cancel().catch(() => undefined);
        return { kind: "rate_limited", retryAfterMs };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: "failed" };
      }
      const declaredLen = response.headers.get("content-length");
      if (declaredLen !== null) {
        const parsedLen = Number(declaredLen);
        if (Number.isFinite(parsedLen) && (parsedLen === 0 || parsedLen > MAX_CACHED_IMAGE_BYTES)) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: "rejected" };
        }
      }
      const bytes = await readBoundedResponseBytes(response, MAX_CACHED_IMAGE_BYTES);
      this.signal?.throwIfAborted();
      if (!bytes) {
        // Distinguish oversized valid image vs unreachable host so one huge backdrop never
        // disables direct fetches for all other artwork.
        const ct = (response.headers.get("content-type") ?? "").toLowerCase();
        return ct.startsWith("image/") ? { kind: "rejected" } : { kind: "failed" };
      }
      const contentType = detectImageContentType(bytes);
      if (!contentType) {
        // Reject HTML hijack pages / non-image payloads so we enter direct cooldown and fall back.
        return { kind: "failed" };
      }
      return { kind: "ok", data: bytes, contentType };
    } catch {
      return { kind: "failed" };
    }
  }

  private async readFromDisk(filePath: string, nowMs: number): Promise<LocalTmdbImageResult | null> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(/*turbopackIgnore: true*/ filePath, "r");
      const fileStat = await fh.stat();
      if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_CACHED_IMAGE_BYTES) {
        await fh.close().catch(() => undefined);
        fh = null;
        await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
        return null;
      }
      // Bounded read against the already-open file descriptor (eliminates stat→readFile TOCTOU).
      const buf = Buffer.allocUnsafe(fileStat.size);
      let offset = 0;
      while (offset < buf.length) {
        const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const data = offset === buf.length ? buf : buf.subarray(0, offset);
      // Verify file did not grow past MAX_CACHED_IMAGE_BYTES while reading.
      if (offset === MAX_CACHED_IMAGE_BYTES) {
        const extra = Buffer.allocUnsafe(1);
        const { bytesRead } = await fh.read(extra, 0, 1, offset);
        if (bytesRead > 0) {
          await fh.close().catch(() => undefined);
          fh = null;
          await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
          return null;
        }
      }
      await fh.close().catch(() => undefined);
      fh = null;

      const contentType = detectImageContentType(data);
      if (!contentType) {
        await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
        return null;
      }
      // Refresh mtime lazily (at most once per hour) so LRU eviction favors actively viewed artwork.
      if (nowMs - fileStat.mtimeMs >= MTIME_TOUCH_INTERVAL_MS) {
        const t = new Date(nowMs);
        void utimes(/*turbopackIgnore: true*/ filePath, t, t).catch(() => undefined);
      }
      return { kind: "ok", data, contentType, source: "disk" };
    } catch {
      if (fh) await fh.close().catch(() => undefined);
      return null;
    }
  }

  private async headFromDisk(filePath: string): Promise<LocalTmdbImageHeadResult | null> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(/*turbopackIgnore: true*/ filePath, "r");
      const fileStat = await fh.stat();
      if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_CACHED_IMAGE_BYTES) {
        await fh.close().catch(() => undefined);
        fh = null;
        return null;
      }
      const header = Buffer.allocUnsafe(Math.min(16, fileStat.size));
      const { bytesRead } = await fh.read(header, 0, header.length, 0);
      await fh.close().catch(() => undefined);
      fh = null;
      const contentType = detectImageContentType(header.subarray(0, bytesRead));
      if (!contentType) return null;
      const nowMs = this.now();
      if (nowMs - fileStat.mtimeMs >= MTIME_TOUCH_INTERVAL_MS) {
        const t = new Date(nowMs);
        void utimes(/*turbopackIgnore: true*/ filePath, t, t).catch(() => undefined);
      }
      return { kind: "ok", contentType, contentLength: fileStat.size, source: "disk" };
    } catch {
      if (fh) await fh.close().catch(() => undefined);
      return null;
    }
  }

  private async headFromUrl(url: string, timeoutMs: number): Promise<UpstreamHeadAttempt> {
    try {
      this.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await this.fetchFn(url, {
        method: "HEAD",
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      });
      await response.body?.cancel().catch(() => undefined);
      this.signal?.throwIfAborted();
      if (response.status === 404) return { kind: "not_found" };
      if (response.status === 429) {
        return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), this.now()) };
      }
      if (!response.ok) return { kind: "failed" };
      const ct = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (ct !== "image/jpeg" && ct !== "image/png" && ct !== "image/webp") {
        return { kind: "failed" };
      }
      const lengthHeader = response.headers.get("content-length");
      let contentLength: number | null = null;
      if (lengthHeader !== null && lengthHeader.trim() !== "") {
        const rawLen = Number(lengthHeader);
        if (!Number.isFinite(rawLen) || rawLen <= 0 || rawLen > MAX_CACHED_IMAGE_BYTES) {
          return { kind: "rejected" };
        }
        contentLength = Math.trunc(rawLen);
      }
      return { kind: "ok", contentType: ct, contentLength };
    } catch {
      return { kind: "failed" };
    }
  }

  /** Metadata-only probe for HTTP HEAD requests: serves from local disk metadata if cached,
   *  or coalesces a lightweight upstream HEAD without downloading or caching full image bytes. */
  async headMeta(size: string, fileName: string): Promise<LocalTmdbImageHeadResult> {
    if (this.signal?.aborted) return { kind: "upstream_error" };
    if (!isAllowedTmdbImageSize(size) || !isSafeTmdbImageFileName(fileName)) {
      return { kind: "invalid" };
    }
    const nowMs = this.now();
    const filePath = this.resolveSafePath(size, fileName);
    const diskHit = await this.headFromDisk(filePath);
    if (this.signal?.aborted) return { kind: "upstream_error" };
    if (diskHit) return diskHit;

    const key = `${size}/${fileName}`;
    const nfUntil = this.notFoundUntil.get(key);
    if (nfUntil !== undefined) {
      if (nowMs < nfUntil) {
        return { kind: "not_found" };
      }
      this.notFoundUntil.delete(key);
    }

    const existingHead = this.headInFlight.get(key);
    if (existingHead) {
      return existingHead;
    }

    if (this.explicitImageBaseUrl && this.isProxyBlocked(nowMs)) {
      return { kind: "upstream_error" };
    }
    if (!this.explicitImageBaseUrl && this.isDirectBlocked(nowMs) && this.isProxyBlocked(nowMs)) {
      return { kind: "upstream_error" };
    }

    let job!: Promise<LocalTmdbImageHeadResult>;
    job = (async (): Promise<LocalTmdbImageHeadResult> => {
      try {
        if (this.explicitImageBaseUrl) {
          const res = await this.headFromUrl(`${this.explicitImageBaseUrl}/${size}/${fileName}`, this.proxyTimeoutMs);
          if (res.kind === "ok") return { ...res, source: "explicit" };
          if (res.kind === "rate_limited") {
            this.proxyRateLimitUntilMs = Math.max(this.proxyRateLimitUntilMs, this.now() + res.retryAfterMs);
            return { kind: "upstream_error" };
          }
          if (res.kind === "not_found") {
            this.recordNotFound(key, this.now());
            return { kind: "not_found" };
          }
          return { kind: "upstream_error" };
        }

        let directConfirmedNotFound = false;
        let directAttempted = false;
        if (!this.isDirectBlocked(this.now())) {
          directAttempted = true;
          const directRes = await this.headFromUrl(
            `${TMDB_DIRECT_IMAGE_BASE_URL}/${size}/${fileName}`,
            this.directTimeoutMs,
          );
          if (directRes.kind === "ok") {
            this.directCooldownUntilMs = 0;
            return { ...directRes, source: "direct" };
          }
          if (directRes.kind === "not_found") {
            directConfirmedNotFound = true;
          } else if (directRes.kind === "rate_limited") {
            this.directRateLimitUntilMs = Math.max(this.directRateLimitUntilMs, this.now() + directRes.retryAfterMs);
          } else if (directRes.kind === "rejected") {
            // Direct upstream responded cleanly with an oversized/empty image; do not enter
            // cooldown and do not waste a proxy request on the same unacceptable image.
            return { kind: "upstream_error" };
          } else if (directRes.kind === "failed") {
            this.directCooldownUntilMs = Math.max(this.directCooldownUntilMs, this.now() + this.directCooldownMs);
          }
        }

        if (this.isProxyBlocked(this.now())) return { kind: "upstream_error" };
        const proxySize = mapSizeForTmdbProxy(size);
        const proxyRes = await this.headFromUrl(
          `${this.proxyBaseOrigin}/img/t/p/${proxySize}/${fileName}`,
          this.proxyTimeoutMs,
        );
        if (proxyRes.kind === "ok") return { ...proxyRes, source: "proxy" };
        if (proxyRes.kind === "rate_limited") {
          this.proxyRateLimitUntilMs = Math.max(this.proxyRateLimitUntilMs, this.now() + proxyRes.retryAfterMs);
          return { kind: "upstream_error" };
        }
        if (proxyRes.kind === "not_found" && (directConfirmedNotFound || !directAttempted)) {
          this.recordNotFound(key, this.now());
          return { kind: "not_found" };
        }
        return { kind: "upstream_error" };
      } finally {
        if (this.headInFlight.get(key) === job) this.headInFlight.delete(key);
      }
    })();

    this.headInFlight.set(key, job);
    return job;
  }

  private async finishUpstreamSuccess(
    filePath: string,
    res: { data: Buffer; contentType: "image/jpeg" | "image/png" | "image/webp" },
    source: "direct" | "proxy" | "explicit",
  ): Promise<LocalTmdbImageResult> {
    if (this.signal?.aborted) return { kind: "upstream_error" };
    await this.persistToDisk(filePath, res.data);
    if (this.signal?.aborted) return { kind: "upstream_error" };
    return { kind: "ok", data: res.data, contentType: res.contentType, source };
  }

  private async persistToDisk(filePath: string, data: Buffer): Promise<void> {
    if (this.signal?.aborted) return;
    const dir = path.dirname(filePath);
    const attemptWrite = async (): Promise<void> => {
      const tmpPath = `${filePath}.tmp-${randomBytes(6).toString("hex")}`;
      try {
        this.signal?.throwIfAborted();
        await mkdir(dir, { recursive: true });
        this.signal?.throwIfAborted();
        await writeFile(tmpPath, data);
        this.signal?.throwIfAborted();
        await rename(tmpPath, filePath);
      } catch (err) {
        await unlink(/*turbopackIgnore: true*/ tmpPath).catch(() => undefined);
        throw err;
      }
    };

    try {
      await attemptWrite();
      this.writesSinceEvict += 1;
      if (this.writesSinceEvict >= this.evictEveryWrites) {
        this.writesSinceEvict = 0;
        void this.evictIfNeeded();
      }
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "ENOSPC") {
        const freed = await this.evictIfNeeded({
          freeAtLeastBytes: Math.max(data.byteLength * 2, 4 * 1024 * 1024),
        });
        if (freed.removedFiles > 0) {
          try {
            await attemptWrite();
          } catch {
            // Give up cleanly after a single post-eviction retry.
          }
        }
      }
    }
  }

  /** Enforce the disk cap by removing oldest-mtime cached images down to 85% high-water mark,
   *  and sweep abandoned `.tmp-*` files left behind by interrupted writes. */
  async evictIfNeeded(options?: {
    freeAtLeastBytes?: number;
  }): Promise<{ removedFiles: number; remainingBytes: number }> {
    if (this.evictionRunning) {
      return { removedFiles: 0, remainingBytes: 0 };
    }
    this.evictionRunning = true;
    try {
      const nowMs = this.now();
      const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      let removedFiles = 0;
      for (const size of ALLOWED_TMDB_IMAGE_SIZES) {
        const dir = path.join(/*turbopackIgnore: true*/ this.rootAbs, size);
        let names: string[];
        try {
          names = await readdir(/*turbopackIgnore: true*/ dir);
        } catch {
          continue;
        }
        for (const name of names) {
          const filePath = path.join(/*turbopackIgnore: true*/ dir, name);
          try {
            const st = await stat(/*turbopackIgnore: true*/ filePath);
            if (!st.isFile()) continue;
            if (name.includes(".tmp-")) {
              if (nowMs - st.mtimeMs >= ABANDONED_TMP_MAX_AGE_MS) {
                try {
                  await unlink(/*turbopackIgnore: true*/ filePath);
                  removedFiles += 1;
                } catch {
                  // ignore concurrent unlink
                }
              }
              continue;
            }
            entries.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
            totalBytes += st.size;
          } catch {
            // file may have been removed concurrently
          }
        }
      }
      const hasForcedFree = options?.freeAtLeastBytes !== undefined && options.freeAtLeastBytes > 0;
      const targetBytes = hasForcedFree
        ? Math.max(0, totalBytes - options.freeAtLeastBytes!)
        : Math.floor(this.maxBytes * EVICT_HIGH_WATER_RATIO);
      const shouldEvict = hasForcedFree ? totalBytes > targetBytes : totalBytes > this.maxBytes;
      if (!shouldEvict) {
        return { removedFiles, remainingBytes: totalBytes };
      }
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of entries) {
        if (totalBytes <= targetBytes) break;
        try {
          await unlink(/*turbopackIgnore: true*/ entry.filePath);
          totalBytes -= entry.size;
          removedFiles += 1;
        } catch {
          // ignore concurrent unlink
        }
      }
      return { removedFiles, remainingBytes: totalBytes };
    } finally {
      this.evictionRunning = false;
    }
  }

  async getOrFetch(size: string, fileName: string): Promise<LocalTmdbImageResult> {
    if (this.signal?.aborted) return { kind: "upstream_error" };
    if (!isAllowedTmdbImageSize(size) || !isSafeTmdbImageFileName(fileName)) {
      return { kind: "invalid" };
    }
    const nowMs = this.now();
    const filePath = this.resolveSafePath(size, fileName);

    // 1. Local disk fast path (0 external network requests, ~2ms)
    const diskHit = await this.readFromDisk(filePath, nowMs);
    if (this.signal?.aborted) return { kind: "upstream_error" };
    if (diskHit) {
      return diskHit;
    }

    // 2. Short negative cooldown for confirmed-404 images
    const key = `${size}/${fileName}`;
    const nfUntil = this.notFoundUntil.get(key);
    if (nfUntil !== undefined) {
      if (nowMs < nfUntil) {
        return { kind: "not_found" };
      }
      this.notFoundUntil.delete(key);
    }

    // 3. Single-flight coalescing across concurrent page/player image requests
    const existingJob = this.inFlight.get(key);
    if (existingJob) {
      return existingJob;
    }

    if (this.explicitImageBaseUrl && this.isProxyBlocked(nowMs)) {
      return { kind: "upstream_error" };
    }
    if (!this.explicitImageBaseUrl && this.isDirectBlocked(nowMs) && this.isProxyBlocked(nowMs)) {
      return { kind: "upstream_error" };
    }

    let job!: Promise<LocalTmdbImageResult>;
    job = (async (): Promise<LocalTmdbImageResult> => {
      try {
        if (this.explicitImageBaseUrl) {
          const explicitUrl = `${this.explicitImageBaseUrl}/${size}/${fileName}`;
          const res = await this.fetchFromUrl(explicitUrl, this.proxyTimeoutMs);
          if (res.kind === "ok") {
            return await this.finishUpstreamSuccess(filePath, res, "explicit");
          }
          if (res.kind === "rate_limited") {
            this.proxyRateLimitUntilMs = Math.max(this.proxyRateLimitUntilMs, this.now() + res.retryAfterMs);
            return { kind: "upstream_error" };
          }
          if (res.kind === "not_found") {
            this.recordNotFound(key, this.now());
            return { kind: "not_found" };
          }
          return { kind: "upstream_error" };
        }

        // Direct-first: users with overseas network or local proxy hit TMDB CDN directly
        // with 0 hits on the author-hosted Worker.
        const currentNow = this.now();
        let directConfirmedNotFound = false;
        let directAttempted = false;
        if (!this.isDirectBlocked(currentNow)) {
          directAttempted = true;
          const directUrl = `${TMDB_DIRECT_IMAGE_BASE_URL}/${size}/${fileName}`;
          const directRes = await this.fetchFromUrl(directUrl, this.directTimeoutMs);
          if (directRes.kind === "ok") {
            this.directCooldownUntilMs = 0;
            return await this.finishUpstreamSuccess(filePath, directRes, "direct");
          }
          if (directRes.kind === "not_found") {
            directConfirmedNotFound = true;
          } else if (directRes.kind === "rate_limited") {
            this.directRateLimitUntilMs = Math.max(this.directRateLimitUntilMs, this.now() + directRes.retryAfterMs);
          } else if (directRes.kind === "rejected") {
            // Per-image rejection (oversized / empty) leaves direct enabled and skips proxy.
            return { kind: "upstream_error" };
          } else if (directRes.kind === "failed") {
            // Timeout, reset, or ISP hijack page → enter cooldown so mainland users skip
            // waiting 1.8s on every subsequent cold poster.
            this.directCooldownUntilMs = Math.max(this.directCooldownUntilMs, this.now() + this.directCooldownMs);
          }
        }

        if (this.isProxyBlocked(this.now())) return { kind: "upstream_error" };
        // Proxy fallback: fetch ONCE through tmdb-proxy, then persist permanently to disk.
        const proxySize = mapSizeForTmdbProxy(size);
        const proxyUrl = `${this.proxyBaseOrigin}/img/t/p/${proxySize}/${fileName}`;
        const proxyRes = await this.fetchFromUrl(proxyUrl, this.proxyTimeoutMs);
        if (proxyRes.kind === "ok") {
          return await this.finishUpstreamSuccess(filePath, proxyRes, "proxy");
        }
        if (proxyRes.kind === "rate_limited") {
          this.proxyRateLimitUntilMs = Math.max(this.proxyRateLimitUntilMs, this.now() + proxyRes.retryAfterMs);
          return { kind: "upstream_error" };
        }
        if (proxyRes.kind === "not_found") {
          // Only treat as authoritative 404 when corroborated by both channels (or when direct
          // was skipped due to active GFW cooldown); a direct transient failure + proxy 404
          // surfaces as upstream_error so transient reachability issues don't turn into false 404s.
          if (directConfirmedNotFound || !directAttempted) {
            this.recordNotFound(key, this.now());
            return { kind: "not_found" };
          }
          return { kind: "upstream_error" };
        }
        return { kind: "upstream_error" };
      } finally {
        if (this.inFlight.get(key) === job) this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, job);
    return job;
  }
}
