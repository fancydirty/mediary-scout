import {
  MODELS_CATALOG_KV_KEY,
  MODELS_CATALOG_TTL_SECONDS,
  MODELS_DEV_URL,
  distillModelsDevPayload,
} from "./models-catalog";

const TMDB_ORIGIN = "https://api.themoviedb.org/3";
const TMDB_IMAGE_ORIGIN = "https://image.tmdb.org";

// Poster & backdrop image proxy: image.tmdb.org is GFW-blocked for mainland visitors,
// so the landing site and self-hosted local image caches fetch posters (w154/w185/w342/w500)
// and backdrops/stills (w1280) through the worker. Tight shape allowlist prevents open-proxy abuse.
const IMG_PATH_RE = /^t\/p\/(w154|w185|w342|w500|w1280)\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/;

// Only the metadata read paths the app actually uses — keeps the worker from
// being abusable as a general HTTP proxy. Prefix match after the leading slash.
const ALLOWED_PREFIXES = ["movie/", "tv/", "search/", "discover/", "find/", "genre/", "configuration", "trending/"];

const CORS_ALLOWED_ORIGINS = new Set([
  "https://mediaryscout.app",
  "https://demo.mediaryscout.app",
  // Old .sbs origins kept during the domain transition (will 301 to mediaryscout.app).
  "https://mediary.dirtyfancy.sbs",
  "https://demo.dirtyfancy.sbs",
  "http://localhost:8788",
  "http://127.0.0.1:8788",
]);

function corsHeadersFor(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin"); // case-insensitive per Fetch spec
  if (origin !== null && CORS_ALLOWED_ORIGINS.has(origin)) {
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }
  // Vary must be emitted for ANY request carrying an Origin, even when no ACAO
  // is granted — caches must know the response differs by origin (CORS spec).
  return origin !== null ? { Vary: "Origin" } : {};
}

export const MOVIE_TTL_SECONDS = 30 * 24 * 60 * 60;          // 30d: movie metadata is effectively static
export const TV_CREDITS_TTL_SECONDS = 7 * 24 * 60 * 60;      // 7d: TV credits/genre/config rarely change
export const TV_SEASON_TTL_SECONDS = 6 * 60 * 60;            // 6h: season episodes & stills
export const SHORT_TTL_SECONDS = 2 * 60 * 60;                // 2h: patrol series info, search, discover

/** 2026-07-16 incident: TMDB's origin flapped (hangs + instant 504s) for 1h+ and
 *  the worker — whose origin fetch had NO timeout — stalled every live path with
 *  it. Absorption contract: bound the origin fetch, and keep every cached body
 *  around past its freshness window so an outage degrades to stale data instead
 *  of an error. Stale is only served when origin is outage-shaped (network
 *  failure/timeout/5xx/429) — semantic answers like 404 pass through. */
export const STALE_TAIL_SECONDS = 14 * 24 * 60 * 60;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 3500; // below the app client's 4.5s budget
const MAX_JSON_EDGE_TTL_SECONDS = 24 * 60 * 60; // cap edge cache entry at 24h

function edgeCacheOriginFor(request: Request): string {
  return new URL(request.url).origin;
}

/** Lightweight per-IP fixed-window rate limiter inside the Worker isolate to stop
 *  runaway client loops or scrapers from burning Worker/KV quotas while remaining
 *  invisible to legitimate self-hosted instances. */
export interface RateLimitConfig {
  windowMs: number;
  jsonMaxPerWindow: number;
  imgMaxPerWindow: number;
}

export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  windowMs: 5 * 60 * 1000, // 5 minutes
  jsonMaxPerWindow: 600,   // 2 req/s sustained per IP
  imgMaxPerWindow: 1500,   // 5 req/s sustained per IP
};

interface RateBucket {
  resetAtMs: number;
  count: number;
}

interface RateDomain {
  buckets: Map<string, RateBucket>;
  /** When full of active buckets, remember the earliest expiry so subsequent unknown callers
   *  reject in O(1) without rescanning all MAX_RATE_BUCKETS entries on every request. */
  fullUntilMs: number;
}

const MAX_RATE_BUCKETS_PER_DOMAIN = 5_000;

export class IsolateRateLimiter {
  private readonly domains = new Map<string, RateDomain>();
  private readonly maxBucketsPerDomain: number;

  constructor(maxBucketsPerDomain: number = MAX_RATE_BUCKETS_PER_DOMAIN) {
    this.maxBucketsPerDomain = maxBucketsPerDomain;
  }

  check(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const colonIdx = key.indexOf(":");
    const domainName = colonIdx > 0 ? key.slice(0, colonIdx) : "default";
    let domain = this.domains.get(domainName);
    if (!domain) {
      domain = { buckets: new Map<string, RateBucket>(), fullUntilMs: 0 };
      this.domains.set(domainName, domain);
    }

    const existing = domain.buckets.get(key);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (!existing && domain.buckets.size >= this.maxBucketsPerDomain) {
        if (nowMs < domain.fullUntilMs) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((domain.fullUntilMs - nowMs) / 1000)),
          };
        }
        // Evict ONLY expired buckets; never evict an active client's bucket (otherwise IP churn
        // could reset rate limits). If still full of active buckets, fail closed briefly.
        let earliestResetMs = nowMs + windowMs;
        for (const [k, b] of domain.buckets) {
          if (nowMs >= b.resetAtMs) {
            domain.buckets.delete(k);
          } else if (b.resetAtMs < earliestResetMs) {
            earliestResetMs = b.resetAtMs;
          }
        }
        if (domain.buckets.size >= this.maxBucketsPerDomain) {
          domain.fullUntilMs = earliestResetMs;
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((earliestResetMs - nowMs) / 1000)),
          };
        }
        domain.fullUntilMs = 0;
      }
      domain.buckets.set(key, { resetAtMs: nowMs + windowMs, count: 1 });
      return { allowed: true };
    }
    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
      };
    }
    existing.count += 1;
    return { allowed: true };
  }
}

const defaultIsolateRateLimiter = new IsolateRateLimiter();

export interface EdgeCacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

/** KV value envelope. Legacy entries are the raw TMDB body (a JSON object with
 *  none of these fields) — parseEnvelope returns null for them and they serve
 *  as fresh until their own physical TTL cycles them out. */
interface CacheEnvelope {
  v: 1;
  freshUntil: number; // epoch ms
  body: string;
}

function parseEnvelope(raw: string): CacheEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { v?: unknown }).v === 1 &&
      typeof (parsed as { freshUntil?: unknown }).freshUntil === "number" &&
      typeof (parsed as { body?: unknown }).body === "string"
    ) {
      return parsed as unknown as CacheEnvelope;
    }
  } catch {
    // Not JSON at all — fall through.
  }
  // Reaching here usually means a LEGACY value: a raw TMDB body, which is valid
  // JSON but fails the envelope shape check above (no v/freshUntil/body).
  return null;
}

function envelopeFor(body: string, freshTtlSeconds: number, nowMs: number): string {
  const envelope: CacheEnvelope = { v: 1, freshUntil: nowMs + freshTtlSeconds * 1000, body };
  return JSON.stringify(envelope);
}

const TV_SEASON_PATH_RE = /^tv\/\d+\/season\/\d+(?:\/|$)/;
const TV_DETAIL_PATH_RE = /^tv\/\d+$/;

const PERSON_DETAIL_PATH_RE = /^person\/[1-9]\d*$/;
const PERSON_ALLOWED_LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/;

function isAllowedPersonRequest(path: string, searchParams: URLSearchParams): boolean {
  if (!PERSON_DETAIL_PATH_RE.test(path)) return false;
  const seen = new Set<string>();
  for (const [key, value] of searchParams.entries()) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "language") {
      if (!PERSON_ALLOWED_LANG_RE.test(value)) return false;
    } else if (key === "append_to_response") {
      if (value !== "combined_credits") return false;
    } else {
      return false;
    }
  }
  return true;
}

function ttlForRequest(path: string, key: string): number {
  if (path.startsWith("movie/")) return MOVIE_TTL_SECONDS;
  if (path.startsWith("genre/") || path === "configuration" || path.startsWith("configuration/")) {
    return TV_CREDITS_TTL_SECONDS;
  }
  if (PERSON_DETAIL_PATH_RE.test(path)) return TV_CREDITS_TTL_SECONDS;
  if (TV_SEASON_PATH_RE.test(path)) return TV_SEASON_TTL_SECONDS;
  if (TV_DETAIL_PATH_RE.test(path)) {
    const queryIdx = key.indexOf("?");
    if (queryIdx !== -1 && new URLSearchParams(key.slice(queryIdx + 1)).get("append_to_response") === "credits") {
      return TV_CREDITS_TTL_SECONDS;
    }
  }
  return SHORT_TTL_SECONDS;
}

/** Stable cache key: path + query with keys sorted (剔除 auth 无关顺序差异). */
function cacheKeyFor(request: Request): string {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/+/, "");
  const entries = [...url.searchParams.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const qs = new URLSearchParams(entries).toString();
  return qs ? `${path}?${qs}` : path;
}

const TRENDING_TTL_SECONDS = 25 * 60 * 60; // > 24h 刷新间隔,断刷时兜底一小时

/** Last-calendar-year floor (rolls yearly): the anime feed shows RECENT seasons,
 *  not TMDB's all-time-popularity classics (全职猎人1999/死神2004…). MUST match
 *  apps/web/lib/trending.ts animeFirstAirDateFloor. */
export function animeFirstAirDateFloor(now: Date = new Date()): string {
  return `${now.getUTCFullYear() - 1}-01-01`;
}

/** The three discovery feeds the search page shows, aligned to 电影/剧集/动漫.
 *  Movie/TV are TMDB weekly trending. Anime has no "trending" endpoint, so it's
 *  discover/tv (日语动画) with a ROLLING first_air_date.gte (recent seasons only —
 *  bare popularity.desc surfaces decade-old classics) + vote_count.gte=50 +
 *  include_adult=false (mainstream, drops 里番/borderline). The Cron warms these
 *  and the frontend reads the SAME feed — the contract is that the PARAM SET
 *  (names+values) matches apps/web/lib/trending.ts trendingFeedQuery for the same
 *  `now`; ORDER does not matter (cacheKeyFor sorts both sides before keying). */
export function getTrendingFeeds(now: Date = new Date()): string[] {
  const floor = animeFirstAirDateFloor(now);
  return [
    "trending/movie/week?language=zh-CN",
    "trending/tv/week?language=zh-CN",
    `discover/tv?first_air_date.gte=${floor}&include_adult=false&language=zh-CN&sort_by=popularity.desc&vote_count.gte=50&with_genres=16&with_original_language=ja`,
  ];
}

/** Is this request one of the daily-cadence feeds? A reactive MISS on one must
 *  cache with the daily TTL (else a feed that fell out of KV re-hits TMDB every
 *  hour — ttlForPath gives non-movie paths 1h). Feed-specific: an ordinary
 *  discover/tv call keeps its short TTL. Computed per-call (feeds roll by date). */
function isTrendingFeedRequest(key: string, now: Date = new Date()): boolean {
  return getTrendingFeeds(now).some((feed) => cacheKeyFor(new Request(`https://proxy/${feed}`)) === key);
}

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export type OriginFetchOutcome =
  | { ok: true; status: number; body: string }
  | { ok: false; status: null; errorKind: string };

const defaultSingleflight = new Map<string, Promise<OriginFetchOutcome>>();

function runSingleflight<T>(
  map: Map<string, Promise<T>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const promise = fn().finally(() => {
    if (map.get(key) === promise) {
      map.delete(key);
    }
  });
  map.set(key, promise);
  return promise;
}

export interface HandleTmdbProxyDeps {
  request: Request;
  kv: KvLike;
  token: string;
  /** Optional additional TMDB read tokens rotated on 429 for extra concurrency headroom. */
  extraTokens?: readonly string[];
  /** Optional Cloudflare Cache API (`caches.default`) layer checked before KV & image origin. */
  edgeCache?: EdgeCacheLike;
  /** Optional `ctx.waitUntil` hook for non-blocking edge/KV cache writes & SWR revalidation. */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Optional per-isolate singleflight map coalescing concurrent identical origin misses/refreshes. */
  singleflight?: Map<string, Promise<OriginFetchOutcome>>;
  /** Optional per-IP rate limiter override (defaults to the isolate-scoped limiter). */
  rateLimiter?: IsolateRateLimiter;
  rateLimitConfig?: RateLimitConfig;
  originFetch?: typeof fetch;
  /** Bound on the origin fetch (default 3.5s — below the app client's 4.5s). */
  upstreamTimeoutMs?: number;
  /** Clock (epoch ms) for envelope freshness; injectable for tests. */
  now?: () => number;
}

function pathOf(request: Request): string {
  return new URL(request.url).pathname.replace(/^\/+/, "");
}

function isAllowed(path: string, requestUrl?: URL): boolean {
  if (ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))) {
    return true;
  }
  if (requestUrl && isAllowedPersonRequest(path, requestUrl.searchParams)) {
    return true;
  }
  return false;
}

function buildTokenPool(primary: string, extra?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [primary, ...(extra ?? [])]) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function scheduleBg(waitUntil: ((p: Promise<unknown>) => void) | undefined, p: Promise<unknown>): void {
  const safe = p.catch(() => undefined);
  if (waitUntil) {
    waitUntil(safe);
  }
}

async function persistKv(
  kv: KvLike,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  key: string,
  value: string,
  options: { expirationTtl: number },
): Promise<void> {
  const write = kv.put(key, value, options).catch(() => undefined);
  if (waitUntil) {
    waitUntil(write);
    return;
  }
  await write;
}

function isSearchPath(path: string): boolean {
  return path === "search" || path.startsWith("search/");
}

/**
 * Path-aware Stale-While-Revalidate eligibility:
 * Static/semi-static metadata (`movie/*`, `genre/*`, `configuration`, daily `trending/*` feeds)
 * serve expired KV envelopes immediately (`X-Cache: SWR`) while refreshing in `ctx.waitUntil`.
 * `tv/*` detail & season paths MUST revalidate synchronously on expiry so scheduled patrol
 * never misses a newly aired episode!
 */
function isSwrEligiblePath(path: string, key: string): boolean {
  if (path.startsWith("movie/")) return true;
  if (path.startsWith("genre/") || path === "configuration" || path.startsWith("configuration/")) {
    return true;
  }
  if (isTrendingFeedRequest(key)) return true;
  return false;
}

function putJsonEdgeCache(
  edgeCache: EdgeCacheLike | undefined,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  cacheKeyUrl: string,
  body: string,
  freshnessSeconds: number,
): void {
  if (!edgeCache) return;
  const edgeTtl = Math.min(MAX_JSON_EDGE_TTL_SECONDS, Math.floor(freshnessSeconds));
  if (edgeTtl < 1) return;
  const edgeRes = new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json;charset=utf-8",
      "Cache-Control": `public, max-age=${edgeTtl}`,
    },
  });
  scheduleBg(waitUntil, edgeCache.put(cacheKeyUrl, edgeRes));
}

/** Binary passthrough for poster images backed by the POP edge cache (`caches.default`)
 *  when available. Never caches non-200 responses or empty HEAD bodies. */
async function handleImageProxy(
  edgeOrigin: string,
  rest: string,
  method: "GET" | "HEAD",
  originFetch: typeof fetch,
  timeoutMs: number,
  edgeCache?: EdgeCacheLike,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  if (!IMG_PATH_RE.test(rest)) {
    return new Response(method === "HEAD" ? null : "Not Found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const cacheKeyUrl = `${edgeOrigin}/__edge-cache/img/${rest}`;
  if (edgeCache) {
    const edgeHit = await edgeCache.match(cacheKeyUrl).catch(() => undefined);
    if (edgeHit && edgeHit.status === 200) {
      const hitHeaders: Record<string, string> = {
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Cache": "EDGE-HIT",
      };
      const ct = edgeHit.headers.get("Content-Type");
      if (ct !== null) hitHeaders["Content-Type"] = ct;
      const cl = edgeHit.headers.get("Content-Length");
      if (cl !== null) hitHeaders["Content-Length"] = cl;
      if (method === "HEAD") {
        await edgeHit.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 200, headers: hitHeaders });
      }
      return new Response(edgeHit.body, { status: 200, headers: hitHeaders });
    }
  }

  let originResponse: Response;
  try {
    originResponse = await originFetch(`${TMDB_IMAGE_ORIGIN}/${rest}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return new Response(method === "HEAD" ? null : "Bad Gateway", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const contentLength = originResponse.headers.get("Content-Length");
  const isCacheable200 = originResponse.status === 200 && contentLength !== "0";
  const headers: Record<string, string> = {
    "Cache-Control": isCacheable200 ? "public, max-age=31536000, immutable" : "no-store",
  };
  const contentType = originResponse.headers.get("Content-Type");
  if (contentType !== null) {
    headers["Content-Type"] = contentType;
  }
  if (contentLength !== null) {
    headers["Content-Length"] = contentLength;
  }
  if (method === "HEAD") {
    await originResponse.body?.cancel().catch(() => undefined);
    return new Response(null, { status: originResponse.status, headers });
  }
  const response = new Response(originResponse.body, { status: originResponse.status, headers });
  if (edgeCache && isCacheable200) {
    scheduleBg(waitUntil, edgeCache.put(cacheKeyUrl, response.clone()));
  }
  return response;
}

const MODELS_UPSTREAM_TIMEOUT_MS = 8_000;

async function fetchModelsDistilled(
  originFetch: typeof fetch,
  now: () => number,
): Promise<OriginFetchOutcome> {
  try {
    const originResponse = await originFetch(MODELS_DEV_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(MODELS_UPSTREAM_TIMEOUT_MS),
    });
    if (!originResponse.ok) {
      return { ok: true, status: originResponse.status, body: "" };
    }
    const rawJson: unknown = await originResponse.json();
    const distilled = distillModelsDevPayload(rawJson, new Date(now()).toISOString());
    return { ok: true, status: 200, body: JSON.stringify(distilled) };
  } catch (error) {
    return {
      ok: false,
      status: null,
      errorKind: error instanceof Error ? error.name : "unknown",
    };
  }
}

async function handleModelsCatalog(
  request: Request,
  edgeOrigin: string,
  kv: KvLike,
  originFetch: typeof fetch,
  now: () => number,
  singleflight: Map<string, Promise<OriginFetchOutcome>>,
  edgeCache?: EdgeCacheLike,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  const edgeKey = `${edgeOrigin}/__edge-cache/${MODELS_CATALOG_KV_KEY}`;
  if (edgeCache) {
    const edgeHit = await edgeCache.match(edgeKey).catch(() => undefined);
    if (edgeHit && edgeHit.status === 200) {
      return new Response(edgeHit.body, {
        status: 200,
        headers: jsonHeaders("EDGE-HIT", request),
      });
    }
  }

  const cachedRaw = await kv.get(MODELS_CATALOG_KV_KEY);
  let staleBody: string | null = null;
  if (cachedRaw !== null) {
    const cached = parseEnvelope(cachedRaw);
    const currentNow = now();
    if (cached === null || currentNow < cached.freshUntil) {
      const body = cached === null ? cachedRaw : cached.body;
      if (cached !== null) {
        putJsonEdgeCache(edgeCache, waitUntil, edgeKey, body, (cached.freshUntil - currentNow) / 1000);
      }
      return new Response(body, { status: 200, headers: jsonHeaders("HIT", request) });
    }
    staleBody = cached.body;
  }

  if (staleBody !== null && waitUntil) {
    const bgRefresh = runSingleflight(singleflight, `models:${MODELS_CATALOG_KV_KEY}`, () =>
      fetchModelsDistilled(originFetch, now),
    ).then(async (outcome) => {
      if (outcome.ok && outcome.status === 200) {
        await kv.put(MODELS_CATALOG_KV_KEY, envelopeFor(outcome.body, MODELS_CATALOG_TTL_SECONDS, now()), {
          expirationTtl: MODELS_CATALOG_TTL_SECONDS + STALE_TAIL_SECONDS,
        });
        putJsonEdgeCache(edgeCache, undefined, edgeKey, outcome.body, MODELS_CATALOG_TTL_SECONDS);
      }
    });
    scheduleBg(waitUntil, bgRefresh);
    return new Response(staleBody, { status: 200, headers: jsonHeaders("SWR", request) });
  }

  const outcome = await runSingleflight(singleflight, `models:${MODELS_CATALOG_KV_KEY}`, () =>
    fetchModelsDistilled(originFetch, now),
  );
  if (outcome.ok && outcome.status === 200) {
    await persistKv(
      kv,
      waitUntil,
      MODELS_CATALOG_KV_KEY,
      envelopeFor(outcome.body, MODELS_CATALOG_TTL_SECONDS, now()),
      { expirationTtl: MODELS_CATALOG_TTL_SECONDS + STALE_TAIL_SECONDS },
    );
    putJsonEdgeCache(edgeCache, waitUntil, edgeKey, outcome.body, MODELS_CATALOG_TTL_SECONDS);
    return new Response(outcome.body, { status: 200, headers: jsonHeaders("MISS", request) });
  }

  if (staleBody !== null) {
    return new Response(staleBody, { status: 200, headers: jsonHeaders("STALE", request) });
  }
  return new Response(JSON.stringify({ error: "models_catalog_unreachable" }), {
    status: 504,
    headers: jsonHeaders("MISS", request),
  });
}

function jsonHeaders(
  cache: "EDGE-HIT" | "HIT" | "MISS" | "STALE" | "SWR",
  request: Request,
): Record<string, string> {
  return { "Content-Type": "application/json;charset=utf-8", "X-Cache": cache, ...corsHeadersFor(request) };
}

async function fetchTmdbOriginOnce(
  key: string,
  tokens: readonly string[],
  originFetch: typeof fetch,
  timeoutMs: number,
): Promise<OriginFetchOutcome> {
  const originUrl = `${TMDB_ORIGIN}/${key}`;
  const startIdx = tokens.length > 1 ? hashString(key) % tokens.length : 0;
  const upstreamDeadlineSignal = AbortSignal.timeout(timeoutMs);
  const maxAttempts = Math.min(2, Math.max(1, tokens.length));

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const activeToken = tokens[(startIdx + attempt) % tokens.length] ?? "";
    try {
      const originResponse = await originFetch(originUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${activeToken}`,
          "Content-Type": "application/json;charset=utf-8",
        },
        signal: upstreamDeadlineSignal,
      });
      const body = await originResponse.text();
      if (originResponse.status === 429 && attempt + 1 < maxAttempts) {
        continue;
      }
      return { ok: true, status: originResponse.status, body };
    } catch (error) {
      return {
        ok: false,
        status: null,
        errorKind: error instanceof Error ? error.name : "unknown",
      };
    }
  }
  return { ok: false, status: null, errorKind: "unknown" };
}

export async function handleTmdbProxy(deps: HandleTmdbProxyDeps): Promise<Response> {
  const { request, token } = deps;
  const originFetch = deps.originFetch ?? fetch;

  const path = pathOf(request);
  const isImagePath = path.startsWith("img/");

  if (request.method !== "GET" && !(request.method === "HEAD" && isImagePath)) {
    // CORS on error branches: without ACAO an allowlisted origin sees an opaque
    // CORS TypeError instead of an inspectable 405/404 (debuggability, not caching).
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...corsHeadersFor(request), Allow: isImagePath ? "GET, HEAD" : "GET" },
    });
  }

  const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  // Gentle per-IP rate limiting when Cloudflare passes CF-Connecting-IP.
  const clientIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (clientIp) {
    const limiter = deps.rateLimiter ?? defaultIsolateRateLimiter;
    const cfg = deps.rateLimitConfig ?? DEFAULT_RATE_LIMIT_CONFIG;
    const bucketKey = `${isImagePath ? "img" : "json"}:${clientIp}`;
    const limit = isImagePath ? cfg.imgMaxPerWindow : cfg.jsonMaxPerWindow;
    const verdict = limiter.check(bucketKey, limit, cfg.windowMs, now());
    if (!verdict.allowed) {
      return new Response(JSON.stringify({ error: "rate_limited", retryAfterSec: verdict.retryAfterSec }), {
        status: 429,
        headers: {
          "Content-Type": "application/json;charset=utf-8",
          "Retry-After": String(verdict.retryAfterSec),
          "Cache-Control": "no-store",
          ...corsHeadersFor(request),
        },
      });
    }
  }

  const edgeOrigin = edgeCacheOriginFor(request);
  const singleflight = deps.singleflight ?? defaultSingleflight;
  if (path === "models" || path === "models/") {
    return handleModelsCatalog(
      request,
      edgeOrigin,
      deps.kv,
      originFetch,
      now,
      singleflight,
      deps.edgeCache,
      deps.waitUntil,
    );
  }
  if (isImagePath) {
    return handleImageProxy(
      edgeOrigin,
      path.slice("img/".length),
      request.method === "HEAD" ? "HEAD" : "GET",
      originFetch,
      timeoutMs,
      deps.edgeCache,
      deps.waitUntil,
    );
  }
  if (!isAllowed(path, new URL(request.url))) {
    return new Response("Not Found", { status: 404, headers: corsHeadersFor(request) });
  }

  const key = cacheKeyFor(request);
  const jsonEdgeKey = `${edgeOrigin}/__edge-cache/api/${key}`;
  const searchOnlyAtEdge = isSearchPath(path);

  // 1. Check POP edge cache BEFORE KV (0 KV read cost for hot titles, trending feeds, & search queries).
  if (deps.edgeCache) {
    const edgeHit = await deps.edgeCache.match(jsonEdgeKey).catch(() => undefined);
    if (edgeHit && edgeHit.status === 200) {
      return new Response(edgeHit.body, {
        status: 200,
        headers: jsonHeaders("EDGE-HIT", request),
      });
    }
  }

  // 2. Check Cloudflare KV shared cache (SKIPPED for high-cardinality `search/*` to preserve 0 KV write/read quota).
  let staleBody: string | null = null;
  if (!searchOnlyAtEdge) {
    const cachedRaw = await deps.kv.get(key);
    if (cachedRaw !== null) {
      const cached = parseEnvelope(cachedRaw);
      const currentNow = now();
      if (cached === null || currentNow < cached.freshUntil) {
        const body = cached === null ? cachedRaw : cached.body;
        // Only populate edge cache for v1 envelopes with a known `freshUntil`; legacy raw KV
        // entries lack an embedded expiry so caching them at edge could outlive KV expiration.
        if (cached !== null) {
          putJsonEdgeCache(
            deps.edgeCache,
            deps.waitUntil,
            jsonEdgeKey,
            body,
            (cached.freshUntil - currentNow) / 1000,
          );
        }
        return new Response(body, {
          status: 200,
          headers: jsonHeaders("HIT", request),
        });
      }
      staleBody = cached.body;
    }
  }

  const tokens = buildTokenPool(token, deps.extraTokens);
  const ttl = isTrendingFeedRequest(key) ? TRENDING_TTL_SECONDS : ttlForRequest(path, key);

  // 2b. Path-aware Stale-While-Revalidate (`movie/*`, `genre/*`, `configuration`, `trending/*`):
  //     Serve stale envelope immediately (~2ms) and refresh origin + KV + Edge in `ctx.waitUntil`.
  //     `tv/*` paths intentionally skip SWR so patrol always sees newly aired episodes immediately!
  if (staleBody !== null && deps.waitUntil && isSwrEligiblePath(path, key)) {
    const bgRefresh = runSingleflight(singleflight, `tmdb:${key}`, () =>
      fetchTmdbOriginOnce(key, tokens, originFetch, timeoutMs),
    ).then(async (outcome) => {
      if (outcome.ok && outcome.status >= 200 && outcome.status < 300) {
        await deps.kv.put(key, envelopeFor(outcome.body, ttl, now()), {
          expirationTtl: ttl + STALE_TAIL_SECONDS,
        });
        putJsonEdgeCache(deps.edgeCache, undefined, jsonEdgeKey, outcome.body, ttl);
      }
    });
    scheduleBg(deps.waitUntil, bgRefresh);
    return new Response(staleBody, { status: 200, headers: jsonHeaders("SWR", request) });
  }

  // 3. Fetch TMDB origin via per-isolate Singleflight (coalesces concurrent bursts on the same key).
  const outcome = await runSingleflight(singleflight, `tmdb:${key}`, () =>
    fetchTmdbOriginOnce(key, tokens, originFetch, timeoutMs),
  );

  if (!outcome.ok) {
    if (staleBody !== null) {
      return new Response(staleBody, { status: 200, headers: jsonHeaders("STALE", request) });
    }
    console.error(`tmdb origin fetch failed for ${key.split("?")[0]}: ${outcome.errorKind}`);
    const reason = outcome.errorKind === "TimeoutError" ? "timeout" : "network";
    return new Response(JSON.stringify({ error: "tmdb_upstream_unreachable", reason }), {
      status: 504,
      headers: jsonHeaders("MISS", request),
    });
  }

  if (outcome.status < 200 || outcome.status >= 300) {
    // Outage-shaped statuses degrade to stale; semantic answers (404 …) pass through.
    if (staleBody !== null && (outcome.status >= 500 || outcome.status === 429)) {
      return new Response(staleBody, { status: 200, headers: jsonHeaders("STALE", request) });
    }
    return new Response(outcome.body, {
      status: outcome.status,
      headers: jsonHeaders("MISS", request),
    });
  }

  if (!searchOnlyAtEdge) {
    await persistKv(
      deps.kv,
      deps.waitUntil,
      key,
      envelopeFor(outcome.body, ttl, now()),
      { expirationTtl: ttl + STALE_TAIL_SECONDS },
    );
  }
  putJsonEdgeCache(deps.edgeCache, deps.waitUntil, jsonEdgeKey, outcome.body, ttl);
  return new Response(outcome.body, { status: 200, headers: jsonHeaders("MISS", request) });
}

export interface RunScheduledRefreshDeps {
  kv: KvLike;
  token: string;
  originFetch?: typeof fetch;
  /** Bound per feed fetch — one hung feed must not eat the cron invocation. */
  upstreamTimeoutMs?: number;
  now?: () => number;
}

/** Daily Cron: pre-warm each feed's KV entry so NO user open triggers a TMDB
 *  request. Computes the key via the proxy's own cacheKeyFor (through a synthetic
 *  Request), so it is byte-identical to what handleTmdbProxy derives for the same
 *  feed. A feed whose origin fetch fails or throws is skipped — its prior KV value
 *  (if any) lives on under its TTL, and one bad feed never aborts the others. */
export async function runScheduledRefresh(deps: RunScheduledRefreshDeps): Promise<void> {
  const originFetch = deps.originFetch ?? fetch;
  const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  for (const feed of getTrendingFeeds()) {
    const key = cacheKeyFor(new Request(`https://proxy/${feed}`));
    try {
      const originResponse = await originFetch(`${TMDB_ORIGIN}/${key}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${deps.token}`, "Content-Type": "application/json;charset=utf-8" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!originResponse.ok) {
        continue;
      }
      const body = await originResponse.text();
      await deps.kv.put(key, envelopeFor(body, TRENDING_TTL_SECONDS, now()), {
        expirationTtl: TRENDING_TTL_SECONDS + STALE_TAIL_SECONDS,
      });
    } catch {
      // network hiccup on one feed must not abort the rest
    }
  }
}

export interface RunScheduledModelsRefreshDeps {
  kv: KvLike;
  originFetch?: typeof fetch;
  now?: () => number;
}

/** Daily Cron: pre-warm the distilled `models.dev` catalog into KV so Mainland China
 *  instances get instant hits on `GET /models`. */
export async function runScheduledModelsRefresh(deps: RunScheduledModelsRefreshDeps): Promise<void> {
  const originFetch = deps.originFetch ?? fetch;
  const now = deps.now ?? Date.now;
  try {
    const modelsRes = await originFetch(MODELS_DEV_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(MODELS_UPSTREAM_TIMEOUT_MS),
    });
    if (modelsRes.ok) {
      const rawJson: unknown = await modelsRes.json();
      const body = JSON.stringify(distillModelsDevPayload(rawJson, new Date(now()).toISOString()));
      await deps.kv.put(MODELS_CATALOG_KV_KEY, envelopeFor(body, MODELS_CATALOG_TTL_SECONDS, now()), {
        expirationTtl: MODELS_CATALOG_TTL_SECONDS + STALE_TAIL_SECONDS,
      });
    }
  } catch {
    // Keep prior KV snapshot alive under its stale tail
  }
}
