import { MAX_WEB_SEARCH_RESPONSE_BYTES, WebSearchParseError, readBoundedWebResponseText } from "./web-search-fallback.js";

/**
 * Parse an MCP Streamable HTTP response which may arrive EITHER as plain JSON
 * (`application/json`) OR as Server-Sent Events (`text/event-stream` with `data:` lines).
 */
export async function parseMcpResponseJson(response: Response): Promise<unknown> {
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
