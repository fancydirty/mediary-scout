import type { DriveManualGet } from "../drive-http.js";
import { withRequestTimeout } from "../fetch-with-timeout.js";
import { utf8Decode, utf8Encode } from "../portable-bytes.js";
import { assertSafeExternalHttpUrl } from "../safe-url.js";
import { declaredByteLength } from "../web-response.js";
import { safePlayError } from "./errors.js";
import { DirectPlayError, type DirectPlayHttp, type DirectPlayHttpRequest, type DirectPlayHttpResponse } from "./types.js";

type FetchResponse = {
  status: number;
  headers: Pick<Headers, "get"> & Partial<Pick<Headers, "getSetCookie">>;
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
  redirected?: boolean;
};
type FetchTransport = (url: string, init: RequestInit) => Promise<FetchResponse>;

const responseTooLarge = () => safePlayError("protocol", "Drive response exceeds its size limit");
const utf8Bom = [0xef, 0xbb, 0xbf];
const whitespace = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

/** Adapt a fetch that exposes actual manual redirect responses (e.g. expo/fetch).
 * The injected fetch controls its native DNS/address policy; this wrapper
 * cannot pin DNS itself. Never use it in place of a server-side guarded GET.
 * Browser fetch returns an opaque redirect; this adapter fails closed there. */
export function createFetchDirectPlayHttp(transport: FetchTransport = (url, init) => fetch(url, init), options?: {
  /** Opt in only when the native transport enforces a body size limit before buffering. */
  trustSizedControlResponses?: boolean;
}): DirectPlayHttp {
  return async request => {
    const { url, destination: _destination, readBody, maxBodyBytes, ...init } = request;
    const response = await transport(url, init);
    const { status, headers, body } = response;
    const cancel = () => { void body?.cancel?.().catch(() => undefined); };
    if (init.signal.aborted) {
      cancel();
      throw init.signal.reason;
    }
    if (response.redirected || status === 0) {
      cancel();
      throw safePlayError("protocol", "Drive transport did not expose a manual redirect");
    }
    const contentType = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const isControl = contentType === "application/json" || contentType?.endsWith("+json") || contentType?.startsWith("text/");
    const redirect = status >= 300 && status < 400;
    const dispatch = readBody === "dispatch";
    const untyped = dispatch && !contentType;
    const partialMedia = dispatch && status === 206 && headers.get("content-range") !== null;
    if (readBody === "none" || redirect || partialMedia || (dispatch && contentType && !isControl)) {
      cancel();
      return { status, headers, text: "" };
    }
    const declared = declaredByteLength(headers);
    if (!untyped && declared !== null && declared > maxBodyBytes) {
      cancel();
      throw responseTooLarge();
    }
    if (typeof body?.getReader !== "function") {
      // Non-streaming adapters must expose an unencoded length or enforce the cap
      // on the native side via a custom DirectPlayHttp implementation.
      if (declared === 0 || (untyped && (declared === null || declared > maxBodyBytes))) return { status, headers, text: "" };
      if (!options?.trustSizedControlResponses || declared === null) throw responseTooLarge();
      const text = await response.text();
      if (text.length > declared || utf8Encode(text).byteLength > declared) throw responseTooLarge();
      return { status, headers, text: untyped && !text.trimStart().startsWith("{") ? "" : text };
    }
    const reader = body.getReader();
    const abortRead = () => { void reader.cancel().catch(() => undefined); };
    init.signal.addEventListener("abort", abortRead, { once: true });
    try {
      let length = 0;
      let sniffed = !untyped;
      let bomOffset = 0;
      let atStart = true;
      const chunks: Uint8Array[] = [];
      while (true) {
        if (init.signal.aborted) throw init.signal.reason;
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!chunk.value.byteLength) continue;
        if (!sniffed) {
          for (const byte of chunk.value) {
            if (atStart) {
              if (byte === utf8Bom[bomOffset]) {
                if (++bomOffset === utf8Bom.length) atStart = false;
                continue;
              }
              if (bomOffset > 0) return { status, headers, text: "" };
              atStart = false;
            }
            if (whitespace(byte)) continue;
            if (byte !== 0x7b) return { status, headers, text: "" };
            sniffed = true;
            break;
          }
        }
        length += chunk.value.byteLength;
        if (length > maxBodyBytes) throw responseTooLarge();
        chunks.push(chunk.value);
      }
      if (init.signal.aborted) throw init.signal.reason;
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const text = utf8Decode(bytes);
      return { status, headers, text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
    } finally {
      init.signal.removeEventListener("abort", abortRead);
      abortRead();
      reader.releaseLock();
    }
  };
}

const API_BODY_LIMIT = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export function bindDriveHttp(http: DirectPlayHttp, external?: AbortSignal) {
  const send = async (url: string, request: Pick<DirectPlayHttpRequest, "method" | "headers" | "body" | "destination" | "readBody" | "maxBodyBytes">,
    timeoutMs: number): Promise<DirectPlayHttpResponse> => {
    let response: DirectPlayHttpResponse;
    try {
      response = await withRequestTimeout(timeoutMs, external, signal =>
        http({ ...request, url, signal, credentials: "omit", redirect: "manual" }));
    } catch (error) {
      if (error instanceof DirectPlayError) throw error;
      throw safePlayError("transport", "Drive request failed or was interrupted");
    }
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599 ||
      typeof response.text !== "string" || response.text.length > request.maxBodyBytes || utf8Encode(response.text).byteLength > request.maxBodyBytes) {
      throw safePlayError("protocol", "Invalid drive response");
    }
    if (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500) {
      throw safePlayError("transport", "Drive service temporarily unavailable");
    }
    return response;
  };
  const isTianyiInvalidSession = (text: string): boolean => {
    try {
      const data = JSON.parse(text) as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || Array.isArray(data)) return false;
      const code = data["res_code"] ?? data["errorCode"];
      return code === "InvalidSessionKey";
    } catch {
      return false;
    }
  };
  const api = async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; timeoutMs?: number; inspectNotFound?: boolean }) => {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, inspectNotFound, ...request } = init;
    const reply = await send(url, { ...request, destination: "provider_api", readBody: "text", maxBodyBytes: API_BODY_LIMIT }, timeoutMs);
    if (reply.status === 403 && !isTianyiInvalidSession(reply.text)) throw safePlayError("protocol", "Drive API refused the request");
    if ((!inspectNotFound && reply.status === 404) || reply.status === 410) throw safePlayError("protocol", "Drive API refused the request");
    if (reply.status >= 300 && reply.status < 400) throw safePlayError("protocol", "Unexpected drive API redirect");
    return reply;
  };
  const manualGet: DriveManualGet = async input => {
    const url = assertSafeExternalHttpUrl(input.url, input.errorPrefix);
    const res = await send(url, { method: "GET", headers: input.headers, destination: "public_media",
      readBody: input.readTextBody ? "dispatch" : "none", maxBodyBytes: input.maxBodyBytes ?? 64 * 1024 }, input.timeoutMs);
    return { status: res.status, contentType: res.headers.get("content-type"), location: res.headers.get("location"), text: res.text };
  };
  return { api, manualGet };
}

export function responseCookies({ headers }: DirectPlayHttpResponse): string[] {
  const lines = headers.getSetCookie?.();
  if (lines?.length) return lines;
  const folded = headers.get("set-cookie");
  return folded ? [folded] : [];
}
