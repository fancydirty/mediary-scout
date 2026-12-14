import type { NextRequest } from "next/server";
import { resolveInstanceConnectHostname } from "../remote-access";

const DEFAULT_FALLBACK_ORIGIN = "http://127.0.0.1:3000";

/** Parse an arbitrary URL string into a clean `http(s)://host[:port]` origin, or null if invalid. */
function parseHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    if (parsed.port === "0") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Validate a bare `host[:port]` header value and combine with protocol into a canonical origin. */
function originFromHostHeader(proto: "http" | "https", rawHost: string | null | undefined): string | null {
  const host = rawHost?.split(",")[0]?.trim();
  if (!host) return null;
  if (/[\s/?#@\\]/.test(host)) return null;
  try {
    const parsed = new URL(`${proto}://${host}`);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    if (parsed.port === "0") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeHostName(rawHost: string | null | undefined): string | null {
  const host = rawHost?.split(",")[0]?.trim().toLowerCase();
  if (!host || /[\s/?#@\\]/.test(host)) return null;
  try {
    const parsed = new URL(`https://${host}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function extractRequestProtocol(request: NextRequest | Request): "http" | "https" {
  const nextProto = (request as { nextUrl?: { protocol?: string } }).nextUrl?.protocol;
  if (nextProto) {
    return nextProto.toLowerCase().startsWith("https") ? "https" : "http";
  }
  try {
    return new URL(request.url).protocol === "https:" ? "https" : "http";
  } catch {
    return "http";
  }
}

/**
 * Resolve the canonical external origin for MCP OAuth issuer/audience/metadata URLs:
 * 1) `MEDIA_TRACK_PUBLIC_BASE_URL` if configured as a valid http(s) origin;
 * 2) `https://${connectHostname}` when Cloudflare (`cf-ray` / `cdn-loop`) is present
 *    and `Host` matches `resolveInstanceConnectHostname()`;
 * 3) `x-forwarded-proto` / `x-forwarded-host` ONLY when `cf-ray`, `cdn-loop`, or
 *    `MEDIA_TRACK_TRUST_PROXY=1`; otherwise `Host` + request protocol (fallback `http://127.0.0.1:3000`).
 */
export async function resolveCanonicalMcpOrigin(request: NextRequest | Request): Promise<string> {
  const configuredPublic = parseHttpOrigin(process.env.MEDIA_TRACK_PUBLIC_BASE_URL);
  if (configuredPublic) {
    return configuredPublic;
  }

  const hasCloudflare = request.headers.has("cf-ray") || request.headers.has("cdn-loop");
  const hostHeader = request.headers.get("host");

  if (hasCloudflare) {
    const connectHostname = await resolveInstanceConnectHostname();
    if (connectHostname) {
      const requestHostname = normalizeHostName(hostHeader);
      if (requestHostname && requestHostname === connectHostname.toLowerCase()) {
        return `https://${connectHostname.toLowerCase()}`;
      }
    }
  }

  const reqProto = extractRequestProtocol(request);
  const trustProxy = hasCloudflare || process.env.MEDIA_TRACK_TRUST_PROXY === "1";

  if (trustProxy) {
    const xfpRaw = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase()
      .replace(/:$/, "");
    const proto: "http" | "https" =
      xfpRaw === "https" ? "https" : xfpRaw === "http" ? "http" : reqProto;
    const xfhOrigin = originFromHostHeader(proto, request.headers.get("x-forwarded-host"));
    if (xfhOrigin) {
      return xfhOrigin;
    }
    const hostOrigin = originFromHostHeader(proto, hostHeader);
    if (hostOrigin) {
      return hostOrigin;
    }
  } else {
    const hostOrigin = originFromHostHeader(reqProto, hostHeader);
    if (hostOrigin) {
      return hostOrigin;
    }
  }

  return DEFAULT_FALLBACK_ORIGIN;
}

export function canonicalMcpResourceUri(canonicalOrigin: string): string {
  return `${canonicalOrigin}/api/mcp`;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Validate the `Origin` header for `/api/mcp` requests:
 * - Absent `Origin` -> `true` (non-browser cloud agents / CLIs)
 * - `"null"` -> `false`
 * - Exact match with `canonicalOrigin`, loopback-to-loopback, or explicit allowlist
 *   in `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` -> `true`; otherwise `false`.
 */
export function validateMcpOriginHeader(
  request: NextRequest | Request,
  canonicalOrigin: string,
): boolean {
  const rawOrigin = request.headers.get("origin");
  if (rawOrigin === null) {
    return true;
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return false;
  }
  const normalized = parseHttpOrigin(trimmed);
  if (!normalized || normalized.toLowerCase() !== trimmed.toLowerCase()) {
    return false;
  }
  if (normalized === canonicalOrigin) {
    return true;
  }
  if (isLoopbackOrigin(canonicalOrigin) && isLoopbackOrigin(normalized)) {
    return true;
  }
  const allowedRaw = process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS;
  if (allowedRaw) {
    const allowedSet = new Set(
      allowedRaw
        .split(",")
        .map((entry) => parseHttpOrigin(entry))
        .filter((entry): entry is string => entry !== null),
    );
    if (allowedSet.has(normalized)) {
      return true;
    }
  }
  return false;
}
