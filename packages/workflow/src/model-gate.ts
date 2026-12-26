/**
 * LLM Capability Gatekeeper & Live Tool-Call Probe (Server Runtime).
 *
 * Re-exports browser-safe gate predicates from `./model-gate-shared.js`, adds
 * cached Worker `/models` catalog fetching (`models` + `providerModels`), and
 * runs a live tool-call + dialogue probe with a shared 30-second budget, supporting BOTH:
 *  - OpenAI-Compatible endpoints (`tool_choice: "auto"`, `max_tokens: 8192` with
 *    automatic `max_completion_tokens` fallback, dual `Authorization` + `api-key`
 *    headers, HTTP 200 `{ error }` envelope unwrapping)
 *  - Native Anthropic Messages API (`x-api-key` + `anthropic-version: 2023-06-01`,
 *    `tool_choice: { type: "auto" }`, avoiding forced-tool 400 on Claude 5.x!)
 */

import { lookup as dnsLookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import * as zlib from "node:zlib";
import { isPrivateOrReservedIp, isTransparentProxyFakeIp } from "./safe-external-url.js";
import {
  ANTHROPIC_API_VERSION,
  BUILTIN_FALLBACK_CATALOG,
  CLAUDE_CODE_WIRE_USER_AGENT,
  CLAUDE_CODE_WIRE_X_APP,
  DEEPSEEK_OFFICIAL_BASE_URL,
  DEEPSEEK_OFFICIAL_MODEL_ID,
  DEFAULT_MODELS_CATALOG_URL,
  MODEL_GATE_MIN_CONTEXT,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isAnthropicBaseUrl,
  isKimiCodingBaseUrl,
  isModelGateBlocked,
  lookupModelInCatalog,
  normalizeLlmBaseUrl,
  type ModelCatalogItem,
  type ModelCatalogPayload,
  type ModelGateDecision,
  type ModelGateVerdict,
} from "./model-gate-shared.js";

export {
  BUILTIN_FALLBACK_CATALOG,
  CLAUDE_CODE_WIRE_USER_AGENT,
  CLAUDE_CODE_WIRE_X_APP,
  DEEPSEEK_OFFICIAL_BASE_URL,
  DEEPSEEK_OFFICIAL_MODEL_ID,
  DEFAULT_MODELS_CATALOG_URL,
  MODEL_GATE_MIN_CONTEXT,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isAnthropicBaseUrl,
  isKimiCodingBaseUrl,
  isModelGateBlocked,
  lookupModelInCatalog,
  type ModelCatalogItem,
  type ModelCatalogPayload,
  type ModelGateDecision,
  type ModelGateVerdict,
};

export interface LiveToolProbeResult {
  ok: boolean;
  latencyMs: number;
  summary: string;
  reason?: string;
}

export interface FullDistilledModelCatalog {
  models: Record<string, ModelCatalogItem>;
  providerModels: Record<string, ModelCatalogItem[]>;
  updatedAt: string;
  source: "live" | "fallback";
}

export interface PinnedEndpointAddress {
  address: string;
  family: 4 | 6;
}

export type LlmDnsLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "0.0.0.0",
  "::",
  "fd00:ec2::254",
  "localtest.me",
]);

const BLOCKED_DNS_REFLECTOR_SUFFIXES = [
  ".metadata.google.internal",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
] as const;

function isBlockedMetadataOrReflectorHost(bareHost: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(bareHost)) return true;
  return BLOCKED_DNS_REFLECTOR_SUFFIXES.some((suffix) => bareHost.endsWith(suffix));
}

function isProxyFakeIpAllowedForLlm(): boolean {
  const raw = (typeof process !== "undefined" ? process.env?.MEDIARY_ALLOW_PROXY_FAKE_IP : "")?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isFakeIpOctets(octets: [number, number, number, number]): boolean {
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isBlockedIpv4Octets(octets: [number, number, number, number], allowProxyFakeIp = false): boolean {
  const [a, b, c, d] = octets;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (!allowProxyFakeIp && isFakeIpOctets(octets)) return true; // 198.18.0.0/15 (RFC 2544 / Fake-IP)
  return false;
}

function parseDottedIpv4(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function extractMappedIpv4FromIpv6(ip6: string): [number, number, number, number] | null {
  const lower = ip6.toLowerCase();
  const dotted = /(?:^|::|:)ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted) {
    return parseDottedIpv4(dotted[1]!);
  }
  const hexPair = /(?:^|::|:)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair) {
    const hi = parseInt(hexPair[1]!, 16);
    const lo = parseInt(hexPair[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

/**
 * Checks whether a resolved IPv4/IPv6 address belongs to cloud metadata, link-local,
 * or unspecified networks (`0.0.0.0/8`, `169.254.0.0/16`, `100.100.100.200`, `::`,
 * `fe80::/10`, `fd00:ec2::254`, and IPv4-mapped IPv6 variants).
 * Explicitly permits loopback (`127.0.0.1`, `::1`) and LAN IPs for self-hosted Ollama / LM Studio.
 */
export function isBlockedLlmEndpointIp(rawIp: string, options?: { allowProxyFakeIp?: boolean }): boolean {
  const allowProxyFakeIp = options?.allowProxyFakeIp === true;
  const stripped = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!stripped) return true;
  const v4 = parseDottedIpv4(stripped);
  if (v4) return isBlockedIpv4Octets(v4, allowProxyFakeIp);
  if (stripped.includes(":")) {
    if (/^[0:]+$/.test(stripped)) return true;
    if (stripped === "fd00:ec2::254" || /^fd00:0*ec2:(?:0*:)+0*254$/.test(stripped)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(stripped)) return true;
    const mapped = extractMappedIpv4FromIpv6(stripped);
    if (mapped && isBlockedIpv4Octets(mapped, allowProxyFakeIp)) return true;
  }
  return false;
}

const BLOCKED_PRIVATE_HOST_EXACT = new Set([
  "localhost",
  "host.docker.internal",
  "gateway.docker.internal",
]);

const BLOCKED_PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".lan",
  ".home.arpa",
  ".arpa",
] as const;

function isBlockedPrivateHostname(bareHost: string): boolean {
  if (BLOCKED_PRIVATE_HOST_EXACT.has(bareHost)) return true;
  return BLOCKED_PRIVATE_HOST_SUFFIXES.some((suffix) => bareHost.endsWith(suffix));
}

export function hasOutboundHttpProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.http_proxy?.trim(),
  );
}

/**
 * Pure synchronous static URL validation shared by `resolveAndValidateEndpointUrl` and
 * guarded fetch wrappers: checks protocol (`http(s)` / `https`-only), blocked metadata/reflector
 * hostnames, private hostnames (when `blockPrivateAndLoopback` is set), and literal IPs.
 */
export function validateEndpointUrlStatic(
  rawUrl: string,
  options?: {
    requireHttps?: boolean;
    blockPrivateAndLoopback?: boolean;
  },
):
  | { ok: true; url: string; parsed: URL; bareHost: string; literalIp: PinnedEndpointAddress | null }
  | { ok: false; error: string; reason: "invalid_url" | "blocked_host" } {
  const norm = normalizeLlmBaseUrl(rawUrl);
  if (!norm) {
    return { ok: false, error: "请先填写有效的接口地址（Base URL）", reason: "invalid_url" };
  }
  let parsed: URL;
  try {
    parsed = new URL(norm);
  } catch {
    return { ok: false, error: "接口地址格式无效，请填写完整的 http(s):// 地址", reason: "invalid_url" };
  }
  if (options?.requireHttps) {
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "该地址必须使用 https:// 协议", reason: "invalid_url" };
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "接口地址仅支持 http:// 或 https:// 协议", reason: "invalid_url" };
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bareHost) {
    return { ok: false, error: "接口地址缺少有效主机名", reason: "invalid_url" };
  }
  if (isBlockedMetadataOrReflectorHost(bareHost)) {
    return { ok: false, error: "出于安全保护，禁止探测云元数据或保留网段地址", reason: "blocked_host" };
  }
  if (options?.blockPrivateAndLoopback && isBlockedPrivateHostname(bareHost)) {
    return { ok: false, error: "出于安全保护，禁止访问本地或内网私有地址", reason: "blocked_host" };
  }

  const ipVer = isIP(bareHost);
  if (ipVer === 4 || ipVer === 6) {
    // Literal 198.18.x.x / metadata / link-local IPs are ALWAYS blocked (even under Fake-IP env).
    if (isBlockedLlmEndpointIp(bareHost, { allowProxyFakeIp: false })) {
      return { ok: false, error: "出于安全保护，禁止探测云元数据或保留网段地址", reason: "blocked_host" };
    }
    if (options?.blockPrivateAndLoopback && isPrivateOrReservedIp(bareHost)) {
      return { ok: false, error: "出于安全保护，禁止访问本地或内网私有地址", reason: "blocked_host" };
    }
    return { ok: true, url: norm, parsed, bareHost, literalIp: { address: bareHost, family: ipVer } };
  }

  return { ok: true, url: norm, parsed, bareHost, literalIp: null };
}

function classifyDnsScope(
  bareHost: string,
  addresses: ReadonlyArray<{ address: string; family: number }>,
): "private" | "public" | "unknown" {
  // A mixed answer or proxy Fake-IP is not evidence for cross-endpoint
  // fallback or mobile publication, even when allowed for direct local use.
  if (addresses.some((a) => !isIP(a.address) || isTransparentProxyFakeIp(a.address))) return "unknown";
  if (addresses.every((a) => isPrivateOrReservedIp(a.address))) return "private";
  if (addresses.every((a) => !isPrivateOrReservedIp(a.address)) && !isBlockedPrivateHostname(bareHost)) {
    return "public";
  }
  return "unknown";
}

/**
 * Resolve and validate an LLM/channel endpoint hostname via DNS before any server-side request,
 * returning a pinned IP address so TCP/TLS connects strictly to the validated IP (defeating DNS rebinding).
 */
export async function resolveAndValidateEndpointUrl(
  rawUrl: string,
  options?: {
    requireHttps?: boolean;
    blockPrivateAndLoopback?: boolean;
    lookupImpl?: LlmDnsLookup;
  },
): Promise<
  | { ok: true; url: string; parsed: URL; pinned: PinnedEndpointAddress; scope: "private" | "public" | "unknown" }
  | { ok: false; error: string; reason: "invalid_url" | "blocked_host" | "dns_failed" }
> {
  const staticCheck = validateEndpointUrlStatic(rawUrl, options);
  if (!staticCheck.ok) {
    return staticCheck;
  }
  const { url: norm, parsed, bareHost, literalIp } = staticCheck;
  if (literalIp) {
    return { ok: true, url: norm, parsed, pinned: literalIp, scope: isPrivateOrReservedIp(bareHost) ? "private" : "public" };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    const lookupFn =
      options?.lookupImpl ??
      ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
    addresses = await lookupFn(bareHost);
  } catch (err) {
    return {
      ok: false,
      error: `无法解析主机名 ${bareHost}：${err instanceof Error ? err.message : String(err)}`,
      reason: "dns_failed",
    };
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, error: `主机名 ${bareHost} 未解析到有效 IP`, reason: "dns_failed" };
  }

  // Reject if ANY resolved IP points at a blocked metadata/link-local/unspecified address
  // (and when `blockPrivateAndLoopback` is set, also reject loopback/RFC1918/ULA/CGNAT).
  // Permit 198.18.0.0/15 ONLY for non-blocked public FQDNs when MEDIARY_ALLOW_PROXY_FAKE_IP=1.
  const allowProxyFakeIp =
    isProxyFakeIpAllowedForLlm() && bareHost.includes(".") && !isBlockedPrivateHostname(bareHost);
  for (const entry of addresses) {
    if (!entry?.address || isBlockedLlmEndpointIp(entry.address, { allowProxyFakeIp })) {
      return { ok: false, error: "出于安全保护，目标域名解析到了云元数据或保留网段地址", reason: "blocked_host" };
    }
    if (
      options?.blockPrivateAndLoopback &&
      isPrivateOrReservedIp(entry.address) &&
      !(allowProxyFakeIp && isTransparentProxyFakeIp(entry.address))
    ) {
      return { ok: false, error: "出于安全保护，目标域名解析到了本地或内网私有地址", reason: "blocked_host" };
    }
  }

  const scope = classifyDnsScope(bareHost, addresses);
  const first = addresses[0]!;
  const family: 4 | 6 = first.family === 6 || isIP(first.address) === 6 ? 6 : 4;
  return {
    ok: true,
    url: norm,
    parsed,
    pinned: { address: first.address, family }, scope,
  };
}

/**
 * Perform an HTTP/HTTPS request whose socket is pinned strictly to `pinned` (preventing DNS
 * rebinding) and that refuses all 3xx redirects (`redirect: "error"` semantics).
 */
export async function fetchWithPinnedAddress(
  targetUrl: string,
  pinned: PinnedEndpointAddress,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
    maxResponseBytes?: number;
    stream?: boolean;
  },
): Promise<Response> {
  const url = new URL(targetUrl);
  const isHttps = url.protocol === "https:";
  const maxBytes = init.maxResponseBytes ?? 4 * 1024 * 1024;
  const reqHeaders: Record<string, string> = { ...(init.headers ?? {}) };
  for (const key of Object.keys(reqHeaders)) {
    if (key.toLowerCase() === "accept-encoding") delete reqHeaders[key];
  }
  reqHeaders["Accept-Encoding"] = "identity";
  if (init.body !== undefined && !("Content-Length" in reqHeaders) && !("content-length" in reqHeaders)) {
    const byteLength =
      typeof init.body === "string" ? Buffer.byteLength(init.body, "utf8") : init.body.byteLength;
    reqHeaders["Content-Length"] = String(byteLength);
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let activeDecoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const pinnedLookup = (
      _hostname: string,
      options: unknown,
      callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
    ) => {
      const opts = typeof options === "object" && options !== null ? (options as { all?: boolean }) : {};
      if (opts.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const bareHostname = url.hostname.replace(/^\[|\]$/g, "");
    const reqOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: bareHostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: init.method,
      headers: reqHeaders,
      agent: false,
      lookup: pinnedLookup as unknown as http.RequestOptions["lookup"],
      ...(isHttps && isIP(bareHostname) === 0 ? { servername: bareHostname } : {}),
    };

    const onAbort = () => {
      const reason = init.signal?.reason;
      const err =
        reason instanceof Error
          ? reason
          : Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      req.destroy(err);
      activeDecoder?.destroy(err);
      activeRes?.destroy(err);
      finishError(err);
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      activeRes = res;
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.on("error", () => {});
        res.destroy();
        finishError(new TypeError("Redirect disallowed (redirect: error)"));
        return;
      }

      const effectiveStatus = status || 502;
      if (effectiveStatus < 200 || effectiveStatus > 599) {
        res.on("error", () => {});
        res.destroy();
        finishError(new Error(`Unsupported HTTP response status: ${effectiveStatus}`));
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const contentEncoding = headers.get("content-encoding")?.trim().toLowerCase();
      const decompress = contentEncoding === "gzip" || contentEncoding === "deflate" || contentEncoding === "br";
      if (decompress) {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
      const bodyless = effectiveStatus === 204 || effectiveStatus === 205 || effectiveStatus === 304;
      if (bodyless) {
        res.on("error", () => {});
        res.resume();
        res.on("close", () => init.signal?.removeEventListener("abort", onAbort));
        settled = true;
        resolve(new Response(null, { status: effectiveStatus, headers }));
        return;
      }

      const decoder = decompress
        ? contentEncoding === "gzip"
          ? zlib.createGunzip()
          : contentEncoding === "deflate"
            ? zlib.createInflate()
            : zlib.createBrotliDecompress()
        : null;
      activeDecoder = decoder;
      const source: NodeJS.ReadableStream = decoder ?? res;

      const contentType = headers.get("content-type")?.toLowerCase() ?? "";
      const shouldStream = init.stream === true || contentType.includes("text/event-stream");
      if (shouldStream) {
        let totalBytes = 0;
        let ended = false;
        let cancelled = false;
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            const failStream = (err: unknown) => {
              init.signal?.removeEventListener("abort", onAbort);
              if (cancelled || ended) return;
              ended = true;
              const error = err instanceof Error ? err : new Error(String(err));
              decoder?.destroy();
              res.destroy();
              try { controller.error(error); } catch { /* stream already closed */ }
            };
            // Always listen on raw `res` too: Readable.pipe() does not forward `error` events,
            // so destroying `res` (abort / oversize / socket reset) without an error listener
            // would throw an uncaughtException and crash Node.
            res.on("error", failStream);
            if (decoder) {
              decoder.on("error", failStream);
              res.on("close", () => {
                if (!res.complete && !cancelled && !ended) {
                  failStream(new Error("Response stream closed prematurely"));
                }
              });
              res.pipe(decoder);
            }
            source.on("data", (chunk: Buffer) => {
              if (cancelled || ended) return;
              totalBytes += chunk.byteLength;
              if (totalBytes > maxBytes) {
                failStream(new Error("Response body exceeded size limit"));
                return;
              }
              try {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                if (controller.desiredSize !== null && controller.desiredSize <= 0) source.pause();
              } catch { /* stream already closed */ }
            });
            source.on("end", () => {
              init.signal?.removeEventListener("abort", onAbort);
              if (cancelled || ended) return;
              ended = true;
              try { controller.close(); } catch { /* stream already closed */ }
            });
            source.on("close", () => {
              init.signal?.removeEventListener("abort", onAbort);
              if (cancelled || ended) return;
              ended = true;
              decoder?.destroy();
              res.destroy();
              try { controller.error(new Error("Response stream closed prematurely")); } catch { /* stream already closed */ }
            });
          },
          pull() { if (!cancelled && !ended) source.resume(); },
          cancel() {
            cancelled = true;
            init.signal?.removeEventListener("abort", onAbort);
            decoder?.destroy();
            res.destroy();
          },
        });
        settled = true;
        resolve(new Response(bodyStream, { status: effectiveStatus, headers }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const failBuffered = (err: unknown) => {
        init.signal?.removeEventListener("abort", onAbort);
        decoder?.destroy();
        res.destroy();
        finishError(err instanceof Error ? err : new Error(String(err)));
      };
      res.on("error", failBuffered);
      if (decoder) {
        decoder.on("error", failBuffered);
        res.on("close", () => {
          if (!res.complete && !settled) {
            failBuffered(new Error("Response stream closed prematurely"));
          }
        });
        res.pipe(decoder);
      }
      source.on("data", (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          failBuffered(new Error("Response body exceeded size limit"));
          return;
        }
        chunks.push(chunk);
      });
      source.on("end", () => {
        init.signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        const buf = Buffer.concat(chunks);
        let response: Response;
        try {
          response = new Response(buf, { status: effectiveStatus, headers });
        } catch (err) {
          finishError(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        settled = true;
        resolve(response);
      });
      source.on("close", () => {
        init.signal?.removeEventListener("abort", onAbort);
        if (!settled) {
          failBuffered(new Error("Response stream closed prematurely"));
        }
      });
    });

    req.on("error", (err) => {
      if (!activeRes) init.signal?.removeEventListener("abort", onAbort);
      finishError(err);
    });

    if (init.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => {
        if (!activeRes) {
          init.signal?.removeEventListener("abort", onAbort);
        }
      });
    }

    if (init.body !== undefined) {
      if (typeof init.body === "string") {
        req.write(init.body, "utf8");
      } else {
        req.write(init.body);
      }
    }
    req.end();
  });
}

function normalizeEndpointHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function endpointAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function readEndpointStreamBodyWithAbort(
  body: ReadableStream,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) {
      void reader.cancel(endpointAbortReason(signal)).catch(() => undefined);
      throw endpointAbortReason(signal);
    }
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            void reader.cancel(endpointAbortReason(signal)).catch(() => undefined);
            reject(endpointAbortReason(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : null;
    for (;;) {
      const next = abortPromise ? await Promise.race([reader.read(), abortPromise]) : await reader.read();
      if (next.done) break;
      const chunk = next.value instanceof Uint8Array ? next.value : new TextEncoder().encode(String(next.value));
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } finally {
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

async function serializeEndpointBodyAndHeaders(
  body: BodyInit | null | undefined,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ body: string | Uint8Array | undefined; headers: Record<string, string> }> {
  if (body === null || body === undefined) return { body: undefined, headers };
  if (typeof body === "string") return { body, headers };
  if (body instanceof Uint8Array) return { body, headers };
  if (body instanceof ArrayBuffer) return { body: new Uint8Array(body), headers };
  if (ArrayBuffer.isView(body)) {
    return { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), headers };
  }
  if (body instanceof URLSearchParams) return { body: body.toString(), headers };
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const req = new Request("http://localhost", { method: "POST", body });
    const ct = req.headers.get("content-type");
    const nextHeaders = { ...headers };
    if (ct && !("content-type" in nextHeaders) && !("Content-Type" in nextHeaders)) {
      nextHeaders["content-type"] = ct;
    }
    return { body: new Uint8Array(await req.arrayBuffer()), headers: nextHeaders };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { body: new Uint8Array(await body.arrayBuffer()), headers };
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return { body: await readEndpointStreamBodyWithAbort(body, signal), headers };
  }
  if (typeof body === "object" && Symbol.asyncIterator in body) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const part of body as AsyncIterable<unknown>) {
      const chunk =
        part instanceof Uint8Array
          ? part
          : typeof part === "string"
            ? Buffer.from(part, "utf8")
            : Buffer.from(String(part), "utf8");
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    return { body: Buffer.concat(chunks, total), headers };
  }
  const req = new Request("http://localhost", { method: "POST", body });
  return { body: new Uint8Array(await req.arrayBuffer()), headers };
}

export interface GuardedEndpointFetchOptions {
  expectedScope?: "private" | "public";
  requireHttps?: boolean;
  blockPrivateAndLoopback?: boolean;
  lookupImpl?: LlmDnsLookup;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
}

/**
 * Create a `fetch`-compatible transport that validates every target URL via DNS
 * (`resolveAndValidateEndpointUrl`), blocks cloud metadata / link-local / reserved IPs
 * (plus private/loopback + non-HTTPS when configured), refuses all 3xx redirects
 * (`redirect: "error"`), and pins TCP/TLS directly to the validated IP when no outbound
 * HTTP proxy environment variable is configured.
 */
export function createGuardedEndpointFetch(options?: GuardedEndpointFetchOptions): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const check = await resolveAndValidateEndpointUrl(targetUrl, {
      ...(options?.requireHttps ? { requireHttps: true } : {}),
      ...(options?.blockPrivateAndLoopback ? { blockPrivateAndLoopback: true } : {}),
      ...(options?.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
    });
    if (!check.ok) {
      throw new TypeError(check.error);
    }

    if (options?.expectedScope && check.scope !== options.expectedScope) {
      throw new TypeError("模型服务的网络范围发生变化，请重新检查连接。");
    }
    const delegateFetch =
      options?.fetchImpl ?? (hasOutboundHttpProxyEnv() ? globalThis.fetch : null);
    if (delegateFetch) {
      const res = await delegateFetch(input, { ...(init ?? {}), redirect: "error" });
      if (res.status >= 300 && res.status < 400) {
        throw new TypeError("Redirect disallowed (redirect: error)");
      }
      return res;
    }

    const baseHeaders = normalizeEndpointHeaders(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const { body, headers } = await serializeEndpointBodyAndHeaders(
      init?.body ?? (input instanceof Request ? input.body : undefined),
      baseHeaders,
      signal,
    );
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const res = await fetchWithPinnedAddress(targetUrl, check.pinned, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
      maxResponseBytes: options?.maxResponseBytes ?? 16 * 1024 * 1024,
      stream: true,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new TypeError("Redirect disallowed (redirect: error)");
    }
    return res;
  }) as typeof fetch;
}

function buildFallbackProviderModels(): Record<string, ModelCatalogItem[]> {
  const byProvider: Record<string, ModelCatalogItem[]> = {};
  for (const item of Object.values(BUILTIN_FALLBACK_CATALOG)) {
    if (
      item.status === "deprecated" ||
      !item.toolCall ||
      item.context < MODEL_GATE_MIN_CONTEXT ||
      !item.releaseDate ||
      item.releaseDate < MODEL_GATE_MIN_RELEASE_DATE
    ) {
      continue;
    }
    const list = byProvider[item.provider] ?? (byProvider[item.provider] = []);
    list.push(item);
  }
  for (const list of Object.values(byProvider)) {
    list.sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? ""));
  }
  return byProvider;
}

const MAX_REMOTE_CATALOG_ENTRIES = 2_000;
const MAX_PROVIDER_MODEL_LIST = 100;

function sanitizeCatalogItem(raw: unknown): ModelCatalogItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 160) : "";
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 160) : "";
  const provider = typeof obj.provider === "string" ? obj.provider.trim().slice(0, 80) : "";
  if (!id || !name || !provider) return null;
  if (typeof obj.toolCall !== "boolean") return null;
  const context = typeof obj.context === "number" && Number.isFinite(obj.context) && obj.context >= 0 ? Math.trunc(obj.context) : 0;
  const releaseDate =
    typeof obj.releaseDate === "string" && /^\d{4}-\d{2}(?:-\d{2})?$/.test(obj.releaseDate.trim())
      ? obj.releaseDate.trim()
      : null;
  const output =
    typeof obj.output === "number" && Number.isFinite(obj.output) && obj.output >= 0
      ? Math.trunc(obj.output)
      : 0;
  const reasoning = typeof obj.reasoning === "boolean" ? obj.reasoning : undefined;
  const vision = typeof obj.vision === "boolean" ? obj.vision : undefined;
  const status = typeof obj.status === "string" && obj.status.trim() ? obj.status.trim().slice(0, 40) : undefined;
  const structuredOutput =
    typeof obj.structuredOutput === "boolean" ? obj.structuredOutput : Boolean(obj.toolCall);

  return {
    id,
    name,
    provider,
    releaseDate,
    toolCall: obj.toolCall,
    structuredOutput,
    context,
    output,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(vision !== undefined ? { vision } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function validateModelCatalogEntries(raw: unknown): Record<string, ModelCatalogItem> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, ModelCatalogItem> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_REMOTE_CATALOG_ENTRIES) break;
    const key = k.trim().toLowerCase().slice(0, 160);
    if (!key) continue;
    const item = sanitizeCatalogItem(v);
    if (!item) continue;
    out[key] = item;
    count += 1;
  }
  return count > 0 ? out : null;
}

function validateProviderModels(raw: unknown): Record<string, ModelCatalogItem[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ModelCatalogItem[]> = {};
  let providerCount = 0;
  for (const [pid, list] of Object.entries(raw as Record<string, unknown>)) {
    if (providerCount >= 64) break;
    if (!Array.isArray(list)) continue;
    const cleanList: ModelCatalogItem[] = [];
    for (const item of list) {
      if (cleanList.length >= MAX_PROVIDER_MODEL_LIST) break;
      const clean = sanitizeCatalogItem(item);
      if (clean) cleanList.push(clean);
    }
    if (cleanList.length > 0) {
      out[pid.trim().slice(0, 80)] = cleanList;
      providerCount += 1;
    }
  }
  return out;
}

const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CATALOG_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
let cachedCatalog: {
  fetchedAt: number;
  ttlMs: number;
  url: string;
  full: FullDistilledModelCatalog;
} | null = null;

export function clearModelCatalogCache(): void {
  cachedCatalog = null;
}

export async function fetchDistilledModelCatalogFull(options?: {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<FullDistilledModelCatalog> {
  const url =
    options?.url?.trim() ||
    process.env.MEDIA_TRACK_MODELS_CATALOG_URL?.trim() ||
    DEFAULT_MODELS_CATALOG_URL;
  const nowMs = options?.nowMs ?? Date.now();

  if (cachedCatalog && cachedCatalog.url === url && nowMs - cachedCatalog.fetchedAt < cachedCatalog.ttlMs) {
    return cachedCatalog.full;
  }

  const fallbackFull: FullDistilledModelCatalog = {
    models: { ...BUILTIN_FALLBACK_CATALOG },
    providerModels: buildFallbackProviderModels(),
    updatedAt: "2026-11-30T00:00:00.000Z",
    source: "fallback",
  };

  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 4_000),
    });
    if (!res.ok) {
      cachedCatalog = { fetchedAt: nowMs, ttlMs: CATALOG_NEGATIVE_CACHE_TTL_MS, url, full: fallbackFull };
      return fallbackFull;
    }
    const payload = (await res.json()) as Partial<ModelCatalogPayload>;
    const remoteModels = validateModelCatalogEntries(payload?.models);
    if (!remoteModels) {
      cachedCatalog = { fetchedAt: nowMs, ttlMs: CATALOG_NEGATIVE_CACHE_TTL_MS, url, full: fallbackFull };
      return fallbackFull;
    }
    const mergedModels: Record<string, ModelCatalogItem> = {
      ...BUILTIN_FALLBACK_CATALOG,
      ...remoteModels,
    };
    const mergedProviderModels: Record<string, ModelCatalogItem[]> = {
      ...fallbackFull.providerModels,
      ...validateProviderModels(payload?.providerModels),
    };
    const full: FullDistilledModelCatalog = {
      models: mergedModels,
      providerModels: mergedProviderModels,
      updatedAt: typeof payload.updatedAt === "string" ? payload.updatedAt : fallbackFull.updatedAt,
      source: "live",
    };
    cachedCatalog = { fetchedAt: nowMs, ttlMs: CATALOG_CACHE_TTL_MS, url, full };
    return full;
  } catch {
    cachedCatalog = { fetchedAt: nowMs, ttlMs: CATALOG_NEGATIVE_CACHE_TTL_MS, url, full: fallbackFull };
    return fallbackFull;
  }
}

export async function fetchDistilledModelCatalog(options?: {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<Record<string, ModelCatalogItem>> {
  const full = await fetchDistilledModelCatalogFull(options);
  return full.models;
}

function readProbeThrottle(errText: string) {
  let code = "";
  let type = "";
  let detail = errText.trim();
  try {
    const error = (JSON.parse(errText) as { error?: { code?: unknown; type?: unknown; message?: unknown } } | null)?.error;
    if (typeof error?.code === "string" || typeof error?.code === "number") code = String(error.code).trim();
    if (typeof error?.type === "string") type = error.type.trim();
    const message = typeof error?.message === "string" ? error.message.trim() : "";
    const label = code || type;
    if (label || message) detail = [label ? `[${label}]` : "", message].filter(Boolean).join(" ");
  } catch {
    // Gateways and proxies also return plain text.
  }
  const description = `${type} ${detail}`;
  const rateWindow = code === "1302" ||
    /每\s*(?:\d+\s*)?(?:秒|分钟)|per[-_ ](?:second|minute)\b|\bresets? in \d+\s*(?:seconds?|minutes?)\b/i.test(description);
  const hardQuota = [code, type].some((value) => /^(?:1113|1308|1309)$/.test(value)) ||
    /(?:^|\[)(?:1113|1308|1309)(?=\s|[:：\]]|$)/.test(detail) ||
    /\binsufficient[_ ](?:quota|balance)\b|套餐已到期|余额不足/i.test(description) ||
    (!rateWindow && description.includes("使用上限"));
  const quotaHint = hardQuota || (!rateWindow && /\b(?:balance|quota)\b|余额|配额|额度/i.test(description));
  return { detail, hardQuota, quotaHint };
}

function compactProbeDetail(text: string, apiKey?: string | null): string {
  if (apiKey) text = text.replaceAll(apiKey, "[已隐藏]");
  return text.replace(/\s+/g, " ").trim().slice(0, 140);
}

function diagnoseHttpError(status: number, errText: string, apiKey?: string): string {
  if (status === 401) {
    return "API Key 无效或已过期（HTTP 401），请核对密钥后重试。";
  }
  if (status === 403) {
    return "接口拒绝访问（HTTP 403），请检查账号权限或地区限制。";
  }
  if (status === 429) {
    const { detail, quotaHint } = readProbeThrottle(errText);
    if (!detail) return "触发服务商限流或余额/配额不足（HTTP 429），请检查配额或稍后重试。";
    const label = quotaHint ? "服务商余额或配额不足" : "触发服务商限流";
    return `${label}（HTTP 429）：${compactProbeDetail(detail, apiKey)}`;
  }
  if (status >= 500) {
    return `模型服务商网关暂时异常（HTTP ${status}），请稍后重试。`;
  }
  const compact = compactProbeDetail(errText, apiKey);
  if (status === 404) {
    return `模型名称或接口地址不存在（HTTP 404），请确认 Model ID 与 Base URL 是否匹配${compact ? `：${compact}` : ""}。`;
  }
  return `接口返回 HTTP ${status}${compact ? `：${compact}` : ""}`;
}

const PROBE_USER_AGENT = CLAUDE_CODE_WIRE_USER_AGENT;
const PROBE_RETRY_DELAYS_MS = [1_200, 2_800] as const;
const PROBE_MAX_RETRY_DELAY_MS = 5_000;

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1_000;
  if (!/^[a-z]{3}/i.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const PROBE_TOOL_NAME = "ping_mediary_probe";
const PROBE_SYSTEM = "You are running a connectivity self-test. Call the probe tool once as requested. After receiving the tool result, confirm success in one short natural-language sentence without calling any more tools.";
const PROBE_RESULT = "Probe succeeded. Now reply in one short natural-language sentence confirming success. Do not call any more tools.";
const PROBE_INPUT_SCHEMA = {
  type: "object",
  properties: { nonce: { type: "string" }, ok: { type: "boolean" } },
  required: ["nonce", "ok"],
  additionalProperties: false,
};

function probeFinishedWithTools(reason: string | undefined): boolean {
  return reason === "tool_calls" || reason === "tool_use" || reason === "function_call";
}

function probeTextResult(hasText: boolean, startedAt: number): LiveToolProbeResult {
  const latencyMs = Date.now() - startedAt;
  return hasText
    ? { ok: true, latencyMs, summary: `连通、工具调用与对话回复实测通过（${latencyMs}ms）` }
    : {
        ok: false,
        latencyMs,
        summary: "模型在调用工具后无法用自然语言回复（可能是专用工具/决策模型），不能用作影伴与找片主模型。",
        reason: "no_text_reply",
      };
}

function probeSchemaMismatch(startedAt: number): LiveToolProbeResult {
  return {
    ok: false,
    latencyMs: Date.now() - startedAt,
    summary: "模型返回的工具调用与约束不一致，可能无法准确执行复杂指令",
    reason: "schema_mismatch",
  };
}

interface ProbeBudget {
  signal: AbortSignal;
  startedAt: number;
  deadlineAt: number;
}

async function postProbe<T extends { error?: { message?: string; type?: string; code?: number | string } }>(
  fetchImpl: typeof fetch,
  endpoint: string,
  headers: Record<string, string>,
  { signal, startedAt, deadlineAt }: ProbeBudget,
  payload: object,
  retry?: (errorText: string) => object | undefined,
): Promise<{ body: T } | { failure: LiveToolProbeResult }> {
  const apiKey = headers["api-key"] ?? headers["x-api-key"];
  let requestBody = payload;
  let rateLimitRetries = 0;
  let retryBadRequest = retry;
  while (true) {
    signal.throwIfAborted();
    const res = await fetchImpl(endpoint, {
      method: "POST", headers, redirect: "error", signal, body: JSON.stringify(requestBody),
    });
    let status = res.status;
    let reason = `http_${status}`;
    let errText: string;
    if (res.ok) {
      const body = (await res.json()) as T;
      signal.throwIfAborted();
      if (!body.error) return { body };
      const { code, message, type } = body.error;
      // OpenAI-compatible gateways can send a status in an HTTP 200 envelope.
      status = /^[45]\d{2}$/.test(String(code)) ? Number(code) : 0;
      reason = "gateway_error";
      const fallbackDetail = typeof type === "string" ? type : "未知错误";
      const detail = typeof message === "string" ? message : fallbackDetail;
      errText = status === 429 ? JSON.stringify({ error: body.error }) : detail;
    } else {
      errText = await res.text().catch(() => "");
      signal.throwIfAborted();
      if (res.status === 400 && retryBadRequest) {
        const retryPayload = retryBadRequest(errText);
        retryBadRequest = undefined;
        if (retryPayload) {
          requestBody = retryPayload;
          continue;
        }
      }
    }
    const backoff = PROBE_RETRY_DELAYS_MS[rateLimitRetries];
    if (status === 429 && backoff !== undefined && !readProbeThrottle(errText).hardQuota) {
      const delayMs = retryAfterMs(res.headers.get("retry-after")) ?? backoff;
      // Preserve the known 429 if the delay cannot fit the interactive probe.
      if (delayMs <= PROBE_MAX_RETRY_DELAY_MS && Date.now() + delayMs < deadlineAt) {
        rateLimitRetries += 1;
        try {
          await delay(delayMs, undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (!signal.aborted) continue;
      }
    }
    const summary = status ? diagnoseHttpError(status, errText, apiKey) : `接口返回错误：${compactProbeDetail(errText, apiKey)}`;
    return { failure: { ok: false, latencyMs: Date.now() - startedAt, summary, reason } };
  }
}

async function probeAnthropicMessages(params: ProbeBudget & {
  base: string;
  modelId: string;
  apiKey?: string | null | undefined;
  nonce: string;
  fetchImpl: typeof fetch;
}): Promise<LiveToolProbeResult> {
  const endpoint = params.base.endsWith("/messages") ? params.base : `${params.base}/messages`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": PROBE_USER_AGENT,
    "x-app": CLAUDE_CODE_WIRE_X_APP,
    "anthropic-version": ANTHROPIC_API_VERSION,
  };
  if (params.apiKey?.trim()) {
    headers["x-api-key"] = params.apiKey.trim();
  }

  type AnthropicReply = {
    error?: { message?: string; type?: string };
    stop_reason?: string;
    content?: Array<{ type?: string; id?: string; name?: string; text?: string; input?: { nonce?: unknown; ok?: unknown } }>;
  };
  const request = {
    model: params.modelId.trim(),
    max_tokens: 8192,
    system: PROBE_SYSTEM,
    tools: [{ name: PROBE_TOOL_NAME, description: "Echo nonce to verify JSON tool calling capability.", input_schema: PROBE_INPUT_SCHEMA }],
    tool_choice: { type: "auto" },
  };
  const userMessage = {
    role: "user",
    content: `Call the tool ${PROBE_TOOL_NAME} once with nonce="${params.nonce}" and ok=true. Do not reply with plain text yet.`,
  };
  const post = (messages: object[]) => postProbe<AnthropicReply>(
    params.fetchImpl, endpoint, headers, params, { ...request, messages },
  );
  const phase1 = await post([userMessage]);
  if ("failure" in phase1) return phase1.failure;
  const blocks = phase1.body.content ?? [];
  const calls = blocks.filter((c) => c.type === "tool_use");
  const call = calls.find((c) => c.name === PROBE_TOOL_NAME);
  if (!call?.input) {
    return {
      ok: false,
      latencyMs: Date.now() - params.startedAt,
      summary: "模型未按 Schema 返回工具调用（不支持可靠 function calling）",
      reason: "no_tool_call",
    };
  }
  if (calls.length !== 1 || typeof call.id !== "string" || !call.id.trim() || Object.keys(call.input).length !== 2 ||
      call.input.nonce !== params.nonce || call.input.ok !== true) {
    return probeSchemaMismatch(params.startedAt);
  }

  const phase2 = await post([
    userMessage,
    { role: "assistant", content: blocks },
    { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: PROBE_RESULT }] },
  ]);
  if ("failure" in phase2) return phase2.failure;
  const reply = phase2.body;
  const content = reply.content ?? [];
  return probeTextResult(
    !probeFinishedWithTools(reply.stop_reason) && !content.some((c) => c.type === "tool_use") &&
      content.some((c) => c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0),
    params.startedAt,
  );
}

/**
 * Verify the tool call's JSON arguments, replay its result, and require a plain
 * dialogue reply. Both requests (and any token-parameter retry) share one deadline.
 * Uses `tool_choice: "auto"` + `max_tokens: 8192` (with automatic `max_completion_tokens`
 * retry on reasoning models), dual `Authorization` + `api-key` headers, HTTP 200 `{ error }`
 * envelope detection, and native Anthropic Messages support.
 */
export async function probeModelToolCapability(input: {
  baseURL: string;
  modelId: string;
  apiKey?: string | null;
  protocol?: "openai-compatible" | "anthropic";
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  pinnedAddress?: PinnedEndpointAddress;
  lookupImpl?: LlmDnsLookup;
  requireHttps?: boolean;
  blockPrivateAndLoopback?: boolean;
}): Promise<LiveToolProbeResult> {
  const startedAt = Date.now();
  const base = normalizeLlmBaseUrl(input.baseURL);
  if (!base) {
    return { ok: false, latencyMs: 0, summary: "缺少接口地址（Base URL）", reason: "missing_base_url" };
  }
  const timeoutMs = Math.max(1, input.timeoutMs ?? 30_000);
  const budget: ProbeBudget = {
    signal: AbortSignal.timeout(Math.max(1, startedAt + timeoutMs - Date.now())),
    startedAt,
    deadlineAt: startedAt + timeoutMs,
  };
  const nonce = `m2_${(startedAt % 100_000).toString(36)}`;

  let fetchImpl: typeof fetch;
  if (input.fetchImpl) {
    fetchImpl = input.fetchImpl;
  } else {
    let pinned = input.pinnedAddress;
    if (!pinned) {
      const resolved = await resolveAndValidateEndpointUrl(base, {
        ...(input.requireHttps ? { requireHttps: true } : {}),
        ...(input.blockPrivateAndLoopback ? { blockPrivateAndLoopback: true } : {}),
        ...(input.lookupImpl ? { lookupImpl: input.lookupImpl } : {}),
      });
      if (!resolved.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          summary: resolved.error,
          reason: resolved.reason,
        };
      }
      pinned = resolved.pinned;
    }
    if (hasOutboundHttpProxyEnv()) {
      fetchImpl = (async (target, init) => {
        const res = await globalThis.fetch(target, { ...(init ?? {}), redirect: "error" });
        if (res.status >= 300 && res.status < 400) {
          throw new TypeError("Redirect disallowed (redirect: error)");
        }
        return res;
      }) as typeof fetch;
    } else {
      const pinnedTarget = pinned;
      fetchImpl = (target, init) => {
        const hdrs: Record<string, string> = {};
        if (init?.headers) {
          new Headers(init.headers).forEach((val, key) => {
            hdrs[key] = val;
          });
        }
        return fetchWithPinnedAddress(String(target), pinnedTarget, {
          method: init?.method === "GET" ? "GET" : "POST",
          headers: hdrs,
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
          ...(init?.signal ? { signal: init.signal } : {}),
        });
      };
    }
  }
  const protocol = input.protocol ?? (isAnthropicBaseUrl(base) ? "anthropic" : "openai-compatible");

  try {
    if (protocol === "anthropic") {
      return await probeAnthropicMessages({ ...budget, base, modelId: input.modelId, apiKey: input.apiKey, nonce, fetchImpl });
    }

    const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": PROBE_USER_AGENT };
    const cleanKey = input.apiKey?.trim();
    if (cleanKey) {
      headers.Authorization = `Bearer ${cleanKey}`;
      // Match `agent-model.ts`: MiMo / Azure-OpenAI read `api-key` header!
      headers["api-key"] = cleanKey;
    }

    type OpenAiReply = {
      error?: { message?: string; code?: number | string };
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | Array<{ type?: string; text?: string }> | null;
          function_call?: object | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const messages = [
      { role: "system", content: PROBE_SYSTEM },
      { role: "user", content: `Call ${PROBE_TOOL_NAME} once with nonce="${nonce}" and ok=true. Do not reply with plain text yet.` },
    ];
    let useMaxCompletionTokens = false;
    const post = (messages: object[]) => {
      const buildBody = () => ({
        model: input.modelId.trim(),
        ...(useMaxCompletionTokens ? { max_completion_tokens: 8192 } : { max_tokens: 8192 }),
        messages,
        tools: [{
          type: "function",
          function: { name: PROBE_TOOL_NAME, description: "Echo nonce to verify JSON tool calling capability.", parameters: PROBE_INPUT_SCHEMA },
        }],
        // Avoid forced-tool 400s on Claude 5.x and reasoning models.
        tool_choice: "auto",
      });
      return postProbe<OpenAiReply>(fetchImpl, endpoint, headers, budget, buildBody(), (errText) => {
        if (useMaxCompletionTokens || !/max_tokens|max_completion_tokens/i.test(errText)) return;
        useMaxCompletionTokens = true;
        return buildBody();
      });
    };

    const phase1 = await post(messages);
    if ("failure" in phase1) return phase1.failure;
    const assistantMessage = phase1.body.choices?.[0]?.message;
    const calls = assistantMessage?.tool_calls ?? [];
    const call = calls.find((c) => c.function?.name === PROBE_TOOL_NAME);
    if (!call?.function?.arguments) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        summary: "模型未按 Schema 返回工具调用（不支持可靠 function calling）",
        reason: "no_tool_call",
      };
    }

    let parsedArgs: { nonce?: unknown; ok?: unknown } | null;
    try {
      parsedArgs = JSON.parse(call.function.arguments) as typeof parsedArgs;
    } catch {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        summary: "模型返回的工具参数不是合法 JSON",
        reason: "invalid_tool_json",
      };
    }
    if (calls.length !== 1 || typeof call.id !== "string" || !call.id.trim() || parsedArgs?.nonce !== nonce ||
        parsedArgs.ok !== true || Object.keys(parsedArgs).length !== 2) {
      return probeSchemaMismatch(startedAt);
    }

    const phase2 = await post([
      ...messages,
      // Preserve provider-specific replay fields (e.g. reasoning_content / thought signatures).
      { ...assistantMessage, role: "assistant" },
      { role: "tool", tool_call_id: call.id, content: PROBE_RESULT },
    ]);
    if ("failure" in phase2) return phase2.failure;
    const reply = phase2.body.choices?.[0];
    const content = reply?.message?.content;
    const hasText = typeof content === "string" ? content.trim().length > 0
      : Array.isArray(content) && content.some((c) => c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0);
    return probeTextResult(
      hasText && !reply?.message?.tool_calls?.length && !reply?.message?.function_call &&
        !probeFinishedWithTools(reply?.finish_reason),
      startedAt,
    );
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      latencyMs,
      summary: isTimeout
        ? `能力探针超时（>${Math.round(timeoutMs / 1000)} 秒），模型响应过慢或网络/代理不通`
        : `连接失败（请检查网络、代理或接口地址）：${compactProbeDetail(error instanceof Error ? error.message : String(error), input.apiKey?.trim())}`,
      reason: isTimeout ? "timeout" : "network",
    };
  }
}
