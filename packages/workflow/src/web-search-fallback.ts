import type { WebSearchFailureKind, WebSearchHit, WebSearchVendor } from "./web-search.js";

export const WEB_SEARCH_USER_AGENT = "mediary-scout (+https://github.com/fancydirty/mediary-scout)";
export const MAX_WEB_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

export class WebSearchHttpError extends Error {
  constructor(
    readonly status: number,
    message?: string,
  ) {
    super(message ?? `Web search unavailable (${status})`);
    this.name = "WebSearchHttpError";
  }
}

export class WebSearchParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSearchParseError";
  }
}

export class WebSearchConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSearchConfigError";
  }
}

export async function readBoundedWebResponseText(
  response: Response,
  maxBytes = MAX_WEB_SEARCH_RESPONSE_BYTES,
): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WebSearchParseError(`Web search response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      throw new WebSearchParseError(`Web search response exceeds ${maxBytes} bytes`);
    }
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WebSearchParseError(`Web search response exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/** Deterministic error classification for web-search transport/protocol failures. */
export function classifyWebSearchFailure(error: unknown, status?: number): WebSearchFailureKind {
  const effectiveStatus =
    status ?? (error instanceof WebSearchHttpError ? error.status : undefined);
  if (typeof effectiveStatus === "number") {
    if (
      effectiveStatus === 429 ||
      effectiveStatus === 502 ||
      effectiveStatus === 503 ||
      effectiveStatus === 504
    ) {
      return "http_transient";
    }
    if (effectiveStatus >= 400) {
      return "http";
    }
  }
  if (error instanceof WebSearchConfigError) {
    return "config";
  }
  if (error instanceof WebSearchParseError || error instanceof SyntaxError) {
    return "parse";
  }

  const errObj = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const name = typeof errObj?.name === "string" ? errObj.name : "";
  const code =
    typeof errObj?.code === "string"
      ? errObj.code
      : errObj?.cause && typeof errObj.cause === "object" && typeof (errObj.cause as { code?: unknown }).code === "string"
        ? ((errObj.cause as { code: string }).code)
        : "";
  const message = error instanceof Error ? error.message : String(error ?? "");

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ABORT_ERR" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    /\btimed?\s*out\b|\babort(?:ed)?\b|TimeoutError/i.test(message)
  ) {
    return "timeout";
  }

  if (/needs a base URL and API key|invalid.*(?:url|host)/i.test(message)) {
    return "config";
  }

  if (/exceeds \d+ bytes|Empty or invalid SSE stream|invalid XML|invalid JSON/i.test(message)) {
    return "parse";
  }

  const statusMatch = /\((\d{3})\)/.exec(message);
  if (statusMatch?.[1]) {
    const parsedStatus = Number(statusMatch[1]);
    if (
      parsedStatus === 429 ||
      parsedStatus === 502 ||
      parsedStatus === 503 ||
      parsedStatus === 504
    ) {
      return "http_transient";
    }
    if (parsedStatus >= 400) {
      return "http";
    }
  }

  if (/Web search returned an error/i.test(message)) {
    return "http";
  }

  return "network";
}

/** Single-pass HTML/XML entity decoder (never double-unescapes `&amp;lt;`). */
export function decodeWebEntities(input: string): string {
  return input.replace(
    /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi,
    (full, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      switch ((named ?? "").toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default:
          return full;
      }
    },
  );
}

export function stripHtmlTags(input: string): string {
  return input.replace(/<[^>]*>/g, "");
}

export function cleanWebText(input: string): string {
  return decodeWebEntities(stripHtmlTags(input)).replace(/\s+/g, " ").trim();
}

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

export function parseWikipediaSearchPayload(
  raw: string,
  lang: "zh" | "en",
  limit: number,
): WebSearchHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WebSearchParseError(`Invalid JSON from ${lang}.wikipedia.org`);
  }
  const queryObj =
    parsed && typeof parsed === "object"
      ? ((parsed as { query?: unknown }).query as Record<string, unknown> | undefined)
      : undefined;
  const search = queryObj && Array.isArray(queryObj.search) ? queryObj.search : null;
  if (!search) {
    throw new WebSearchParseError(`Invalid Wikipedia response shape (${lang})`);
  }
  const hits: WebSearchHit[] = [];
  for (const item of search) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === "string" ? cleanWebText(rec.title) : "";
    if (!title) continue;
    const snippet = typeof rec.snippet === "string" ? cleanWebText(rec.snippet) : "";
    const url = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
    hits.push({ title, url, snippet });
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

export async function runWikipediaSearch(
  query: string,
  options: {
    fetch: typeof fetch;
    timeoutMs: number;
    limit: number;
  },
): Promise<WebSearchHit[]> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const fetchLang = async (lang: "zh" | "en"): Promise<WebSearchHit[]> => {
    const params = new URLSearchParams({
      action: "query",
      list: "search",
      format: "json",
      utf8: "1",
      srlimit: String(options.limit),
      srsearch: query,
    });
    if (lang === "zh") {
      params.set("variant", "zh-cn");
    }
    const response = await options.fetch(`https://${lang}.wikipedia.org/w/api.php?${params.toString()}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": WEB_SEARCH_USER_AGENT,
      },
      signal,
    });
    if (!response.ok) {
      throw new WebSearchHttpError(response.status);
    }
    const text = await readBoundedWebResponseText(response);
    return parseWikipediaSearchPayload(text, lang, options.limit);
  };

  const [zhOutcome, enOutcome] = await Promise.allSettled([fetchLang("zh"), fetchLang("en")]);
  if (zhOutcome.status === "rejected" && enOutcome.status === "rejected") {
    throw zhOutcome.reason;
  }
  const merged: WebSearchHit[] = [];
  const seenUrls = new Set<string>();
  const append = (items: WebSearchHit[]) => {
    for (const hit of items) {
      if (seenUrls.has(hit.url)) continue;
      seenUrls.add(hit.url);
      merged.push(hit);
      if (merged.length >= options.limit) break;
    }
  };
  if (zhOutcome.status === "fulfilled") append(zhOutcome.value);
  if (merged.length < options.limit && enOutcome.status === "fulfilled") append(enOutcome.value);
  return merged.slice(0, options.limit);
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
