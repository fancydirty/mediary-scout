import { requestWebText, WebSearchHttpError, WebSearchParseError, type WebRequestOptions } from "./web-public/http.js";

export async function callSearchMcp(
  name: "web_search_exa" | "web_fetch_exa" | "web_search" | "web_fetch",
  args: Record<string, unknown>, options: WebRequestOptions,
): Promise<string> {
  const exa = name === "web_search_exa" || name === "web_fetch_exa";
  const endpoint = exa ? "https://mcp.exa.ai/mcp" : "https://search.parallel.ai/mcp";
  const result = await requestWebText(endpoint, options, JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }));
  const rpc = parseMcpResponseJson(result.text, result.contentType) as {
    id?: unknown; jsonrpc?: unknown; error?: { code?: number; data?: { status?: number } }; result?: { isError?: boolean; content?: unknown };
  } | null;
  if (!rpc || ((exa || rpc.id !== undefined) && rpc.id !== 1) ||
    ((exa || rpc.jsonrpc !== undefined) && rpc.jsonrpc !== "2.0")) throw new WebSearchParseError("Unexpected MCP reply");
  if (rpc.error?.code === 429 || rpc.error?.data?.status === 429) throw new WebSearchHttpError(429);
  if (rpc.error || rpc.result?.isError) throw new Error("Web search returned an error");
  const parts = rpc.result?.content;
  if (!Array.isArray(parts) || !parts.length) throw new WebSearchParseError("Invalid MCP result");
  if (exa && !parts.every(p => p?.type === "text" && typeof p.text === "string")) {
    throw new WebSearchParseError("Invalid MCP result");
  }
  const textParts = exa
    ? parts
    : parts.filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string");
  if (!textParts.length) throw new WebSearchParseError("Invalid MCP result");
  return textParts.map(p => String(p.text)).join("\n").replace(/\r\n?/g, "\n").trim();
}

/** Read the terminal RPC result, ignoring SSE heartbeats and notifications. */
export function parseMcpResponseJson(raw: string, contentType: string): unknown {
  if (!contentType.toLowerCase().includes("text/event-stream") && !/^\s*(?:event:|data:|:)/.test(raw)) {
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
