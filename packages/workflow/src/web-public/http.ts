import { withRequestTimeout } from "../fetch-with-timeout.js";
import { readResponseBytes } from "../web-response.js";
import type { WebSearchFailureKind } from "./search.js";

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

// Cap decoded bytes, including chunked and compressed responses. Never call
// an unbounded text/json method on a native adapter without a stream.
export async function readBoundedWebResponseText(
  response: Response, maxBytes = MAX_WEB_SEARCH_RESPONSE_BYTES, signal?: AbortSignal,
): Promise<string> {
  try {
    const bytes = await readResponseBytes(response, maxBytes, { allowSizedControl: true, ...(signal && { signal }) });
    return new TextDecoder().decode(bytes);
  } catch (error) {
    if (error instanceof RangeError) throw new WebSearchParseError(`Web search response exceeds ${maxBytes} bytes`);
    throw error;
  }
}

export interface WebRequestOptions {
  fetch?: typeof globalThis.fetch | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  redirect?: "error" | "manual" | undefined;
}

/** Own the headers. Only the fixed official DeepSeek endpoint accepts its
 * own key. No caller headers, cookies, proxy information or automatic redirects. */
export function requestWebText(url: string, options: WebRequestOptions, body?: string, deepSeekKey?: string) {
  if (deepSeekKey && url !== "https://api.deepseek.com/v1/tools/search" && url !== "https://api.deepseek.com/v1/tools/fetch") {
    throw new WebSearchConfigError("Unexpected search provider");
  }
  return withRequestTimeout(options.timeoutMs ?? 12_000, options.signal, async signal => {
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method: body ? "POST" : "GET", redirect: options.redirect ?? "error", credentials: "omit", signal,
      headers: {
        Accept: body && !deepSeekKey ? "application/json, text/event-stream" : "application/json",
        "User-Agent": WEB_SEARCH_USER_AGENT,
        ...(body && { "Content-Type": "application/json" }),
        ...(deepSeekKey && { Authorization: "Bearer " + deepSeekKey }),
      },
      ...(body && { body }),
    });
    if (signal.aborted || !response.ok || response.redirected || (response.url && response.url !== url)) {
      void response.body?.cancel?.().catch(() => undefined);
      throw new WebSearchHttpError(response.status);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const text = await readBoundedWebResponseText(response, options.maxBytes, signal);
    return { text, contentType };
  });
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
    if (effectiveStatus >= 300) {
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
  return input.replace(/<[^<>]*>/g, "");
}

export function cleanWebText(input: string): string {
  return decodeWebEntities(stripHtmlTags(input)).replace(/\s+/g, " ").trim();
}
