import { bridgeVerifier, readBridgeBody, type TailnetBridge } from "./tailnet-bridge";
import { stampRemoteIngressHeaders, stampTailnetHeaders } from "./tailnet-media";
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { type Socket } from "node:net";
import { pipeline, Readable } from "node:stream";
import { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE, resolveVirtualEmbyRoute } from "./request-boundary";
export { REMOTE_INGRESS_HEADER, REMOTE_INGRESS_VALUE };

export type RemoteIngressOptions = ({
  /** The SDK cannot tell us its hostname until the first certificate has been issued. */
  hostname: string | (() => string | undefined);
  tailnet?: never;
  proxy?: { port: number; bind: "127.0.0.1" | "0.0.0.0" };
} | {
  hostname?: never;
  tailnet: TailnetBridge;
  proxy?: never;
}) & {
  port: number;
  authorize: (req: IncomingMessage) => Promise<boolean | "login">;
}

export interface RemoteIngressHandle {
  port: number;
  close(): Promise<void>;
}

const LOOPBACK = "127.0.0.1";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const EMBY_METHODS = new Set(["GET", "HEAD", "POST", "DELETE", "OPTIONS"]);
const FETCH_SITES = new Set(["same-origin", "same-site", "cross-site", "none"]);
const HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "expect",
]);
const INTERNAL = new Set([
  "via", "x-matched-path", "x-now-route-matches", REMOTE_INGRESS_HEADER,
]);
const INBOUND = new Set([
  ...INTERNAL, "x-mediary-video", "forwarded", "x-real-ip", "x-client-ip", "x-remote-ip", "x-remote-addr", "x-originating-ip",
  "true-client-ip", "fastly-client-ip", "x-cluster-client-ip", "cdn-loop", "x-original-url", "x-rewrite-url",
  "x-original-host", "x-host", "x-http-method-override", "x-method-override", "x-http-method",
  "x-media-track-worker-secret", "next-hmr-refresh", "next-instant-navigation-testing-prefetch",
]);
const OUTBOUND = new Set([...INTERNAL, "server", "x-powered-by"]);
const INTERNAL_REQUEST = /^(?:cf|x-forwarded|x-middleware|x-invoke|x-nextjs|x-next|x-prerender|x-action|x-vercel)-/;
const INTERNAL_RESPONSE = /^x-(?:middleware|invoke|upstream|envoy)-/;
const SINGLE_REQUEST = new Set([
  "host", "origin", "referer", "authorization", "content-length", "transfer-encoding", "content-type",
  "expect", "range", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
  "next-action", "rsc", "next-url", "x-emby-authorization", "x-emby-token", "x-mediabrowser-token",
  "access-control-request-method",
]);
const SINGLE_RESPONSE = new Set([
  "content-length", "transfer-encoding", "location", "content-location", "x-action-redirect",
  "content-range", "access-control-allow-origin",
]);

type Rejected = { ok: false; status: number };
function reject(status: number): Rejected {
  return { ok: false, status };
}

export function normalizeAllowedHostname(raw: string) {
  const host = raw.toLowerCase();
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)!) ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      new URL("https://" + host).hostname !== host) throw new RangeError("Invalid public hostname");
  return host;
}

export function validateHostHeader(raw: string, expected: string, protocol = "https") {
  const host = raw.toLowerCase();
  return host === expected || host === expected + (protocol === "https" ? ":443" : ":80")
    ? { ok: true as const, host: expected } : reject(421);
}

function safeSegment(segment: string) {
  // Check every decoding layer, including UTF-8 validity. Do not forward
  // a separator or dot segment that a downstream parser could interpret differently.
  try {
    for (let depth = 0; depth <= 8; depth++) {
      if (segment === "." || segment === ".." || /[\/\\\x00-\x1f\x7f]/.test(segment)) return false;
      const decoded = decodeURIComponent(segment);
      if (decoded === segment) return true;
      segment = decoded;
    }
  } catch { return false; }
  return false;
}

export function validateAndNormalizeRequestTarget(raw: string | undefined, hostname: string) {
  if (!raw?.startsWith("/") || /[^\x21-\x7e]|#|%00/i.test(raw)) return reject(400);
  if (raw.length > 8192) return reject(414);
  const firstQuery = raw.indexOf("?");
  const path = firstQuery === -1 ? raw : raw.slice(0, firstQuery);
  if (path.includes("//") || /[\\<>"{}|^\x60]/.test(path) || !path.split("/").every(safeSegment)) return reject(400);

  // Normalize unreserved path bytes only. Signed query strings are opaque.
  const pathname = path.replace(/%([0-9a-f]{2})/gi, (encoded, hex) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return /[a-z0-9._~-]/i.test(char) ? char : encoded.toUpperCase();
  });
  const search = raw.slice(path.length);
  const target = pathname + search;
  const origin = "https://" + hostname;
  const parsed = new URL(target, origin);
  if (parsed.origin !== origin || parsed.pathname !== pathname) return reject(400);
  return { ok: true as const, target, pathname, search };
}

export const isVirtualEmbyPathname = (path: string) => resolveVirtualEmbyRoute(path) !== null;

export function parseStrictOriginHeader(raw: string) {
  if (raw.toLowerCase() === "null") return reject(403);
  if (!/^https?:\/\/[^/\\\s?#@]+$/i.test(raw)) return reject(400);
  try {
    const { origin, protocol, hostname } = new URL(raw);
    return { ok: true as const, origin, protocol, hostname };
  } catch { return reject(400); }
}

/** Use the undecorated header pairs so Node's duplicate handling cannot hide
 * a second authorization field or an ambiguous message length. */
function parseHeaders(raw: readonly string[], unique: Set<string>) {
  const fields = new Map<string, string[]>();
  if (raw.length % 2 !== 0) return null;
  try {
    for (let i = 0; i < raw.length; i += 2) {
      const key = raw[i]!.toLowerCase();
      const value = raw[i + 1]!;
      http.validateHeaderName(key);
      http.validateHeaderValue(key, value);
      if (["__proto__", "prototype", "constructor"].includes(key)) return null;
      const list = fields.get(key);
      if (!list) fields.set(key, [value]);
      else if (unique.has(key)) return null;
      else list.push(value);
    }
    const first = (key: string) => fields.get(key)?.[0];
    const length = first("content-length")?.trim();
    const encoding = first("transfer-encoding");
    if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) return null;
    if (encoding !== undefined && (length !== undefined || encoding.trim().toLowerCase() !== "chunked")) return null;
    const hop = new Set(HOP_HEADERS);
    for (const token of fields.get("connection")?.join(",").toLowerCase().split(",") ?? []) {
      const key = token.trim();
      if (key) { http.validateHeaderName(key); hop.add(key); }
    }
    return { fields, first, hop, length: length === undefined ? undefined : Number(length), chunked: encoding !== undefined };
  } catch { return null; }
}

function checkOrigin(headers: NonNullable<ReturnType<typeof parseHeaders>>, method: string, hostname: string, emby: boolean, protocol = "https") {
  const { fields, first } = headers;
  const expected = protocol + "://" + hostname;
  const action = fields.has("next-action");
  const site = first("sec-fetch-site")?.trim().toLowerCase();
  if (site !== undefined && !FETCH_SITES.has(site)) return reject(400);
  const ref = first("referer");
  let referer: URL | undefined;
  if (ref !== undefined) {
    try { referer = new URL(ref); } catch { return reject(400); }
    if (!["https:", "http:"].includes(referer.protocol) || referer.username || referer.password) return reject(400);
  }
  const raw = first("origin");
  const parsed = raw === undefined ? undefined : parseStrictOriginHeader(raw);
  if (parsed && !parsed.ok) return parsed;
  const origin = parsed?.origin;
  const foreign = !!origin && origin !== expected;
  if (foreign) {
    if (!emby || action || fields.has("rsc") || !EMBY_METHODS.has(method)) return reject(403);
    if (parsed?.hostname === hostname && parsed.protocol !== protocol + ":") return reject(403);
    const preflight = first("access-control-request-method");
    if (method === "OPTIONS" && preflight !== undefined && !EMBY_METHODS.has(preflight.trim().toUpperCase())) return reject(403);
  } else if (origin && site === "cross-site") return reject(403);

  if (action && (method !== "POST" || origin !== expected || (site && site !== "same-origin"))) return reject(403);
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    if ((!emby || !origin) && site && site !== "same-origin" && site !== "none") return reject(403);
    if (!emby && (origin !== expected || referer && referer.origin !== expected)) return reject(403);
  }
  return { ok: true as const, origin, foreign };
}

export function validateAndSanitizeRequest(input: {
  method: string | undefined; rawUrl: string | undefined; httpVersionMajor: number; httpVersionMinor: number;
  rawHeaders: readonly string[]; expectedHostname: string; protocol?: "http" | "https";
}) {
  const { method, expectedHostname, rawHeaders, httpVersionMajor, httpVersionMinor } = input;
  if (httpVersionMajor !== 1 || ![0, 1].includes(httpVersionMinor)) return reject(505);
  if (!method || !METHODS.includes(method)) return reject(405);
  const target = validateAndNormalizeRequestTarget(input.rawUrl, expectedHostname);
  if (!target.ok) return target;
  if (rawHeaders.length > 200) return reject(431);
  const headers = parseHeaders(rawHeaders, SINGLE_REQUEST);
  if (!headers) return reject(400);
  const { fields, first, hop, length, chunked } = headers;
  const rawHost = first("host");
  if (!rawHost) return reject(400);
  const host = validateHostHeader(rawHost, expectedHostname, input.protocol);
  if (!host.ok) return host;
  const hasBody = chunked || !!length;
  const read = ["GET", "HEAD", "OPTIONS"].includes(method);
  if ((read && hasBody) || (chunked && httpVersionMinor === 0)) return reject(400);
  if (fields.has("expect") && first("expect")?.toLowerCase() !== "100-continue") return reject(417);

  const isEmbyRoute = isVirtualEmbyPathname(target.pathname);
  const source = checkOrigin(headers, method, expectedHostname, isEmbyRoute, input.protocol);
  if (!source.ok) return source;
  const forwardHeaders: Record<string, string> = Object.create(null);
  for (const [key, values] of fields) {
    if (hop.has(key) || INBOUND.has(key) || INTERNAL_REQUEST.test(key)) continue;
    if (key.startsWith("x-mediary-") && key !== "x-mediary-session" && key !== "x-mediary-view") continue;
    if (key === "host" || key === "origin" || key === "content-length") continue;
    if (source.foreign && key === "cookie") continue;
    forwardHeaders[key] = values.join(key === "cookie" ? "; " : ", ");
  }
  // Reconstruct trusted fields last, even if nominated by Connection.
  if (!read && !chunked) forwardHeaders["content-length"] = String(length ?? 0);
  if (source.origin) forwardHeaders.origin = source.origin;
  forwardHeaders.host = forwardHeaders["x-forwarded-host"] = expectedHostname;
  forwardHeaders["x-forwarded-proto"] = input.protocol ?? "https";
  forwardHeaders[REMOTE_INGRESS_HEADER] = REMOTE_INGRESS_VALUE;

  return {
    ...target, method, isEmbyRoute, isCrossOriginEmby: source.foreign, hasBody, forwardHeaders,
    sanitizedRawHeaders: Object.entries(forwardHeaders).flat(),
  };
}

/** Rewrite only redirects generated by the local web process. In particular
 * never reserialize signed cloud drive URLs, which may depend on byte order. */
export function sanitizeRedirectTarget(raw: string, hostname: string, port: number, protocol = "https") {
  const value = raw.trim();
  if (!value || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  const relative = value.startsWith("//");
  let url: URL;
  try { url = new URL(relative ? "https:" + value : value); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(host) ||
      host === "[::]" || host === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:/.test(host)) {
    if (url.protocol !== "http:" || Number(url.port || 80) !== port) return null;
    return protocol + "://" + hostname + url.pathname + url.search + url.hash;
  }
  if (host === hostname && url.protocol === "http:" && !url.port) {
    return protocol + "://" + hostname + url.pathname + url.search + url.hash;
  }
  return relative ? "https:" + value : value;
}

export function sanitizeUpstreamResponseHeaders(input: {
  method: string; statusCode: number; rawHeaders: readonly string[]; expectedHostname: string; upstreamPort: number; protocol?: "http" | "https" | undefined;
}) {
  const { rawHeaders, statusCode } = input;
  const parsed = rawHeaders.length <= 400 && parseHeaders(rawHeaders, SINGLE_RESPONSE);
  if (!parsed) return reject(502);
  const headers: OutgoingHttpHeaders = Object.create(null);
  for (const [key, values] of parsed.fields) {
    if (parsed.hop.has(key) || OUTBOUND.has(key) || INTERNAL_RESPONSE.test(key)) continue;
    if (key.startsWith("x-mediary-") && !["x-mediary-video", "x-mediary-session", "x-mediary-view"].includes(key)) continue;
    if (key === "content-length") {
      if (statusCode >= 200 && statusCode !== 204 && statusCode !== 304) headers[key] = String(parsed.length);
    } else if (key === "location" || key === "content-location" || key === "x-action-redirect") {
      const value = values[0]!;
      const suffix = key === "x-action-redirect" ? value.match(/;(?:push|replace)$/i)?.[0] ?? "" : "";
      const url = sanitizeRedirectTarget(value.slice(0, value.length - suffix.length), input.expectedHostname, input.upstreamPort, input.protocol);
      if (!url) return reject(502);
      headers[key] = url + suffix;
    } else headers[key] = key === "set-cookie" ? values : values.join(", ");
  }
  return { ok: true as const, headers };
}

const allow = METHODS.join(", ");
function closeAfterReply(socket: Socket) {
  const timer = setTimeout(() => socket.destroy(), 1000);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

/** Only the explicitly configured reverse-proxy listener can bind beyond loopback. */
export async function openRemoteIngress(opts: RemoteIngressOptions): Promise<RemoteIngressHandle> {
  const { tailnet } = opts;
  const verify = tailnet && bridgeVerifier(tailnet);
  let pinned = typeof opts.hostname === "string" ? normalizeAllowedHostname(opts.hostname) : undefined;
  const { port, authorize } = opts;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof authorize !== "function") {
    throw new RangeError("Invalid remote ingress configuration");
  }
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const rejected = new WeakSet<Socket>();
  let closing: Promise<void> | undefined;

  function deny(req: IncomingMessage, res: ServerResponse, status: number) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    rejected.add(req.socket);
    req.pause();
    req.socket.pause();
    const body = http.STATUS_CODES[status] ?? "Forbidden";
    res.writeHead(status, {
      "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body),
      "cache-control": "no-store", "x-content-type-options": "nosniff", connection: "close",
      ...(status === 405 && { allow }),
    });
    closeAfterReply(req.socket);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, expectContinue: boolean) {
    if (rejected.has(req.socket)) return;
    const bridge = verify?.(req);
    if (tailnet && !bridge) return deny(req, res, 403);
    const protocol = bridge?.origin.startsWith("http:") ? "http" : "https";
    if (!pinned && typeof opts.hostname === "function") {
      const hostname = opts.hostname();
      if (hostname) pinned = normalizeAllowedHostname(hostname);
    }
    const expectedHostname = bridge ? new URL(bridge.origin).hostname : pinned;
    if (closing || !expectedHostname) return deny(req, res, 503);
    const validated = validateAndSanitizeRequest({
      method: req.method, rawUrl: req.url, rawHeaders: req.rawHeaders,
      httpVersionMajor: req.httpVersionMajor, httpVersionMinor: req.httpVersionMinor, expectedHostname, protocol,
    });
    if (!validated.ok) return deny(req, res, validated.status);
    let body: Buffer[] | undefined;
    if (bridge) {
      if (bridge.digest !== "-") {
        const checked = await readBridgeBody(req, bridge.digest, () => { if (expectContinue) res.writeContinue(); });
        if (typeof checked === "number") return deny(req, res, checked);
        body = checked.chunks;
        validated.forwardHeaders["content-length"] = String(checked.length);
      }
      if (!bridge.consume()) return deny(req, res, 403);
      stampTailnetHeaders(validated.forwardHeaders, bridge.path);
    } else if (opts.proxy) {
      stampRemoteIngressHeaders(validated.forwardHeaders, "proxy");
    } else {
      const rawCfIp = req.headers["cf-connecting-ip"];
      const cfIp = Array.isArray(rawCfIp) ? rawCfIp[0] : rawCfIp;
      stampRemoteIngressHeaders(validated.forwardHeaders, "opentunnel", cfIp);
    }
    req.url = validated.target;
    req.headers = { ...validated.forwardHeaders };
    req.rawHeaders = Object.entries(req.headers).flat().filter((v): v is string => typeof v === "string");
    let verdict: boolean | "login";
    try { verdict = await authorize(req); } catch { return deny(req, res, 503); }
    if ((req.destroyed && !req.complete) || res.destroyed || res.writableEnded || rejected.has(req.socket)) return;
    if (closing) return deny(req, res, 503);
    if (verdict === "login" && ["GET", "HEAD"].includes(validated.method)) {
      res.writeHead(303, { location: "/login", "cache-control": "no-store", "referrer-policy": "no-referrer" });
      return res.end();
    }
    if (verdict !== true) return deny(req, res, 403);
    if (bridge && !tailnet?.accepts(bridge.origin)) return deny(req, res, 403);
    if (expectContinue && !body) res.writeContinue();

    // Canonicalize native player aliases here. A Next rewrite based on the
    // external https scheme would try TLS against the plain HTTP loopback.
    const alias = resolveVirtualEmbyRoute(validated.pathname);
    const target = alias && alias !== "pass" ? alias + validated.search : validated.target;
    const upstream = http.request({
      host: LOOPBACK, port, method: validated.method, path: target,
      headers: validated.forwardHeaders, agent,
    });
    const abort = () => { req.unpipe(upstream); upstream.destroy(); };
    res.once("close", () => { if (!res.writableFinished) abort(); });
    req.once("aborted", abort);
    upstream.on("error", () => deny(req, res, 502));
    upstream.once("response", response => {
      const statusCode = response.statusCode ?? 502;
      const result = sanitizeUpstreamResponseHeaders({
        method: validated.method, statusCode, rawHeaders: response.rawHeaders, expectedHostname, upstreamPort: port, protocol,
      });
      if (closing || res.destroyed || !result.ok) {
        response.destroy();
        return deny(req, res, 502);
      }
      if (!validated.pathname.startsWith("/_next/static/")) result.headers["cache-control"] = "private, no-store";
      res.writeHead(statusCode, result.headers);
      res.flushHeaders();
      if (validated.method === "HEAD" || statusCode < 200 || statusCode === 204 || statusCode === 304) {
        response.on("error", () => res.destroy());
        response.resume();
        res.end();
        return;
      }
      // Propagate backpressure and aborts both ways. A partial response must
      // be distinguishable from successful EOF for media and Cue streams.
      pipeline(response, res, () => {});
    });
    if (body) Readable.from(body).pipe(upstream);
    else if (validated.hasBody && !req.readableEnded) req.pipe(upstream);
    else upstream.end();
  }

  function dispatch(req: IncomingMessage, res: ServerResponse, expectContinue = false) {
    req.on("error", () => res.destroy());
    res.on("error", () => res.destroy());
    void handle(req, res, expectContinue).catch(() => deny(req, res, 502));
  }
  const server = http.createServer({
    requireHostHeader: true, maxHeaderSize: 16 * 1024,
    headersTimeout: 15_000, requestTimeout: 120_000, keepAliveTimeout: 5_000,
  }, dispatch);
  // Disable silent header truncation. Reject the whole request at our limit.
  server.maxHeadersCount = 0;
  server.on("checkContinue", (req, res) => dispatch(req, res, true));
  function rejectSocket(socket: Socket, status: number) {
    if (!socket.writable || rejected.has(socket)) return socket.destroy();
    rejected.add(socket);
    closeAfterReply(socket);
    socket.end("HTTP/1.1 " + status + " " + http.STATUS_CODES[status] +
      "\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n");
  }
  server.on("clientError", (err: NodeJS.ErrnoException, socket) =>
    rejectSocket(socket as Socket, err.code === "HPE_HEADER_OVERFLOW" ? 431 : 400));
  server.on("connect", (_, socket) => rejectSocket(socket as Socket, 405));
  server.on("upgrade", (_, socket) => rejectSocket(socket as Socket, 400));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.proxy?.port ?? 0, opts.proxy?.bind ?? LOOPBACK, () => { server.off("error", reject); resolve(); });
  });
  const bound = server.address();
  if (!bound || typeof bound === "string" || bound.address !== (opts.proxy?.bind ?? LOOPBACK)) {
    server.close();
    throw new Error("Unexpected listener address");
  }
  return {
    port: bound.port,
    close() {
      closing ??= new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
        agent.destroy();
      });
      return closing;
    },
  };
}
