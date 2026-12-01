/**
 * Zero-dependency web search with high-availability fallback for:
 *
 *  1. the search box — plot/memory lookup when TMDB keyword search misses;
 *  2. the acquisition agent — alternate/localized titles & fan-season episode mapping;
 *  3. Muse companion (`webSearchMedia`) — live facts, cast, schedules, reviews.
 *
 * Primary vendors:
 *  - **DeepSeek official Search** (`POST {baseURL}/v1/tools/search`) when the user
 *    configured DeepSeek's official API with their own key;
 *  - **Parallel anonymous Search MCP** (`https://search.parallel.ai/mcp`) otherwise.
 *
 * Fallback chain (when `fallback !== false` and primary fails or returns 0 hits):
 *  - `searxng` (when `MEDIA_TRACK_SEARXNG_URL` is set)
 *  - `wikipedia` (`zh` + `en` MediaWiki search APIs concurrently)
 *  - `bing_rss` (opt-in via `MEDIA_TRACK_WEB_SEARCH_BING_RSS=1`, default OFF)
 *
 * Web evidence is REFERENCE ONLY — never a resource candidate and never proof that
 * a title was acquired.
 */

import {
  MAX_WEB_SEARCH_RESPONSE_BYTES,
  WEB_SEARCH_USER_AGENT,
  WebSearchConfigError,
  WebSearchHttpError,
  WebSearchParseError,
  classifyWebSearchFailure,
  readBoundedWebResponseText,
  resolveEnabledFallbackVendors,
  runFallbackVendorSearch,
} from "./web-search-fallback.js";

export { classifyWebSearchFailure } from "./web-search-fallback.js";

const PARALLEL_MCP_ENDPOINT = "https://search.parallel.ai/mcp";
const DEFAULT_TIMEOUT_MS = 20_000;
const RETRY_MAX_ELAPSED_MS = 5_000;
const RETRY_MIN_REMAINING_MS = 8_000;
const RETRY_BACKOFF_MS = 600;
const MAX_FALLBACK_RESERVE_MS = 8_000;

export interface WebSearchHit {
  title: string;
  url: string;
  /** Model-facing excerpt: the strongest evidence for identity/title claims. */
  snippet: string;
}

export type WebSearchVendor = "deepseek" | "parallel" | "searxng" | "wikipedia" | "bing_rss";
export type WebSearchFailureKind = "timeout" | "network" | "http_transient" | "http" | "parse" | "config";

export interface WebSearchAttempt {
  vendor: WebSearchVendor;
  ok: boolean;
  ms: number;
  hits: number;
  failure?: WebSearchFailureKind;
  status?: number;
}

export interface WebSearchOutcome {
  hits: WebSearchHit[];
  /** Vendor that produced `hits`; null when all failed or all returned 0 hits. */
  vendor: WebSearchVendor | null;
  /** True when `hits` came from a fallback vendor (not deepseek/parallel). */
  degraded: boolean;
  attempts: WebSearchAttempt[];
}

export class WebSearchUnavailableError extends Error {
  override readonly name = "WebSearchUnavailableError";
  constructor(
    readonly kind: WebSearchFailureKind,
    readonly attempts: WebSearchAttempt[],
  ) {
    const primaryStatus = attempts[0]?.status;
    const detail = primaryStatus !== undefined ? `${kind}, status ${primaryStatus}` : kind;
    super(`Web search unavailable (${detail})`);
  }
}

export interface WebSearchOptions {
  /** The user's LLM endpoint + key (Settings → AI 模型). When the endpoint is
   *  DeepSeek's own API we use their search and their key. */
  llmBaseURL?: string;
  llmApiKey?: string;
  /** Total time budget in ms for the whole call (including retry & fallbacks); default 20_000. */
  timeoutMs?: number;
  /** Max hits returned; default 6. */
  limit?: number;
  fetch?: typeof fetch;
  /** Default true; false = primary vendor only (legacy behavior for tests/diagnostics). */
  fallback?: boolean;
  /** Test injection; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

/** Recognize DeepSeek's official API so its own search endpoint is used (their
 *  key, their quota). A self-hosted mirror is NOT DeepSeek — it has no
 *  `/v1/tools/search`, so the anonymous provider stays the right choice there. */
export function isDeepSeekEndpoint(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  let host: string;
  try {
    host = new URL(baseURL.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "api.deepseek.com" || host.endsWith(".deepseek.com");
}

/** Which primary vendor a config resolves to. Exported for diagnostics and tests. */
export function resolveWebSearchVendor(
  options: Pick<WebSearchOptions, "llmBaseURL" | "llmApiKey">,
): "deepseek" | "parallel" {
  const hasKey = (options.llmApiKey ?? "").trim() !== "";
  return hasKey && isDeepSeekEndpoint(options.llmBaseURL) ? "deepseek" : "parallel";
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAttempt(
  vendor: WebSearchVendor,
  fn: () => Promise<WebSearchHit[]>,
): Promise<{ attempt: WebSearchAttempt; hits: WebSearchHit[] }> {
  const t0 = Date.now();
  try {
    const hits = await fn();
    const ms = Math.max(0, Date.now() - t0);
    return {
      attempt: { vendor, ok: true, ms, hits: hits.length },
      hits,
    };
  } catch (err) {
    const ms = Math.max(0, Date.now() - t0);
    const status = err instanceof WebSearchHttpError ? err.status : undefined;
    const failure = classifyWebSearchFailure(err, status);
    return {
      attempt: {
        vendor,
        ok: false,
        ms,
        hits: 0,
        failure,
        ...(status !== undefined ? { status } : {}),
      },
      hits: [],
    };
  }
}

/** Never throws on vendor failures — returns full `attempts` trace for diagnostics. */
export async function webSearchDetailed(
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchOutcome> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { hits: [], vendor: null, degraded: false, attempts: [] };
  }
  // Always read globalThis.fetch dynamically at call time so runtime proxy
  // dispatchers installed by instrumentation take effect.
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const totalBudgetMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const limit = options.limit ?? 6;
  const useFallback = options.fallback ?? true;
  const env = options.env ?? process.env;

  const reserve = useFallback
    ? Math.min(MAX_FALLBACK_RESERVE_MS, Math.round(0.3 * totalBudgetMs))
    : 0;
  const primaryTimeout = Math.max(1, totalBudgetMs - reserve);
  const primaryVendor = resolveWebSearchVendor(options);

  const callStartedAt = Date.now();
  const remainingBudget = () => totalBudgetMs - (Date.now() - callStartedAt);

  const runPrimaryOnce = (timeoutMs: number) =>
    primaryVendor === "deepseek"
      ? deepSeekSearch(trimmed, { ...options, fetch: fetchImpl, timeoutMs, limit })
      : parallelSearch(trimmed, { ...options, fetch: fetchImpl, timeoutMs, limit });

  const attempts: WebSearchAttempt[] = [];
  const first = await runAttempt(primaryVendor, () => runPrimaryOnce(primaryTimeout));
  attempts.push(first.attempt);
  if (first.attempt.ok && first.hits.length > 0) {
    return { hits: first.hits, vendor: primaryVendor, degraded: false, attempts };
  }

  // One fast retry for transient network / 429 / 502 / 503 / 504 failures when the
  // failure returned quickly (<5s) and enough budget remains (>=8s). Never retry timeouts.
  if (
    !first.attempt.ok &&
    (first.attempt.failure === "network" || first.attempt.failure === "http_transient") &&
    first.attempt.ms < RETRY_MAX_ELAPSED_MS &&
    remainingBudget() >= RETRY_MIN_REMAINING_MS
  ) {
    await sleepMs(RETRY_BACKOFF_MS);
    const remAfterBackoff = remainingBudget();
    if (remAfterBackoff > 0) {
      const retryTimeout = Math.max(
        1,
        remAfterBackoff > reserve ? remAfterBackoff - reserve : remAfterBackoff,
      );
      const second = await runAttempt(primaryVendor, () => runPrimaryOnce(retryTimeout));
      attempts.push(second.attempt);
      if (second.attempt.ok && second.hits.length > 0) {
        return { hits: second.hits, vendor: primaryVendor, degraded: false, attempts };
      }
    }
  }

  if (!useFallback) {
    return { hits: [], vendor: null, degraded: false, attempts };
  }

  const fallbackVendors = resolveEnabledFallbackVendors(env);
  for (const vendor of fallbackVendors) {
    const rem = remainingBudget();
    if (rem <= 0) break;
    const vendorTimeout = Math.min(MAX_FALLBACK_RESERVE_MS, rem);
    const fb = await runAttempt(vendor, () =>
      runFallbackVendorSearch(vendor, trimmed, {
        fetch: fetchImpl,
        timeoutMs: vendorTimeout,
        limit,
        env,
      }),
    );
    attempts.push(fb.attempt);
    if (fb.attempt.ok && fb.hits.length > 0) {
      return { hits: fb.hits, vendor, degraded: true, attempts };
    }
  }

  return { hits: [], vendor: null, degraded: false, attempts };
}

/**
 * Run one web search. Throws `WebSearchUnavailableError` when ALL attempted
 * vendors failed; returns `[]` when at least one vendor succeeded with 0 matches.
 */
export async function webSearch(query: string, options: WebSearchOptions = {}): Promise<WebSearchHit[]> {
  if (!query.trim()) return [];
  const outcome = await webSearchDetailed(query, options);
  if (outcome.hits.length > 0) {
    return outcome.hits;
  }
  if (outcome.attempts.some((a) => a.ok)) {
    return [];
  }
  const primaryFailure = outcome.attempts[0]?.failure ?? "network";
  throw new WebSearchUnavailableError(primaryFailure, outcome.attempts);
}

// ── Parallel (anonymous) ───────────────────────────────────────────────────

/** Parallel's MCP `web_search` returns a JSON document inside the tool's text
 *  content — parse it, but tolerate a plain-text body too. */
function parseParallelPayload(text: string): WebSearchHit[] {
  const attempt = (raw: string): WebSearchHit[] | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      const results = (parsed as { results?: unknown }).results;
      if (!Array.isArray(results)) return null;
      return results.flatMap((item): WebSearchHit[] => {
        if (!item || typeof item !== "object") return [];
        const record = item as Record<string, unknown>;
        const url = typeof record.url === "string" ? record.url : "";
        const title = typeof record.title === "string" ? record.title : url;
        const excerpts = Array.isArray(record.excerpts)
          ? record.excerpts.filter((e): e is string => typeof e === "string")
          : [];
        const single = typeof record.excerpt === "string" ? [record.excerpt] : [];
        const snippet = [...excerpts, ...single].join("\n").trim();
        return url ? [{ title, url, snippet }] : [];
      });
    } catch {
      return null;
    }
  };
  const structured = attempt(text);
  if (structured) return structured;
  // Unstructured text is still usable evidence, just without links.
  const plain = text.trim();
  return plain ? [{ title: "web search", url: "", snippet: plain }] : [];
}

/**
 * Parse an MCP Streamable HTTP response which may arrive EITHER as plain JSON
 * (`application/json`) OR as Server-Sent Events (`text/event-stream` with `data:` lines).
 */
async function parseMcpResponseJson(response: Response): Promise<unknown> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const raw = await readBoundedWebResponseText(response, MAX_WEB_SEARCH_RESPONSE_BYTES);
  if (!contentType.includes("text/event-stream")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new WebSearchParseError("Invalid JSON from web search MCP");
    }
  }
  const eventPayloads: string[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const blockDataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const piece = line.slice(5).replace(/^ /, "");
        if (piece && piece.trim() !== "[DONE]") {
          blockDataLines.push(piece);
        }
      }
    }
    if (blockDataLines.length > 0) {
      eventPayloads.push(blockDataLines.join("\n"));
    }
  }
  for (let i = eventPayloads.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(eventPayloads[i]!) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    } catch {
      // continue scanning earlier event frames
    }
  }
  for (let i = eventPayloads.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(eventPayloads[i]!);
    } catch {
      // continue
    }
  }
  throw new WebSearchParseError("Empty or invalid SSE stream from web search MCP");
}

async function parallelSearch(
  query: string,
  options: Required<Pick<WebSearchOptions, "fetch" | "timeoutMs" | "limit">> & WebSearchOptions,
): Promise<WebSearchHit[]> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "web_search",
      arguments: {
        objective:
          "Identify the exact film or TV/anime title (including localized and alternate names) and, when asked, which episode numbers a named season or story arc covers. Return source evidence, not download links.",
        search_queries: [query],
      },
    },
  });
  const signal = AbortSignal.timeout(options.timeoutMs);
  const response = await options.fetch(PARALLEL_MCP_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": WEB_SEARCH_USER_AGENT,
    },
    body,
    signal,
  });
  if (!response.ok) {
    throw new WebSearchHttpError(response.status);
  }
  const payload = await parseMcpResponseJson(response);
  const result = (payload as { result?: unknown }).result as
    | { content?: unknown; isError?: unknown }
    | undefined;
  if (result?.isError === true) {
    throw new Error("Web search returned an error");
  }
  const content = Array.isArray(result?.content) ? result!.content : [];
  const text = content
    .flatMap((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : [],
    )
    .join("\n");
  return parseParallelPayload(text).slice(0, options.limit);
}

// ── DeepSeek (user's own key) ──────────────────────────────────────────────

/** DeepSeek rejects queries over 128 Unicode code points. Truncate by CODE POINT
 *  (not UTF-16 units) so an emoji/CJK string is never cut mid-surrogate. */
export function clampQueryForProvider(query: string, max = 128): string {
  const points = [...query];
  return points.length <= max ? query : points.slice(0, max).join("");
}

async function deepSeekSearch(
  query: string,
  options: Required<Pick<WebSearchOptions, "fetch" | "timeoutMs" | "limit">> & WebSearchOptions,
): Promise<WebSearchHit[]> {
  const baseURL = (options.llmBaseURL ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const apiKey = (options.llmApiKey ?? "").trim();
  if (!baseURL || !apiKey) {
    throw new WebSearchConfigError("DeepSeek search needs a base URL and API key");
  }
  const signal = AbortSignal.timeout(options.timeoutMs);
  const response = await options.fetch(`${baseURL}/v1/tools/search`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": WEB_SEARCH_USER_AGENT,
    },
    body: JSON.stringify({ query: clampQueryForProvider(query), count: options.limit }),
    signal,
  });
  if (!response.ok) {
    throw new WebSearchHttpError(response.status);
  }
  const raw = await readBoundedWebResponseText(response, MAX_WEB_SEARCH_RESPONSE_BYTES);
  let payload: { results?: unknown };
  try {
    payload = JSON.parse(raw) as { results?: unknown };
  } catch {
    throw new WebSearchParseError("Invalid JSON from DeepSeek search");
  }
  const results = Array.isArray(payload.results) ? payload.results : [];
  return results
    .flatMap((item): WebSearchHit[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      const url = typeof record.url === "string" ? record.url : "";
      const title = typeof record.title === "string" ? record.title : url;
      const snippet =
        [record.summary, record.snippet]
          .filter((value): value is string => typeof value === "string" && value.trim() !== "")
          .join("\n")
          .trim() || (typeof record.content === "string" ? record.content.slice(0, 2_000) : "");
      return url || snippet ? [{ title, url, snippet }] : [];
    })
    .slice(0, options.limit);
}

/** Render hits for a model prompt: compact, link-preserving, bounded. */
export function renderWebHits(hits: WebSearchHit[], maxChars = 6_000): string {
  const text = hits
    .map((hit, index) => {
      const head = hit.url ? `${index + 1}. ${hit.title} — ${hit.url}` : `${index + 1}. ${hit.title}`;
      return hit.snippet ? `${head}\n${hit.snippet}` : head;
    })
    .join("\n\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

// ── Page reading (unchanged per §3.4.2 #8) ─────────────────────────────────

export interface WebPage {
  url: string;
  title: string;
  /** Page body as markdown/plain text. */
  content: string;
}

export async function webFetchPages(
  urls: string[],
  options: WebSearchOptions = {},
): Promise<WebPage[]> {
  const clean = urls.map((url) => url.trim()).filter(Boolean).slice(0, 3);
  if (clean.length === 0) return [];
  const vendor = resolveWebSearchVendor(options);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return vendor === "deepseek"
    ? deepSeekFetchPages(clean, { ...options, fetch: fetchImpl, timeoutMs })
    : parallelFetchPages(clean, { ...options, fetch: fetchImpl, timeoutMs });
}

async function parallelFetchPages(
  urls: string[],
  options: Required<Pick<WebSearchOptions, "fetch" | "timeoutMs">> & WebSearchOptions,
): Promise<WebPage[]> {
  const settled = await Promise.all(
    urls.map(async (url): Promise<WebPage | null> => {
      try {
        const response = await options.fetch(PARALLEL_MCP_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "User-Agent": WEB_SEARCH_USER_AGENT,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "web_fetch",
              arguments: {
                objective:
                  "Extract the text that establishes the work's title (including localized/alternate names), its year, and which episode numbers a named season or story arc covers. Return the page text.",
                urls: [url],
              },
            },
          }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        if (!response.ok) return null;
        const payload = (await parseMcpResponseJson(response)) as { result?: unknown };
        const result = payload.result as { content?: unknown; isError?: unknown } | undefined;
        if (result?.isError === true) return null;
        const text = (Array.isArray(result?.content) ? result!.content : [])
          .flatMap((part) =>
            part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
              ? [(part as { text: string }).text]
              : [],
          )
          .join("\n")
          .trim();
        return text ? { url, title: url, content: text } : null;
      } catch {
        return null;
      }
    }),
  );
  return settled.filter((page): page is WebPage => page !== null);
}

async function deepSeekFetchPages(
  urls: string[],
  options: Required<Pick<WebSearchOptions, "fetch" | "timeoutMs">> & WebSearchOptions,
): Promise<WebPage[]> {
  const baseURL = (options.llmBaseURL ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const apiKey = (options.llmApiKey ?? "").trim();
  if (!baseURL || !apiKey) throw new Error("DeepSeek fetch needs a base URL and API key");
  const settled = await Promise.all(
    urls.map(async (url): Promise<WebPage | null> => {
      try {
        const response = await options.fetch(`${baseURL}/v1/tools/fetch`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": WEB_SEARCH_USER_AGENT,
          },
          body: JSON.stringify({ url }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        if (!response.ok) return null;
        const payload = (await response.json()) as { title?: unknown; content?: unknown };
        const content = typeof payload.content === "string" ? payload.content.trim() : "";
        if (!content) return null;
        return {
          url,
          title: typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : url,
          content,
        };
      } catch {
        return null;
      }
    }),
  );
  return settled.filter((page): page is WebPage => page !== null);
}
