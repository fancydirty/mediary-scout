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
 *  - Cue can try Exa anonymously before the usual Parallel search.
 *
 * Fallback chain (when `fallback !== false` and primary fails or returns 0 hits):
 *  - `searxng` (when `MEDIA_TRACK_SEARXNG_URL` is set)
 *  - `wikipedia` (`zh` + `en` MediaWiki search APIs concurrently)
 *  - `bing_rss` (opt-in via `MEDIA_TRACK_WEB_SEARCH_BING_RSS=1`, default OFF)
 *
 * Web evidence is REFERENCE ONLY — never a resource candidate and never proof that
 * a title was acquired.
 */

import { resolveEnabledFallbackVendors, runFallbackVendorSearch } from "./web-search-fallback.js";
import { fetchPages, resolveWebSearchVendor, searchDetailed, WebSearchUnavailableError,
  type SearchOptions, type WebSearchHit, type WebSearchOutcome, type WebPage } from "./web-public/search.js";

export { clampQueryForProvider, isDeepSeekEndpoint, resolveWebSearchVendor, WebSearchUnavailableError,
  type WebPage, type WebSearchHit, type WebSearchVendor, type WebSearchFailureKind, type WebSearchAttempt,
  type WebSearchOutcome } from "./web-public/search.js";
export { classifyWebSearchFailure } from "./web-public/http.js";
export { searchPublicWeb, readPublicWebPage, publicWebUrl } from "./web-public/index.js";

export interface WebSearchOptions extends SearchOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export function webSearchDetailed(query: string, options: WebSearchOptions = {}): Promise<WebSearchOutcome> {
  const env = options.env ?? process.env;
  const preferExa = !!options.preferExa && resolveWebSearchVendor(options) === "parallel";
  return searchDetailed(query, { ...options, preferExa }, resolveEnabledFallbackVendors(env).map(vendor => ({
    vendor, run: (term, request) => runFallbackVendorSearch(vendor, term, { ...request, env }),
  })));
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

export function webFetchPages(urls: string[], options: WebSearchOptions = {}): Promise<WebPage[]> {
  return fetchPages(urls, options);
}
