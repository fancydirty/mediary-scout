import {
  FREE_LLM_PRESET,
  fetchWithPinnedAddress,
  isFreeLlmPreset,
  normalizeLlmBaseUrl,
  resolveAndValidateEndpointUrl,
  sanitizeLlmApiKey,
  type LlmDnsLookup,
  type PinnedEndpointAddress,
} from "@media-track/workflow";

export {
  fetchWithPinnedAddress,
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
  options?: { requireHttps?: boolean; lookupImpl?: LlmDnsLookup },
) {
  const lookupImpl = options?.lookupImpl ?? testLookupOverride ?? undefined;
  return resolveAndValidateEndpointUrl(rawUrl, {
    ...(options?.requireHttps ? { requireHttps: true } : {}),
    ...(lookupImpl ? { lookupImpl } : {}),
  });
}

export async function fetchPinnedLlmEndpoint(
  targetUrl: string,
  pinned: PinnedEndpointAddress,
  init: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
): Promise<Response> {
  if (testFetchOverride) {
    return testFetchOverride(targetUrl, {
      method: init.method,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "error",
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }
  return fetchWithPinnedAddress(targetUrl, pinned, init);
}

const FREE_PRESET_ORIGIN = normalizeHostKey(FREE_LLM_PRESET.baseURL);

/**
 * Prevents cross-origin API Key leakage when probing/discovering a different provider URL:
 * ONLY falls back to the saved DB key when the requested URL shares the EXACT same origin
 * (`protocol + host + port`) as the saved `baseURL` AND is NOT the free Kilo preset host.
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
