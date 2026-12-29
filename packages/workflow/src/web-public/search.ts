import { throwIfAborted } from "../fetch-with-timeout.js";
import { callSearchMcp } from "../web-search-mcp.js";
import { readExaPages, searchExa } from "../exa-mcp.js";
import { WebSearchHttpError, WebSearchParseError, classifyWebSearchFailure, requestWebText, type WebRequestOptions } from "./http.js";
import { runWikipediaSearch } from "./wikipedia.js";
import { cleanPageText } from "./text.js";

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

export type WebSearchVendor = "deepseek" | "parallel" | "exa" | "searxng" | "wikipedia" | "bing_rss";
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
  /** True when a fallback supplied the hits. */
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

export interface SearchOptions extends WebRequestOptions {
  preferExa?: boolean;
  llmBaseURL?: string;
  llmApiKey?: string;
  limit?: number;
  fallback?: boolean;
}

export function isDeepSeekEndpoint(baseURL: string | undefined): boolean {
  return !!baseURL && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(baseURL.trim());
}

/** Which primary vendor a config resolves to. Exported for diagnostics and tests. */
export function resolveWebSearchVendor(
  options: Pick<SearchOptions, "llmBaseURL" | "llmApiKey">,
): "deepseek" | "parallel" {
  const hasKey = (options.llmApiKey ?? "").trim() !== "";
  return hasKey && isDeepSeekEndpoint(options.llmBaseURL) ? "deepseek" : "parallel";
}

function backoff(signal?: AbortSignal) {
  throwIfAborted(signal);
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, RETRY_BACKOFF_MS);
    signal?.addEventListener("abort", done, { once: true });
  });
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

export type SearchFallback = {
  vendor: WebSearchVendor;
  run: (query: string, options: WebRequestOptions & { limit: number; timeoutMs: number; fetch: typeof fetch }) => Promise<WebSearchHit[]>;
};

/** Both runtimes use the same overall budget, transient retry and diagnostics.
 * Optional server-local integrations are injected by the Node entrypoint only. */
export async function searchDetailed(
  query: string, options: SearchOptions,
  fallbacks: SearchFallback[] = [{ vendor: "wikipedia", run: runWikipediaSearch }],
  project?: (hits: WebSearchHit[]) => WebSearchHit[],
): Promise<WebSearchOutcome> {
  const term = query.trim();
  const attempts: WebSearchAttempt[] = [];
  const empty = { hits: [], vendor: null, degraded: false, attempts };
  if (!term) return empty;
  const { signal } = options;
  const started = Date.now();
  const budget = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => budget - (Date.now() - started);
  const reserve = options.fallback === false ? 0 : Math.min(MAX_FALLBACK_RESERVE_MS, Math.round(0.3 * budget));
  const primary = resolveWebSearchVendor(options);
  const request = { fetch: options.fetch ?? globalThis.fetch, limit: options.limit ?? 6, signal, maxBytes: options.maxBytes, redirect: options.redirect };

  async function attempt(vendor: WebSearchVendor, run: () => Promise<WebSearchHit[]>) {
    throwIfAborted(signal);
    const result = await runAttempt(vendor, async () => {
      const rows = await run();
      return (project ? project(rows) : rows).slice(0, request.limit);
    });
    throwIfAborted(signal);
    attempts.push(result.attempt);
    return result.hits.length ? { hits: result.hits, vendor, degraded: vendor !== attempts[0]!.vendor, attempts } : null;
  }

  const exaFirst = options.preferExa;
  if (exaFirst) {
    const timeoutMs = options.fallback === false
      ? Math.min(12_000, Math.max(1, budget))
      : Math.min(12_000, Math.max(1, Math.floor((budget - reserve) * 0.65)));
    const result = await attempt("exa", () => searchExa(term, { ...request, timeoutMs }));
    if (result || options.fallback === false || remaining() <= 0) return result ?? empty;
  }
  for (let tries = 0; tries < 2; tries++) {
    const timeoutMs = Math.max(1, (exaFirst || tries ? remaining() : budget) - reserve);
    const result = await attempt(primary, () => primary === "deepseek"
      ? deepSeekSearch(term, options.llmApiKey!.trim(), { ...request, timeoutMs })
      : parallelSearch(term, { ...request, timeoutMs }));
    if (result) return result;
    const last = attempts[attempts.length - 1]!;
    if (tries || (last.failure !== "network" && last.failure !== "http_transient") ||
        last.ms >= RETRY_MAX_ELAPSED_MS || remaining() < RETRY_MIN_REMAINING_MS) break;
    await backoff(signal);
    throwIfAborted(signal);
    if (remaining() <= reserve) break;
  }
  if (options.fallback !== false) for (const { vendor, run } of fallbacks) {
    const timeoutMs = Math.min(MAX_FALLBACK_RESERVE_MS, remaining());
    if (timeoutMs <= 0) break;
    const result = await attempt(vendor, () => run(term, { ...request, timeoutMs }));
    if (result) return result;
  }
  return empty;
}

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

async function parallelSearch(query: string, options: WebRequestOptions & { limit: number }) {
  const text = await callSearchMcp("web_search", {
    objective: "Find current, verifiable public facts about the query, with dates and source URLs. For film or TV clues, identify the exact title, cast and season or episode range. No download links.",
    search_queries: [query],
  }, options);
  return parseParallelPayload(text);
}

/** DeepSeek rejects queries over 128 Unicode code points. Truncate by CODE POINT
 *  (not UTF-16 units) so an emoji/CJK string is never cut mid-surrogate. */
export function clampQueryForProvider(query: string, max = 128): string {
  const points = [...query];
  return points.length <= max ? query : points.slice(0, max).join("");
}

async function deepSeekSearch(query: string, apiKey: string, options: WebRequestOptions & { limit: number }) {
  const { text: raw } = await requestWebText("https://api.deepseek.com/v1/tools/search", options,
    JSON.stringify({ query: clampQueryForProvider(query), count: options.limit }), apiKey);
  let payload: { results?: unknown };
  try {
    payload = JSON.parse(raw) as { results?: unknown };
  } catch {
    throw new WebSearchParseError("Invalid JSON from DeepSeek search");
  }
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.results)) {
    throw new WebSearchParseError("Invalid DeepSeek search response");
  }
  const results = payload.results;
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

export interface WebPage {
  url: string;
  title: string;
  /** Page body as markdown/plain text. */
  content: string;
}

export async function fetchPages(urls: string[], options: SearchOptions): Promise<WebPage[]> {
  const clean = urls.map(url => url.trim()).filter(Boolean).slice(0, 3);
  if (!clean.length) return [];
  const { signal } = options;
  const vendor = resolveWebSearchVendor(options);
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const request = { fetch: options.fetch, signal, maxBytes: options.maxBytes, redirect: options.redirect };
  const start = Date.now();
  if (options.preferExa && vendor === "parallel") {
    try {
      const exaTimeoutMs = options.fallback === false
        ? Math.min(12_000, Math.max(1, timeout))
        : Math.min(12_000, Math.max(1, Math.floor(timeout * 0.7)));
      const hits = await readExaPages(clean, { ...request, timeoutMs: exaTimeoutMs });
      const pages = hits.map(({ title, url, snippet }) => ({ title, url, content: cleanPageText(snippet) })).filter(p => p.content);
      if (pages.length) return pages;
    } catch { throwIfAborted(signal); }
    if (options.fallback === false) return [];
  }
  const timeoutMs = timeout - (Date.now() - start);
  if (timeoutMs <= 0) return [];
  const results = await Promise.all(clean.map(async (url): Promise<WebPage | null> => {
    try {
      let title = url, content = "";
      if (vendor === "deepseek") {
        const { text } = await requestWebText("https://api.deepseek.com/v1/tools/fetch",
          { ...request, timeoutMs }, JSON.stringify({ url }), options.llmApiKey!.trim());
        const item = JSON.parse(text);
        if (typeof item?.title === "string" && item.title.trim()) title = item.title.trim();
        if (typeof item?.content === "string") content = item.content;
      } else {
        const text = await callSearchMcp("web_fetch", {
          objective: "Extract the source text and dates that establish the facts on this page. Include names, release dates and episode ranges where relevant.",
          urls: [url],
        }, { ...request, timeoutMs });
        content = text;
        // The anonymous endpoint can also return a structured result in its text block.
        if (text.trimStart().startsWith("{")) {
          let data: { results?: unknown } | null = null;
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object") data = parsed as { results?: unknown };
          } catch {
            data = null;
          }
          if (data && Array.isArray(data.results)) {
            const match = data.results.find((r: { url?: string }) => r?.url === url);
            if (!match) return null;
            if (typeof match.title === "string") title = match.title;
            const full = typeof match.full_content === "string" && match.full_content.trim() ? match.full_content : "";
            const body = typeof match.content === "string" && match.content.trim() ? match.content : "";
            const excerpts = Array.isArray(match.excerpts)
              ? match.excerpts.filter((e: unknown): e is string => typeof e === "string").join("\n")
              : "";
            content = full || body || (excerpts.trim() ? excerpts : "");
          }
        }
      }
      content = cleanPageText(content);
      return content ? { url, title, content } : null;
    } catch { throwIfAborted(signal); return null; }
  }));
  return results.filter((page): page is WebPage => page !== null);
}
