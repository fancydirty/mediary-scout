import { normalizeMobileLlmBaseUrl } from "@media-track/workflow/sync";
import { canonicalLlmEndpoint, readModelStatus } from "./llm-providers";
import {
  FREE_LLM_PRESET,
  fetchWithPinnedAddress,
  hasOutboundHttpProxyEnv,
  isFreeLlmPreset,
  normalizeLlmBaseUrl,
  normalizeTelegramApiRoot,
  resolveAndValidateEndpointUrl,
  validateEndpointUrlStatic,
  sanitizeLlmApiKey,
  type LlmDnsLookup,
  type PinnedEndpointAddress,
} from "@media-track/workflow";

export {
  fetchWithPinnedAddress,
  hasOutboundHttpProxyEnv,
  resolveAndValidateEndpointUrl,
  type LlmDnsLookup,
  type PinnedEndpointAddress,
};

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

function normalizeHostKey(rawUrl: string): string | null {
  const norm = normalizeLlmBaseUrl(rawUrl);
  if (!norm) return null;
  try {
    const u = new URL(norm);
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function sameLlmOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  const oa = normalizeHostKey(a ?? "");
  const ob = normalizeHostKey(b ?? "");
  return Boolean(oa && ob && oa === ob);
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 169.254.0.0/16 (AWS / GCP / Azure / ECS link-local metadata)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 (Alibaba Cloud metadata)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // 198.18.0.0/15 (RFC 2544 benchmarking / Fake-IP literals must never be probed directly)
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function parseDottedIpv4(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/**
 * Extract IPv4 octets from Node's normalized IPv4-mapped IPv6 forms:
 * - `::ffff:169.254.169.254`
 * - `::ffff:a9fe:a9fe`
 * - `::ffff:6464:64c8` (`100.100.100.200`)
 * - `::ffff:0:0` (`0.0.0.0`)
 * - `0:0:0:0:0:ffff:a9fe:a9fe`
 */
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

function isBlockedIpv6(ip6Raw: string): boolean {
  const ip6 = ip6Raw.toLowerCase();
  // Unspecified `::` / `0:0:0:0:0:0:0:0`
  if (/^[0:]+$/.test(ip6)) return true;
  // AWS IPv6 IMDS `fd00:ec2::254`
  if (ip6 === "fd00:ec2::254" || /^fd00:0*ec2:(?:0*:)+0*254$/.test(ip6)) return true;
  // Link-local `fe80::/10` (`fe80`..`febf`)
  if (/^fe[89ab][0-9a-f]:/.test(ip6)) return true;
  // IPv4-mapped IPv6 (`::ffff:100.100.100.200`, `::ffff:0.0.0.0`, `::ffff:169.254.x.x`)
  const mapped = extractMappedIpv4FromIpv6(ip6);
  if (mapped && isBlockedIpv4(mapped)) return true;
  return false;
}

/**
 * Validates user-supplied LLM endpoint URLs:
 * - Strictly requires `http:` or `https:` protocol.
 * - Normalizes FQDN trailing dots (blocking `metadata.google.internal.` & `100.100.100.200.`).
 * - Blocks cloud metadata & unspecified targets across IPv4, IPv6 (`fe80::/10`, `fd00:ec2::254`),
 *   and IPv4-mapped IPv6 (`[::ffff:100.100.100.200]`, `[::ffff:0.0.0.0]`, `[::ffff:169.254.169.254]`).
 * - Explicitly ALLOWS `127.0.0.1` / `::1` / `localhost` / LAN ranges for self-hosted Ollama / LM Studio.
 */
export function validateLlmEndpointUrl(
  rawUrl: string,
): { ok: true; url: string; parsed: URL } | { ok: false; error: string } {
  const norm = normalizeLlmBaseUrl(rawUrl);
  if (!norm) {
    return { ok: false, error: "请先填写有效的接口地址（Base URL）" };
  }
  let parsed: URL;
  try {
    parsed = new URL(norm);
  } catch {
    return { ok: false, error: "接口地址格式无效，请填写完整的 http(s):// 地址" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "接口地址仅支持 http:// 或 https:// 协议" };
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bareHost) {
    return { ok: false, error: "接口地址缺少有效主机名" };
  }
  if (
    BLOCKED_METADATA_HOSTS.has(bareHost) ||
    BLOCKED_DNS_REFLECTOR_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    return { ok: false, error: "出于安全保护，禁止探测云元数据或保留网段地址" };
  }
  const v4 = parseDottedIpv4(bareHost);
  if (v4 && isBlockedIpv4(v4)) {
    return { ok: false, error: "出于安全保护，禁止探测云元数据或保留网段地址" };
  }
  if (bareHost.includes(":") && isBlockedIpv6(bareHost)) {
    return { ok: false, error: "出于安全保护，禁止探测云元数据或保留网段地址" };
  }
  return { ok: true, url: norm, parsed };
}

let testLookupOverride: LlmDnsLookup | null = null;
let testFetchOverride: typeof fetch | null = null;

/** Test-only hooks so SSRF DNS-rebinding & cross-origin tests run deterministically offline. */
export function setLlmEndpointTestHooksForTests(hooks: {
  lookupImpl?: LlmDnsLookup | null;
  fetchImpl?: typeof fetch | null;
} | null): void {
  testLookupOverride = hooks?.lookupImpl ?? null;
  testFetchOverride = hooks?.fetchImpl ?? null;
}

export function getLlmPinnedFetchForTests(): typeof fetch | null {
  return testFetchOverride;
}

/**
 * Full async DNS-resolving SSRF guard: validates literal URL rules, resolves DNS, rejects any
 * cloud-metadata / link-local / unspecified IP (IPv4, IPv6, IPv4-mapped), and returns a pinned
 * IP address for connection-pinned fetching.
 */
export async function resolveAndValidateLlmEndpoint(
  rawUrl: string,
  options?: { requireHttps?: boolean; blockPrivateAndLoopback?: boolean; lookupImpl?: LlmDnsLookup },
) {
  const lookupImpl = options?.lookupImpl ?? testLookupOverride ?? undefined;
  return resolveAndValidateEndpointUrl(rawUrl, {
    ...(options?.requireHttps ? { requireHttps: true } : {}),
    ...(options?.blockPrivateAndLoopback ? { blockPrivateAndLoopback: true } : {}),
    ...(lookupImpl ? { lookupImpl } : {}),
  });
}

export function validModelEndpoint(raw: string) {
  const canonical = canonicalLlmEndpoint(raw);
  return canonical && validateEndpointUrlStatic(canonical).ok ? canonical : null;
}

/** DNS classification only, with no connection or credential. A public
 * hostname still needs a device-compatible HTTPS URL before publication. */
export async function cueEndpointScope(raw: string, validated?: Awaited<ReturnType<typeof resolveAndValidateLlmEndpoint>>) {
  const canonical = validModelEndpoint(raw);
  if (!canonical || (validated && !validated.ok && validated.reason === "invalid_url")) return "unsupported";
  const endpoint = normalizeMobileLlmBaseUrl(canonical);
  if (!endpoint) {
    const check = validateEndpointUrlStatic(canonical, { blockPrivateAndLoopback: true });
    if (!check.ok) return check.reason === "blocked_host" ? "private" : "unsupported";
  }
  // A slow resolver must not hold the previous credential on peers. Timeout
  // produces a keyless replacement. A late answer can never authorize a push.
  const checked = validated ?? await readModelStatus(resolveAndValidateLlmEndpoint(endpoint ?? canonical, { requireHttps: !!endpoint }));
  if (!endpoint) return checked?.ok && checked.scope === "private" ? "private" : "unsupported";
  if (!checked) return "unknown";
  if (!checked.ok) return checked.reason === "dns_failed" ? "unknown" : "unsupported";
  return checked.scope;
}

function limitResponseBody(res: Response, maxResponseBytes?: number, signal?: AbortSignal): Response {
  if (!maxResponseBytes || !res.body) return res;
  const source = res.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let totalBytes = 0;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    onAbort = undefined;
  };
  const bounded = new ReadableStream<Uint8Array>({
    start(controller) {
      reader = source.getReader();
      if (signal) {
        onAbort = () => {
          void reader?.cancel(abortReason(signal)).catch(() => undefined);
          try { controller.error(abortReason(signal)); } catch { /* already closed */ }
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    },
    async pull(controller) {
      if (!reader) return;
      try {
        const next = await reader.read();
        if (next.done) {
          cleanup();
          controller.close();
          return;
        }
        totalBytes += next.value.byteLength;
        if (totalBytes > maxResponseBytes) {
          cleanup();
          void reader.cancel().catch(() => undefined);
          controller.error(new Error("Response body exceeded size limit"));
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        cleanup();
        try { controller.error(error); } catch { /* already closed */ }
      }
    },
    async cancel(reason) {
      cleanup();
      await reader?.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(bounded, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

export async function fetchPinnedLlmEndpoint(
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
  if (testFetchOverride) {
    const testBody: BodyInit | undefined =
      init.body === undefined
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : Buffer.from(init.body);
    const res = await testFetchOverride(targetUrl, {
      method: init.method,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(testBody !== undefined ? { body: testBody } : {}),
      redirect: "error",
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new TypeError("Redirect disallowed (redirect: error)");
    }
    return res;
  }
  if (hasOutboundHttpProxyEnv()) {
    const proxyBody: BodyInit | undefined =
      init.body === undefined
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : Buffer.from(init.body);
    const res = await fetch(targetUrl, {
      method: init.method,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(proxyBody !== undefined ? { body: proxyBody } : {}),
      redirect: "error",
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new TypeError("Redirect disallowed (redirect: error)");
    }
    return limitResponseBody(res, init.maxResponseBytes, init.signal);
  }
  return fetchWithPinnedAddress(targetUrl, pinned, init);
}

/**
 * Validate push notification channel inputs (Bark key or URL, WeCom webhook, generic webhook)
 * with identical SSRF rules across Settings UI actions and Agent API config writes.
 */
export async function validatePushChannelInput(
  key: "bark" | "serverchan" | "wecom" | "webhook",
  rawValue: string,
  options: { isOwner: boolean; strictDns: boolean },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const value = rawValue.trim();
  if (!value) return { ok: true };

  if (key === "serverchan") {
    if (value !== rawValue || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      return { ok: false, message: "Server酱 SendKey 格式无效。" };
    }
    return { ok: true };
  }

  if (key === "bark") {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      const check = await resolveAndValidateLlmEndpoint(value, {
        requireHttps: !options.isOwner,
        blockPrivateAndLoopback: !options.isOwner,
      });
      if (!check.ok && (options.strictDns || check.reason !== "dns_failed")) {
        return { ok: false, message: `Bark 地址无效：${check.error}` };
      }
      return { ok: true };
    }
    if (/\s|\.\.|@|[?#\\]/.test(value)) {
      return { ok: false, message: "Bark Key 格式无效，请仅粘贴 Key 或完整的 https:// 地址。" };
    }
    return { ok: true };
  }

  if (key === "wecom" || key === "webhook") {
    const label = key === "wecom" ? "企业微信 Webhook" : "通用 Webhook";
    const check = await resolveAndValidateLlmEndpoint(value, {
      requireHttps: !options.isOwner,
      blockPrivateAndLoopback: !options.isOwner,
    });
    if (!check.ok && (options.strictDns || check.reason !== "dns_failed")) {
      return { ok: false, message: `${label} 地址无效：${check.error}` };
    }
  }
  return { ok: true };
}

function normalizeRequestHeaders(headers: HeadersInit | undefined): Record<string, string> {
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

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function readStreamBodyWithAbort(
  body: ReadableStream,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) {
      void reader.cancel(abortReason(signal)).catch(() => undefined);
      throw abortReason(signal);
    }
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            void reader.cancel(abortReason(signal)).catch(() => undefined);
            reject(abortReason(signal));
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

async function serializeFetchBodyAndHeaders(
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
    return { body: await readStreamBodyWithAbort(body, signal), headers };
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

/**
 * Build a `fetch`-compatible transport that re-validates DNS (blocking metadata/private/loopback
 * as requested), pins TCP/TLS directly to the validated IP (defeating DNS rebinding), and refuses
 * all 3xx redirects (`redirect: "error"`). When an outbound HTTP proxy is configured in the host
 * environment, routes through global `fetch` while still enforcing DNS validation + `redirect: "error"`.
 */
export function createPinnedEndpointFetch(options: {
  maxResponseBytes?: number;
  streamResponse?: boolean;
  allowedOriginUrl?: string;
  requireHttps?: boolean;
  blockPrivateAndLoopback?: boolean;
  lookupImpl?: LlmDnsLookup;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (options.allowedOriginUrl && !sameLlmOrigin(targetUrl, options.allowedOriginUrl)) {
      throw new TypeError("Target URL origin does not match allowed endpoint origin");
    }
    const check = await resolveAndValidateLlmEndpoint(targetUrl, {
      ...(options.requireHttps ? { requireHttps: true } : {}),
      ...(options.blockPrivateAndLoopback ? { blockPrivateAndLoopback: true } : {}),
      ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
    });
    if (!check.ok) {
      throw new TypeError(check.error);
    }

    if (hasOutboundHttpProxyEnv() && !getLlmPinnedFetchForTests()) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const res = await fetch(input, { ...(init ?? {}), redirect: "error" });
      if (res.status >= 300 && res.status < 400) {
        throw new TypeError("Redirect disallowed (redirect: error)");
      }
      return limitResponseBody(res, options.maxResponseBytes, signal);
    }

    const baseHeaders = normalizeRequestHeaders(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const { body, headers } = await serializeFetchBodyAndHeaders(
      init?.body ?? (input instanceof Request ? input.body : undefined),
      baseHeaders,
      signal,
    );
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const res = await fetchPinnedLlmEndpoint(targetUrl, check.pinned, {
      ...(options.streamResponse ? { stream: true } : {}),
      ...(options.maxResponseBytes ? { maxResponseBytes: options.maxResponseBytes } : {}),
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new TypeError("Redirect disallowed (redirect: error)");
    }
    return res;
  }) as typeof fetch;
}

/**
 * Validate a Telegram custom `apiRoot` with strict HTTPS + DNS resolution blocking
 * loopback/private/metadata/link-local IPs, and return a DNS-pinned, redirect-free `fetchImpl`.
 */
export async function resolveSafeTelegramApiRoot(rawRoot: string | null | undefined): Promise<
  | { ok: true; apiRoot: string | undefined; fetchImpl: typeof fetch | undefined }
  | { ok: false; error: string }
> {
  const trimmed = (rawRoot ?? "").trim();
  if (!trimmed) {
    return { ok: true, apiRoot: undefined, fetchImpl: undefined };
  }
  const checked = await resolveAndValidateLlmEndpoint(trimmed, {
    requireHttps: true,
    blockPrivateAndLoopback: true,
  });
  if (!checked.ok) {
    return { ok: false, error: `反代地址无效：${checked.error}` };
  }
  const normalizedApiRoot = normalizeTelegramApiRoot(checked.url);
  if (!normalizedApiRoot) {
    return { ok: false, error: "反代地址格式无效，请填写完整的 https:// 地址" };
  }
  const fetchImpl = createPinnedEndpointFetch({
    allowedOriginUrl: normalizedApiRoot,
    requireHttps: true,
    blockPrivateAndLoopback: true,
  });
  return { ok: true, apiRoot: normalizedApiRoot, fetchImpl };
}

const FREE_PRESET_ORIGIN = normalizeHostKey(FREE_LLM_PRESET.baseURL);

/**
 * Prevents cross-origin API Key leakage when probing/discovering a different provider URL:
 * ONLY falls back to the saved DB key when the requested URL shares the EXACT same origin
 * (`protocol + host + port`) as the saved `baseURL`. Never reuse a saved key on the
 * shared Kilo origin, even without a model ID (discovery): a legacy row may still
 * contain another provider's key. Explicit request keys take precedence.
 */
export function resolveSafeProbeApiKey(input: {
  requestedBaseURL: string;
  requestedModelId?: string | undefined;
  submittedApiKey?: string | undefined;
  savedBaseURL?: string | undefined;
  savedApiKey?: string | undefined;
}): string {
  const submitted = sanitizeLlmApiKey(input.submittedApiKey ?? "");
  if (submitted) return submitted;

  const reqOrigin = normalizeHostKey(input.requestedBaseURL);
  if (
    (FREE_PRESET_ORIGIN && reqOrigin === FREE_PRESET_ORIGIN) ||
    isFreeLlmPreset({
      baseURL: input.requestedBaseURL,
      ...(input.requestedModelId ? { modelId: input.requestedModelId } : {}),
    })
  ) {
    return "";
  }

  const savedKey = sanitizeLlmApiKey(input.savedApiKey ?? "");
  if (!savedKey) return "";

  const savedOrigin = normalizeHostKey(input.savedBaseURL ?? "");
  if (!reqOrigin || !savedOrigin || reqOrigin !== savedOrigin) {
    return "";
  }
  return savedKey;
}

/**
 * Non-sensitive display fingerprint for Settings UI (e.g. `sk-••••8a2f`). Never returns plaintext!
 */
export function maskLlmApiKey(rawKey: string | null | undefined): string | null {
  const clean = sanitizeLlmApiKey(rawKey ?? "");
  if (!clean) return null;
  if (clean.length <= 8) return "••••";
  const prefix = clean.slice(0, 3);
  const suffix = clean.slice(-4);
  return `${prefix}••••${suffix}`;
}
