import type { WebSearchHit, WebSearchVendor } from "./web-public/search.js";
import { WEB_SEARCH_USER_AGENT, WebSearchConfigError, WebSearchHttpError, WebSearchParseError,
  cleanWebText, decodeWebEntities, readBoundedWebResponseText } from "./web-public/http.js";
import { runWikipediaSearch } from "./web-public/wikipedia.js";

export * from "./web-public/http.js";
export * from "./web-public/wikipedia.js";

function unwrapCdata(raw: string): string {
  const trimmed = raw.trim();
  const cdataMatch = /^<!\[CDATA\[([\s\S]*?)\]\]>$/i.exec(trimmed);
  return cdataMatch ? cdataMatch[1]! : trimmed;
}

function extractXmlTagValue(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = re.exec(block);
  return match?.[1] ? unwrapCdata(match[1]) : "";
}

export type FallbackWebSearchVendor = Extract<WebSearchVendor, "searxng" | "wikipedia" | "bing_rss">;

/** Ordered fallback vendors active under `env`. Bing RSS is strictly opt-in (`=1`). */
export function resolveEnabledFallbackVendors(env: NodeJS.ProcessEnv = process.env): FallbackWebSearchVendor[] {
  const vendors: FallbackWebSearchVendor[] = [];
  if ((env.MEDIA_TRACK_SEARXNG_URL ?? "").trim() !== "") {
    vendors.push("searxng");
  }
  vendors.push("wikipedia");
  if ((env.MEDIA_TRACK_WEB_SEARCH_BING_RSS ?? "").trim() === "1") {
    vendors.push("bing_rss");
  }
  return vendors;
}

export function parseSearxngPayload(raw: string, limit: number): WebSearchHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WebSearchParseError("Invalid JSON from SearXNG");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { results?: unknown }).results)) {
    throw new WebSearchParseError("Invalid SearXNG response shape");
  }
  const results = (parsed as { results: unknown[] }).results;
  const hits: WebSearchHit[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    const title = typeof rec.title === "string" ? cleanWebText(rec.title) : "";
    const rawSnippet =
      typeof rec.content === "string"
        ? rec.content
        : typeof rec.snippet === "string"
          ? rec.snippet
          : "";
    const snippet = cleanWebText(rawSnippet);
    if (!url || (!title && !snippet)) continue;
    hits.push({ title: title || url, url, snippet });
    if (hits.length >= limit) break;
  }
  return hits;
}

export function parseBingRssPayload(raw: string, limit: number): WebSearchHit[] {
  if (!/<(?:rss|channel)\b/i.test(raw)) {
    throw new WebSearchParseError("Invalid XML from Bing RSS");
  }
  const hits: WebSearchHit[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(raw)) !== null) {
    const block = match[1]!;
    const rawTitle = extractXmlTagValue(block, "title");
    const rawLink = extractXmlTagValue(block, "link");
    const rawDesc = extractXmlTagValue(block, "description");
    const title = cleanWebText(rawTitle);
    const url = decodeWebEntities(rawLink).trim();
    const snippet = cleanWebText(rawDesc);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    hits.push({ title, url, snippet });
    if (hits.length >= limit) break;
  }
  return hits;
}

export async function runSearxngSearch(
  query: string,
  options: {
    fetch: typeof fetch;
    timeoutMs: number;
    limit: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<WebSearchHit[]> {
  const rawBase = (options.env.MEDIA_TRACK_SEARXNG_URL ?? "").trim();
  if (!rawBase) {
    throw new WebSearchConfigError("MEDIA_TRACK_SEARXNG_URL is not configured");
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(rawBase.endsWith("/") ? rawBase : `${rawBase}/`);
  } catch {
    throw new WebSearchConfigError("Invalid MEDIA_TRACK_SEARXNG_URL");
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new WebSearchConfigError("Invalid MEDIA_TRACK_SEARXNG_URL protocol");
  }
  const endpoint = new URL("search", baseUrl);
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("format", "json");
  endpoint.searchParams.set("language", "zh-CN");

  const response = await options.fetch(endpoint.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": WEB_SEARCH_USER_AGENT,
    },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) {
    throw new WebSearchHttpError(response.status);
  }
  const text = await readBoundedWebResponseText(response);
  return parseSearxngPayload(text, options.limit);
}

export async function runBingRssSearch(
  query: string,
  options: {
    fetch: typeof fetch;
    timeoutMs: number;
    limit: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<WebSearchHit[]> {
  const rawHost = (options.env.MEDIA_TRACK_BING_RSS_HOST ?? "").trim().toLowerCase();
  let host: "cn.bing.com" | "www.bing.com";
  if (rawHost === "" || rawHost === "cn.bing.com") {
    host = "cn.bing.com";
  } else if (rawHost === "www.bing.com") {
    host = "www.bing.com";
  } else {
    throw new WebSearchConfigError("Invalid MEDIA_TRACK_BING_RSS_HOST");
  }
  const params = new URLSearchParams({ q: query, format: "rss" });
  const response = await options.fetch(`https://${host}/search?${params.toString()}`, {
    method: "GET",
    headers: {
      Accept: "application/rss+xml, application/xml, text/xml",
      "User-Agent": WEB_SEARCH_USER_AGENT,
    },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) {
    throw new WebSearchHttpError(response.status);
  }
  const text = await readBoundedWebResponseText(response);
  return parseBingRssPayload(text, options.limit);
}

export async function runFallbackVendorSearch(
  vendor: FallbackWebSearchVendor,
  query: string,
  options: {
    fetch: typeof fetch;
    timeoutMs: number;
    limit: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<WebSearchHit[]> {
  switch (vendor) {
    case "searxng":
      return runSearxngSearch(query, options);
    case "wikipedia":
      return runWikipediaSearch(query, options);
    case "bing_rss":
      return runBingRssSearch(query, options);
  }
}
