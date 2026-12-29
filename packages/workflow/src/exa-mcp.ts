import { assertSafeExternalHttpUrl } from "./safe-url.js";
import type { WebSearchHit } from "./web-public/search.js";
import { WebSearchParseError, type WebRequestOptions } from "./web-public/http.js";
import { callSearchMcp } from "./web-search-mcp.js";

interface ExaOptions extends WebRequestOptions { limit?: number }

/** Exa returns plain text records in MCP content. Require the paired header:
 * body markdown can itself contain headings, URLs or horizontal rules. */
function records(text: string, reading: boolean): WebSearchHit[] {
  const head = reading ? /^# (.+)\nURL: (https?:\/\/[^\n]+)$/gm : /^Title: (.+)\nURL: (https?:\/\/[^\n]+)$/gm;
  const headers = Array.from(text.matchAll(head));
  if (!headers.length) {
    if (!reading && /^No (?:search )?results(?: found)?[.!]?$/i.test(text)) return [];
    throw new WebSearchParseError("Unrecognized Exa MCP content");
  }
  const hits = headers.flatMap((match, index) => {
    let url: string;
    try { url = assertSafeExternalHttpUrl(match[2]!.trim(), "Exa"); } catch { return []; }
    const body = text.slice(match.index! + match[0].length, headers[index + 1]?.index)
      .trim().replace(/^(?:(?:Published|Author): [^\n]*\n)*(?:Highlights:\s*)?/, "").replace(/\n---\s*$/, "");
    return [{ title: match[1]!.trim(), url, snippet: body.trim() }];
  });
  if (!hits.length) throw new WebSearchParseError("No public Exa results");
  return hits;
}

export async function searchExa(query: string, options: ExaOptions = {}): Promise<WebSearchHit[]> {
  const limit = Math.min(8, Math.max(1, options.limit ?? 8));
  const text = await callSearchMcp("web_search_exa", { query, numResults: limit }, options);
  return records(text, false).slice(0, limit);
}

/** Caller binds URLs to its own search results. Never interpret a URL found
 * in the body of a page as an additional page to read. */
export async function readExaPages(urls: string[], options: ExaOptions = {}): Promise<WebSearchHit[]> {
  const allowed = new Set(urls.map(raw => assertSafeExternalHttpUrl(raw, "Exa")));
  if (allowed.size < 1 || allowed.size > 3) throw new Error("Choose one to three result pages");
  const text = await callSearchMcp("web_fetch_exa", { urls: [...allowed], maxCharacters: 16_000 }, options);
  const hits = records(text, true).filter(hit => allowed.has(hit.url));
  if (!hits.length) throw new WebSearchParseError("Exa returned no requested page");
  return hits;
}
