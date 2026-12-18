import { assertSafeExternalHttpUrl } from "./safe-url.js";
import type { WebSearchHit } from "./web-search.js";
import { WEB_SEARCH_USER_AGENT, WebSearchHttpError, WebSearchParseError } from "./web-search-fallback.js";
import { parseMcpResponseJson } from "./web-search-mcp.js";

interface ExaOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  limit?: number;
}

/** Anonymous hosted MCP only. No account, model, connector or environment keys
 * are accepted here. Only the two public read methods are callable. */
async function callExa(name: "web_search_exa" | "web_fetch_exa", args: Record<string, unknown>, options: ExaOptions) {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 12_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const response = await (options.fetch ?? globalThis.fetch)("https://mcp.exa.ai/mcp", {
    method: "POST", redirect: "error", credentials: "omit", signal,
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "User-Agent": WEB_SEARCH_USER_AGENT },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new WebSearchHttpError(response.status);
  }
  const rpc = await parseMcpResponseJson(response) as {
    id?: unknown; jsonrpc?: unknown; error?: { code?: number; data?: { status?: number } }; result?: { isError?: boolean; content?: unknown };
  } | null;
  if (rpc?.id !== 1 || rpc.jsonrpc !== "2.0") throw new WebSearchParseError("Unexpected Exa MCP reply");
  if (rpc.error?.code === 429 || rpc.error?.data?.status === 429) throw new WebSearchHttpError(429);
  if (rpc.error || rpc.result?.isError) throw new Error("Exa MCP tool unavailable");
  const parts = rpc.result?.content;
  if (!Array.isArray(parts) || !parts.length ||
    !parts.every(p => p?.type === "text" && typeof p.text === "string")) throw new WebSearchParseError("Invalid Exa MCP result");
  return parts.map(p => String(p.text)).join("\n").replace(/\r\n?/g, "\n").trim();
}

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
  const text = await callExa("web_search_exa", { query, numResults: limit }, options);
  return records(text, false).slice(0, limit);
}

/** Caller binds URLs to its own search results. Never interpret a URL found
 * in the body of a page as an additional page to read. */
export async function readExaPages(urls: string[], options: ExaOptions = {}): Promise<WebSearchHit[]> {
  const allowed = new Set(urls.map(raw => assertSafeExternalHttpUrl(raw, "Exa")));
  if (allowed.size < 1 || allowed.size > 3) throw new Error("Choose one to three result pages");
  const text = await callExa("web_fetch_exa", { urls: [...allowed], maxCharacters: 16_000 }, options);
  const hits = records(text, true).filter(hit => allowed.has(hit.url));
  if (!hits.length) throw new WebSearchParseError("Exa returned no requested page");
  return hits;
}
