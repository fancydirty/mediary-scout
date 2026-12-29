/** The value is inside the host-only, authenticated setting envelope. */
export const HOST_REMOTE_ENDPOINTS_SETTING_KEY = "host:remote:endpoints_v1";

export type HostEndpointKind = "opentunnel" | "proxy" | "tailscale" | "lan";
export type HostEndpoint = { kind: HostEndpointKind; origin: string; reconnecting?: true };
export type HostEndpointSnapshot = { v: 1; hostSlot: string; hostEpoch: number; endpoints: HostEndpoint[] };
export type EndpointHost = { ownerSlot: string | null; hostEpoch: number };

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const nonPublic = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|arpa|corp|intranet|private|test|invalid|example|onion|metadata\.goog|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|localhost\.direct|ts\.net|opentunnel\.xyz)$/;
const tunnel = /^[0-9a-f]{32}\.[a-z0-9]{12}\.opentunnel\.xyz$/;

export function isHostEndpointKind(value: unknown): value is HostEndpointKind {
  return value === "opentunnel" || value === "proxy" || value === "tailscale" || value === "lan";
}

/** Check the literal spelling before URL normalization. A URL parser alone can
 * silently discard a traversal, credentials, a default port or whitespace. */
export function hostEndpointOrigin(kind: unknown, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 280 ||
      !/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[1-9]\d{0,4})?$/.test(raw)) return null;
  try {
    const { origin, protocol, hostname: host, port } = new URL(raw);
    if (raw !== origin || host.length > 253) return null;
    const https = protocol === "https:";
    if (kind === "opentunnel") return https && !port && tunnel.test(host) ? origin : null;
    if (kind === "lan") {
      // Do not turn a container name, a mapped address or a tailnet into a LAN shortcut.
      const v4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) && /^[\d.]+$/.test(host);
      const ula = /^\[f[cd][0-9a-f]{2}:/.test(host) && !host.startsWith("[fd7a:115c:a1e0:") &&
        host !== "[fd00:ec2::254]" && host !== "[fd00:ec2::23]";
      return v4 || ula ? origin : null;
    }
    if (kind === "tailscale" && !port && !https) {
      return /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host) &&
        !["100.64.0.0", "100.127.255.255", "100.100.100.100", "100.100.100.200"].includes(host) ? origin : null;
    }
    const labels = host.split(".");
    if (!https || labels.length < 2 || !labels.every(part => label.test(part))) return null;
    if (kind === "tailscale") return !port && labels.length === 4 && host.endsWith(".ts.net") ? origin : null;
    // The dedicated reverse proxy accepts a DNS hostname, never an IP literal.
    return kind === "proxy" && !nonPublic.test(host) && /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(labels[labels.length - 1]!)
      ? origin : null;
  } catch { return null; }
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function rank(endpoint: HostEndpoint) {
  if (endpoint.reconnecting) return 5;
  if (endpoint.kind === "opentunnel") return 0;
  if (endpoint.kind === "proxy") return 1;
  if (endpoint.kind === "tailscale") return endpoint.origin.startsWith("https:") ? 2 : 3;
  return 4;
}

/** No arbitrary labels, extra fields, duplicate entrance or partial snapshots. */
export function parseHostEndpoints(input: unknown): HostEndpoint[] {
  if (!Array.isArray(input) || input.length > 5) return [];
  const list: HostEndpoint[] = [];
  for (const item of input) {
    if (!object(item) || !isHostEndpointKind(item.kind)) return [];
    const { kind, reconnecting } = item;
    const origin = hostEndpointOrigin(kind, item.origin);
    if (!origin || (reconnecting !== undefined && (reconnecting !== true || kind !== "opentunnel")) ||
        Object.keys(item).length !== (reconnecting ? 3 : 2) ||
        list.some(e => e.kind === kind && (kind !== "tailscale" || e.origin.split(":")[0] === origin.split(":")[0]))) return [];
    list.push({ kind, origin, ...(reconnecting && { reconnecting }) });
  }
  return list.sort((a, b) => rank(a) - rank(b));
}

export function readHostEndpoints(row: unknown, host: EndpointHost | null): HostEndpoint[] {
  if (!host?.ownerSlot || !/^[\w-]{43}$/.test(host.ownerSlot) || !Number.isSafeInteger(host.hostEpoch) || host.hostEpoch < 1 ||
      !object(row) || row.coll !== "setting" || typeof row.remoteRev !== "number" || !Number.isSafeInteger(row.remoteRev) ||
      row.remoteRev < 1 || !row.localHash || row.pushedHash !== row.localHash) return [];
  const e = row.envelope;
  if (!object(e) || e.logicalKey !== HOST_REMOTE_ENDPOINTS_SETTING_KEY || e.deviceId !== host.ownerSlot ||
      e.deleted !== false || e.mergeState !== undefined || !object(e.payload) || Object.keys(e.payload).length !== 1 ||
      typeof e.payload.value !== "string" || e.payload.value.length > 4096) return [];
  try {
    const snapshot: unknown = JSON.parse(e.payload.value);
    if (object(snapshot) && Object.keys(snapshot).length === 4 && snapshot.v === 1 &&
        snapshot.hostSlot === host.ownerSlot && snapshot.hostEpoch === host.hostEpoch) return parseHostEndpoints(snapshot.endpoints);
  } catch { /* A malformed replacement withdraws the previous list. */ }
  return [];
}

/** Only the type is remembered. Pick the current address, preferring live routes. */
export function preferHostEndpoint(endpoints: readonly HostEndpoint[], preferred?: string | null) {
  const sorted = [...endpoints].sort((a, b) => rank(a) - rank(b));
  return sorted.find(e => e.kind === preferred && !e.reconnecting) ?? sorted[0];
}

export const hostEndpointNames = {
  opentunnel: "OpenTunnel", proxy: "自建反代", tailscale: "Tailscale", lan: "家庭局域网",
} as const;

export function hostEndpointStatus(e: HostEndpoint) {
  switch (e.kind) {
    case "opentunnel": return e.reconnecting ? "公网重连中" : "公网已连接";
    case "proxy": return "公网已配置";
    case "tailscale": return e.origin.startsWith("https:") ? "私网 HTTPS" : "私网 IP";
    case "lan": return "仅家中可用";
  }
}
