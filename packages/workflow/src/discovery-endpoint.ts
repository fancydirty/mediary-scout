import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP, type TcpNetConnectOpts } from "node:net";
import { networkInterfaces } from "node:os";
import { ConnectorManifestSchema, type ConnectorManifest } from "./connector-protocol.js";

export const DISCOVERY_LIMITS = {
  manifest: { maxBytes: 16 * 1024, timeoutMs: 8_000 },
  // Allow time for media searches queued behind a connector's concurrency limit.
  mediaSearch: { maxBytes: 2 * 1024 * 1024, timeoutMs: 60_000, maxRequestBytes: 4 * 1024 },
  subtitleSearch: { maxBytes: 128 * 1024, timeoutMs: 15_000 },
  subtitleFetch: { maxBytes: 8 * 1024 * 1024, timeoutMs: 20_000 },
} as const;

export type DiscoveryEndpointFailureReason =
  | "invalid_url" | "ssrf_blocked" | "unreachable" | "auth_failed" | "http_error"
  | "redirect" | "invalid_json" | "body_too_large" | "request_too_large";

export class DiscoveryEndpointError extends Error {
  readonly timedOut?: boolean;
  constructor(
    readonly reason: DiscoveryEndpointFailureReason,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown; timedOut?: boolean },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DiscoveryEndpointError";
    if (options?.timedOut) this.timedOut = true;
  }
}

/** A different representation may be available. Never parse or return damaged bytes. */
export class DiscoveryEncodingError extends DiscoveryEndpointError {
  constructor() {
    super("invalid_json", "Discovery endpoint did not return valid UTF-8 JSON");
  }
}

const RETIRED_HOST_SHA256 = "63f54cbd934d2b76de6c2d296651ee711c6bcdf112e6c7aa731b4c2fc12ea87f";

/** Refuse the retired default without shipping its hostname in production. */
export function isRetiredDiscoveryBaseUrl(baseURL: string): boolean {
  try {
    const hostname = new URL(baseURL.trim()).hostname.toLowerCase().replace(/\.+$/, "");
    return createHash("sha256").update(hostname).digest("hex") === RETIRED_HOST_SHA256;
  } catch {
    return false;
  }
}

export function normalizeDiscoveryBaseUrl(rawUrl: string): string {
  // Check before WHATWG parsing, which silently resolves dot segments, rewrites
  // backslashes and strips some ASCII controls and empty credentials.
  const match = /^https?:\/\/([^/?#]+)([^?#]*)$/i.exec(rawUrl);
  if (!match || /[\\\p{Cc}]|%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/iu.test(rawUrl) ||
      match[1]!.includes("@") || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(match[2]!)) {
    throw new DiscoveryEndpointError("invalid_url", "Discovery URL must be HTTP(S) without credentials, query, fragment or dot segments");
  }
  try {
    const url = new URL(rawUrl);
    if (!url.hostname || url.hostname.includes("%")) throw new Error();
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    throw new DiscoveryEndpointError("invalid_url", "Invalid discovery URL");
  }
}

export interface DiscoveryAddress { address: string; family: number }
export type DiscoveryLookup = (hostname: string, options: { all: true }) => Promise<DiscoveryAddress[]>;
export type DiscoveryNetworkClass = "public" | "private";
export interface DiscoveryEndpointOptions {
  bearerToken?: string;
  expectedNetworkClass?: DiscoveryNetworkClass;
  /** Trusted test seam. Production leaves this unset and uses the pinned socket. */
  fetchImpl?: typeof fetch;
  lookupImpl?: DiscoveryLookup;
  signal?: AbortSignal;
}
export interface ResolvedDiscoveryEndpoint {
  url: URL;
  hostname: string;
  address: string;
  family: 4 | 6;
  /** Every address here has passed the same policy; used for safe A/AAAA fallback. */
  addresses: readonly DiscoveryAddress[];
  privateNetwork: boolean;
  networkClass: DiscoveryNetworkClass;
}

const blocked = new BlockList();
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addSubnet("198.18.0.0", 15, "ipv4");
blocked.addSubnet("224.0.0.0", 4, "ipv4");
blocked.addSubnet("240.0.0.0", 4, "ipv4");
blocked.addAddress("100.100.100.200", "ipv4");
blocked.addAddress("fd00:ec2::254", "ipv6");
blocked.addAddress("fd00:ec2::23", "ipv6");
// Do not permit transition addresses to tunnel around IPv4 policy.
blocked.addSubnet("2001::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const local = new BlockList();
for (const [ip, prefix] of [["10.0.0.0", 8], ["127.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]] as const) {
  local.addSubnet(ip, prefix, "ipv4");
}
local.addSubnet("fc00::", 7, "ipv6");
local.addAddress("::1", "ipv6");

const ipv6GlobalOrMapped = new BlockList();
ipv6GlobalOrMapped.addSubnet("2000::", 3, "ipv6");
ipv6GlobalOrMapped.addSubnet("::ffff:0:0", 96, "ipv6");

function addressPolicy(address: string, family: number): "private" | "public" | "blocked" {
  if ((family !== 4 && family !== 6) || isIP(address) !== family || address.includes("%")) return "blocked";
  const protocol = family === 4 ? "ipv4" : "ipv6";
  // BlockList checks IPv4 subnet rules against IPv4-mapped IPv6 too.
  if (blocked.check(address, protocol)) return "blocked";
  if (local.check(address, protocol)) return "private";
  if (family === 6 && !ipv6GlobalOrMapped.check(address, "ipv6")) return "blocked";
  return "public";
}

async function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function validateAndResolveDiscoveryEndpoint(
  rawUrl: string,
  options: Pick<DiscoveryEndpointOptions, "lookupImpl" | "signal" | "expectedNetworkClass"> = {},
): Promise<ResolvedDiscoveryEndpoint> {
  const url = new URL(normalizeDiscoveryBaseUrl(rawUrl));
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);
  let addresses: DiscoveryAddress[];
  try {
    options.signal?.throwIfAborted();
    const resolveAll: DiscoveryLookup = options.lookupImpl ?? lookup;
    addresses = literalFamily
      ? [{ address: hostname, family: literalFamily }]
      : await abortable(resolveAll(hostname, { all: true }), options.signal);
  } catch {
    throw new DiscoveryEndpointError("unreachable", "Could not resolve the discovery host");
  }
  const first = addresses[0];
  if (!first) throw new DiscoveryEndpointError("unreachable", "The discovery host did not resolve to an address");
  const policies = new Set(addresses.map(({ address, family }) => addressPolicy(address, family)));
  if (policies.has("blocked") || policies.size > 1 || (first.family !== 4 && first.family !== 6)) {
    throw new DiscoveryEndpointError("ssrf_blocked", "Discovery host resolved to a prohibited address or to mixed public and private addresses");
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (port === (process.env.PORT?.trim() || "3000")) {
    const interfaces = new BlockList();
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        interfaces.addAddress(entry.address.split("%", 1)[0]!, entry.family === "IPv4" ? "ipv4" : "ipv6");
      }
    }
    if (addresses.some(({ address, family }) => {
      const protocol = family === 4 ? "ipv4" : "ipv6";
      return loopback.check(address, protocol) || interfaces.check(address, protocol);
    })) {
      throw new DiscoveryEndpointError("ssrf_blocked", "Discovery endpoint cannot use Mediary's own listening port");
    }
  }
  const privateNetwork = policies.has("private");
  const networkClass = privateNetwork ? "private" : "public";
  if (options.expectedNetworkClass && networkClass !== options.expectedNetworkClass) {
    throw new DiscoveryEndpointError("ssrf_blocked", "Discovery host changed network class (public/private); re-probe in Settings to authorize");
  }
  return { url, hostname, address: first.address, family: first.family, addresses, privateNetwork, networkClass };
}

export interface FetchDiscoveryJsonOptions extends DiscoveryEndpointOptions {
  /** Credentials are allowed only at this origin, regardless of the route. */
  expectedOrigin?: string;
  authHeader?: { name: string; value: string };
  /** Query parameters are added after the endpoint URL passes validation. */
  searchParams?: URLSearchParams;
  /** A configuration probe must refuse, not silently omit, a supplied token. */
  rejectPublicHttpToken?: boolean;
  /** Protect login payloads as well as headers at the final pinned destination. */
  requireSecureTransport?: boolean;
  body?: object;
  maxRequestBytes?: number;
  maxBytes: number;
  timeoutMs: number;
}

export async function fetchDiscoveryJson(url: string, options: FetchDiscoveryJsonOptions): Promise<unknown> {
  return (await fetchResolvedDiscoveryJson(url, options)).json;
}

export async function fetchResolvedDiscoveryJson(url: string, options: FetchDiscoveryJsonOptions): Promise<{ json: unknown; networkClass: DiscoveryNetworkClass }> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined && options.maxRequestBytes !== undefined && Buffer.byteLength(body) > options.maxRequestBytes) {
    throw new DiscoveryEndpointError("request_too_large", "Discovery request exceeds its byte limit");
  }
  let endpoint: ResolvedDiscoveryEndpoint;
  try {
    endpoint = await validateAndResolveDiscoveryEndpoint(url, { ...options, signal });
  } catch (error) {
    if (timeout.aborted && error instanceof DiscoveryEndpointError && error.reason === "unreachable") {
      throw new DiscoveryEndpointError("unreachable", error.message, undefined, { cause: error, timedOut: true });
    }
    throw error;
  }
  if (options.searchParams) endpoint.url.search = options.searchParams.toString();
  const headers: Record<string, string> = { Accept: "application/json", "Accept-Encoding": "identity" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(body));
  }
  if ((options.requireSecureTransport || options.rejectPublicHttpToken && (options.authHeader || options.bearerToken)) &&
      (options.expectedOrigin !== endpoint.url.origin || endpoint.url.protocol !== "https:" && !endpoint.privateNetwork)) {
    throw new DiscoveryEndpointError("invalid_url", "访问密钥仅能发送到已确认的服务地址，公网服务必须使用 HTTPS。");
  }
  if (options.bearerToken && options.expectedOrigin === endpoint.url.origin) {
    if (endpoint.url.protocol === "https:" || endpoint.privateNetwork) {
      headers["Authorization"] = `Bearer ${options.bearerToken}`;
    }
  }
  if (options.authHeader && options.expectedOrigin === endpoint.url.origin && (endpoint.url.protocol === "https:" || endpoint.privateNetwork)) {
    headers[options.authHeader.name] = options.authHeader.value;
  }
  const method = body === undefined ? "GET" : "POST";
  try {
    const fetchImpl = options.fetchImpl;
    const json = fetchImpl
      ? await readTestResponse(await abortable(fetchImpl(endpoint.url.href, {
          method, headers, redirect: "manual", signal, ...(body === undefined ? {} : { body }),
        }), signal), options.maxBytes, signal)
      : await readPinnedResponse(await requestPinned(endpoint, { method, headers, body, signal }), options.maxBytes);
    signal.throwIfAborted();
    let decoded: string;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(json); }
    catch { throw new DiscoveryEncodingError(); }
    try {
      return { json: JSON.parse(decoded), networkClass: endpoint.networkClass };
    } catch {
      throw new DiscoveryEndpointError("invalid_json", "Discovery endpoint did not return valid UTF-8 JSON");
    }
  } catch (error) {
    if (error instanceof DiscoveryEndpointError) throw error;
    throw new DiscoveryEndpointError(
      "unreachable",
      "Could not reach the discovery endpoint or read its response",
      undefined,
      { cause: error, timedOut: timeout.aborted || (error instanceof Error && error.name === "TimeoutError") },
    );
  }
}

function requestPinned(
  endpoint: ResolvedDiscoveryEndpoint,
  options: { method: string; headers: Record<string, string>; body: string | undefined; signal: AbortSignal },
): Promise<IncomingMessage> {
  const tls = endpoint.url.protocol === "https:";
  const request = tls ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const requestOptions: RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamily"> = {
      method: options.method,
      headers: options.headers,
      signal: options.signal,
      agent: false, // Never reuse a socket selected for a previous DNS answer.
      autoSelectFamily: true,
      ...(tls && !isIP(endpoint.hostname) ? { servername: endpoint.hostname } : {}),
      lookup: (_host, lookupOptions, callback) => {
        // Node may try another validated address before sending the request (e.g.
        // localhost resolves to ::1 and 127.0.0.1 but Docker only listens on IPv4).
        if (lookupOptions.all) callback(null, [...endpoint.addresses]);
        else callback(null, endpoint.address, endpoint.family);
      },
    };
    const req = request(endpoint.url, requestOptions, resolve);
    req.once("error", reject);
    req.end(options.body);
  });
}

function checkResponse(status: number, contentLength: string | undefined, maxBytes: number): void {
  if (status >= 300 && status < 400) throw new DiscoveryEndpointError("redirect", "Discovery redirects are not allowed", status);
  if (status === 401 || status === 403) throw new DiscoveryEndpointError("auth_failed", "Discovery authentication failed", status);
  if (status !== 200) throw new DiscoveryEndpointError("http_error", `Discovery endpoint returned HTTP ${status}`, status);
  if (contentLength !== undefined && Number(contentLength) > maxBytes) throw bodyTooLarge();
}

function bodyTooLarge(): DiscoveryEndpointError {
  return new DiscoveryEndpointError("body_too_large", "Discovery response exceeds its byte limit");
}

async function readPinnedResponse(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  try {
    checkResponse(response.statusCode ?? 0, response.headers["content-length"], maxBytes);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw bodyTooLarge();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    if (!response.readableEnded) response.destroy();
  }
}

async function readTestResponse(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const reader = response.body?.getReader();
  try {
    if (response.redirected) throw new DiscoveryEndpointError("redirect", "Discovery redirects are not allowed");
    checkResponse(response.status, response.headers.get("content-length") ?? undefined, maxBytes);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (reader) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw bodyTooLarge();
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    // A custom injected stream's cancel hook must not extend the deadline.
    void reader?.cancel().catch(() => undefined);
  }
}

export type ConnectorManifestProbeResult =
  | { ok: true; normalizedBaseUrl: string; origin: string; networkClass: DiscoveryNetworkClass; manifest: ConnectorManifest }
  | { ok: false; reason: "invalid_url" | "ssrf_blocked" | "unreachable" | "auth_failed" | "http_error" | "invalid_manifest"; message: string; status?: number; unrecognizedAt?: DiscoveryNetworkClass };

export async function probeConnectorManifest(baseUrl: string, options: DiscoveryEndpointOptions = {},
  discover = false): Promise<ConnectorManifestProbeResult> {
  try {
    const normalizedBaseUrl = normalizeDiscoveryBaseUrl(baseUrl);
    const origin = new URL(normalizedBaseUrl).origin;
    const deadline = AbortSignal.timeout(DISCOVERY_LIMITS.manifest.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    // Bind all routes of a discovery attempt to one network class, including
    // 404/HTML responses. Each actual request still resolves and pins its socket.
    const expected = options.expectedNetworkClass ?? (discover
      ? (await validateAndResolveDiscoveryEndpoint(normalizedBaseUrl, { ...options, signal })).networkClass : undefined);
    const routes = discover ? ["/manifest.json", "/.well-known/mediary-connector.json"] : ["/manifest.json"];
    for (const path of routes) {
      try {
        const { json, networkClass } = await fetchResolvedDiscoveryJson(normalizedBaseUrl + path, {
          ...options, ...DISCOVERY_LIMITS.manifest, expectedOrigin: origin, rejectPublicHttpToken: true,
          ...(expected ? { expectedNetworkClass: expected } : {}), signal,
        });
        const parsed = ConnectorManifestSchema.safeParse(json);
        if (parsed.success) return { ok: true, normalizedBaseUrl, origin, networkClass, manifest: parsed.data };
        // A malformed or future version of the declared protocol is not an
        // invitation to send credentials to a different API.
        if (json && typeof json === "object" && "protocol" in json && json.protocol === "mediary-connector") {
          return { ok: false, reason: "invalid_manifest", message: "服务声明不符合巡影连接器协议 v1，请检查服务版本。" };
        }
      } catch (error) {
        if (!discover || !(error instanceof DiscoveryEndpointError) ||
            !(error.reason === "invalid_json" || error.status === 404 || error.status === 405)) throw error;
      }
    }
    return { ok: false, reason: "invalid_manifest", message: "未识别到服务声明，请检查服务根地址。",
      ...(discover && expected ? { unrecognizedAt: expected } : {}) };
  } catch (error) {
    return discoveryProbeFailure(error);
  }
}

export function discoveryProbeFailure(error: unknown): Extract<ConnectorManifestProbeResult, { ok: false }> {
  if (!(error instanceof DiscoveryEndpointError)) return { ok: false, reason: "unreachable", message: "Could not probe the discovery endpoint" };
  const reason = error.reason === "redirect" ? "http_error"
    : error.reason === "invalid_json" || error.reason === "body_too_large" || error.reason === "request_too_large" ? "invalid_manifest"
    : error.reason;
  return { ok: false, reason, message: error.message, ...(error.status !== undefined ? { status: error.status } : {}) };
}
