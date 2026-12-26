/**
 * Public origin of the current request, for server-side text that must reference
 * the instance from OUTSIDE (e.g. the cold-agent upgrade prompt's health re-check).
 *
 * Trusts the first `x-forwarded-proto` / `x-forwarded-host` hop (same rule as
 * `isCookieSecure`: Cloudflare Tunnel / reverse proxies terminate TLS and forward
 * the client-facing values; `request.nextUrl` would give the INTERNAL origin).
 * Anything unrecognized falls back to the plain-http Host header, then to the
 * compose default — a wrong origin in the prompt is annoying, an injected one
 * (`Host: http://evil.com`) is dangerous, so host values are validated.
 */
export const DEFAULT_LOCAL_ORIGIN = "http://localhost:3300";

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?|\[[a-f0-9:.]+\])(?::(\d{1,5}))?$/i;

export function resolveRequestOrigin(headers: {
  get(name: string): string | null;
}): string {
  return resolveRequestOriginOrNull(headers) ?? DEFAULT_LOCAL_ORIGIN;
}

/** Same rules, but null when the request carries no usable host — for links that would
 *  be worse than none (a checkout return address must never point at a made-up origin). */
export function resolveRequestOriginOrNull(headers: {
  get(name: string): string | null;
}): string | null {
  const protoRaw = headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase()
    .replace(/:$/, "");
  const proto = protoRaw === "https" ? "https" : "http";
  const hostRaw = (
    headers.get("x-forwarded-host")?.split(",")[0] ?? headers.get("host")
  )?.trim();
  const match = hostRaw ? HOST_RE.exec(hostRaw) : null;
  if (match) {
    // 端口还得落在合法区间：\d{1,5} 本身放行 :0 和 :99999，那种 origin 会被
    // 原样写进升级提示词，让冷启动的 agent 去连一个不存在的地址。
    const port = match[1];
    if (port !== undefined) {
      const n = Number(port);
      if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    }
    // Match serialized browser origins, including compressed IPv6 literals
    // and implicit default ports (HTTPS :443, HTTP :80).
    try {
      return new URL(`${proto}://${hostRaw}`).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function isSameOriginMutation(request: Pick<Request, "headers">): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const expected = resolveRequestOriginOrNull(request.headers)?.replace(/\/+$/, "").toLowerCase();
  const reqOrigin = request.headers.get("origin")?.trim();
  if (reqOrigin) {
    if (!expected) return false;
    return reqOrigin.replace(/\/+$/, "").toLowerCase() === expected;
  }
  const referer = request.headers.get("referer")?.trim();
  if (referer && expected) {
    try {
      return new URL(referer).origin.toLowerCase() === expected;
    } catch {
      return false;
    }
  }
  // Fail closed when neither Origin nor Referer proves same-origin (require explicit same-origin Fetch Metadata).
  return fetchSite === "same-origin";
}
