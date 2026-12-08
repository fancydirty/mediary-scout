// Syntactic URL/address checks usable without access to the DNS resolver.
// Node server callers must *also* pin and validate the address at connect time.
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(ip);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return nums as [number, number, number, number];
}

function isPrivateIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1 documentation)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/** Strict IPv6 literal parser returning all 8 16-bit hextets, or null for non-IPv6 strings. */
function parseIpv6Hextets(raw: string): number[] | null {
  if (!raw.includes(":")) return null;
  let ip = raw;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleSplit = ip.split("::");
  if (doubleSplit.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
    return out;
  };
  if (doubleSplit.length === 1) {
    const groups = parseGroup(doubleSplit[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseGroup(doubleSplit[0]!);
  const right = parseGroup(doubleSplit[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function detectIpVersion(rawIp: string): 0 | 4 | 6 {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (parseIpv4Octets(ip)) return 4;
  if (parseIpv6Hextets(ip)) return 6;
  return 0;
}

/** True when `rawIp` is a loopback, link-local, RFC1918, ULA, CGNAT, documentation, or reserved IP literal. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return isPrivateIpv4Octets(v4);
  }
  const v6 = parseIpv6Hextets(ip);
  if (v6) {
    const isAllZero = v6.every((h) => h === 0);
    const isLoopback = v6.slice(0, 7).every((h) => h === 0) && v6[7] === 1;
    if (isAllZero || isLoopback) return true;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    const isV4Mapped =
      v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff;
    if (isV4Mapped) {
      return isPrivateIpv4Octets([
        (v6[6]! >> 8) & 0xff,
        v6[6]! & 0xff,
        (v6[7]! >> 8) & 0xff,
        v6[7]! & 0xff,
      ]);
    }
    const first = v6[0]!;
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xff00) === 0xff00) return true;
    // NAT64 well-known 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215),
    // discard-only 100::/64, benchmarking/IETF special 2001::/23 (includes 2001:2::/48),
    // and documentation 2001:db8::/32.
    if (
      first === 0x0064 &&
      v6[1] === 0xff9b &&
      (v6[2] === 1 || (v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0))
    ) {
      return true;
    }
    if (first === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) return true;
    if (first === 0x2001 && v6[1]! <= 0x01ff) return true;
    if (first === 0x2001 && v6[1] === 0x0db8) return true;
    return false;
  }
  return false;
}

const BLOCKED_INTERNAL_SUFFIXES = [
  ".localhost", ".local", ".localdomain", ".internal", ".lan", ".home.arpa", ".arpa",
  ".nip.io", ".sslip.io", ".xip.io", ".localtest.me",
] as const;

const BLOCKED_INTERNAL_EXACT_HOSTS = new Set([
  "localhost", "metadata.google.internal", "metadata.goog", "host.docker.internal", "gateway.docker.internal", "localtest.me",
]);

function normalizeHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isBlockedInternalHostname(host: string): boolean {
  if (!host) return true;
  if (BLOCKED_INTERNAL_EXACT_HOSTS.has(host)) return true;
  return BLOCKED_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Validate an external download/redirect URL syntactically (scheme, credentials, literal IPs, local names). */
export function assertSafeExternalHttpUrl(rawUrl: string, errorPrefix: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${errorPrefix}: invalid download URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${errorPrefix}: disallowed download URL scheme ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${errorPrefix}: download URL must not contain embedded credentials`);
  }
  const host = normalizeHostname(parsed.hostname);
  if (isBlockedInternalHostname(host) || (detectIpVersion(host) !== 0 && isPrivateOrReservedIp(host))) {
    throw new Error(`${errorPrefix}: disallowed private/internal download host ${host}`);
  }
  return parsed.toString();
}

/** Candidate DNS hostname for an explicit server-side proxy Fake-IP exception. */
export function isPublicFqdnHostname(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  return host.length <= 253 && host.includes(".") && detectIpVersion(host) === 0 && !isBlockedInternalHostname(host) &&
    host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** RFC 2544 198.18.0.0/15, also used by transparent proxy Fake-IP pools. */
export function isTransparentProxyFakeIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const v4 = parseIpv4Octets(ip);
  return Boolean(v4 && v4[0] === 198 && (v4[1] === 18 || v4[1] === 19));
}
