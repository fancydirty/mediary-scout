export type EmbyEndpointMode = "lan" | "public";

export interface VirtualEmbyEndpoints {
  lan: string | null;
  public: string | null;
}

export interface ParsedEmbyEndpoint {
  origin: string;
  protocol: "HTTP" | "HTTPS";
  host: string;
  port: string;
}

export interface EmbyDriveScopeCopy {
  mode: EmbyEndpointMode;
  driveCount: 4 | 6;
  addressHint: string;
}

export interface EmbyEndpointSelectionState {
  manualMode: EmbyEndpointMode | null;
  manualOriginAtSelect: string | null;
}

export const INITIAL_EMBY_SELECTION_STATE: EmbyEndpointSelectionState = {
  manualMode: null,
  manualOriginAtSelect: null,
};

function ipv4Scope(host: string): EmbyEndpointMode | null {
  // URL has already validated the four octets and normalized their spelling.
  const [a, b] = host.split(".").map(Number) as [number, number];
  if (!a || a >= 224 || (a === 198 && (b === 18 || b === 19)) ||
      ["169.254.169.254", "169.254.170.2", "100.100.100.200"].includes(host)) return null;
  const local = a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254);
  return local ? "lan" : "public";
}

function hostScope(host: string): EmbyEndpointMode | null {
  if (host.startsWith("[")) {
    // Work with WHATWG canonical IPv6, including compressed and mapped literals.
    if (host === "[::1]") return "lan";
    if (host === "[fd00:ec2::254]" || host.startsWith("[2001:2:0:") || host.startsWith("[2001:2::")) return null;
    const mapped = /^\[::ffff:([a-f0-9]+):([a-f0-9]+)\]$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1]!, 16);
      const low = parseInt(mapped[2]!, 16);
      return ipv4Scope([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    if (/^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) return "lan";
    return /^\[[23][0-9a-f]{3}:/.test(host) ? "public" : null;
  }
  if (/^[\d.]+$/.test(host)) return ipv4Scope(host);
  if (host.length > 253 || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  if (host === "metadata" || host === "instance-data" ||
      /(?:^|\.)(?:metadata\.google\.internal|metadata\.goog|docker\.internal|nip\.io|sslip\.io|xip\.io|localtest\.me)$/.test(host)) return null;
  if (!host.includes(".") || /\.(?:localhost|local|lan|home\.arpa|localdomain|internal|home)$/.test(host)) return "lan";
  return "public";
}

export function classifyEmbyHostScope(rawHost: string): EmbyEndpointMode | null {
  const raw = rawHost.trim().toLowerCase();
  if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/.test(raw)) return null;
  try {
    const host = new URL("http://" + raw).hostname;
    if (!host.startsWith("[") && host !== raw) return null;
    return hostScope(host);
  } catch { return null; }
}

/** Only advertise a server origin. A copied URL must never include a token,
 * credentials or a path. Do not let URL rewrite shorthand IPv4 into a LAN IP. */
export function normalizeEmbyOrigin(
  raw: string | null | undefined,
  expectedMode?: EmbyEndpointMode,
): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const base = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[1-9]\d{0,4})?\/?$/i.exec(text);
  if (!base) return null;
  try {
    const url = new URL(text);
    if (!url.hostname.startsWith("[") && base[1]!.toLowerCase() !== url.hostname) return null;
    const scope = hostScope(url.hostname);
    if (!scope || (expectedMode && scope !== expectedMode)) return null;
    if (scope === "public" && url.protocol !== "https:") return null;
    return url.origin;
  } catch { return null; }
}

export function parseEmbyEndpoint(
  raw: string | null | undefined,
  expectedMode?: EmbyEndpointMode,
): ParsedEmbyEndpoint | null {
  const origin = normalizeEmbyOrigin(raw, expectedMode);
  if (!origin) return null;
  const parsed = new URL(origin);
  const protocol = parsed.protocol === "https:" ? "HTTPS" : "HTTP";
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return {
    origin,
    protocol,
    host: parsed.hostname,
    port,
  };
}

/**
 * Composes `{ lan, public }` from known/configured origins and the current request origin
 * without inventing container-internal addresses or mislabeling public origins as LAN.
 */
export function composeEmbyEndpoints(input: {
  lan?: string | null | undefined;
  public?: string | null | undefined;
  requestOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
}): VirtualEmbyEndpoints {
  const lan =
    normalizeEmbyOrigin(input.lan, "lan") ??
    (!input.isRemote ? normalizeEmbyOrigin(input.requestOrigin, "lan") : null);
  const pub =
    normalizeEmbyOrigin(input.public, "public") ??
    (input.isRemote ? normalizeEmbyOrigin(input.requestOrigin, "public") : null);
  return { lan, public: pub };
}

/**
 * Resolves `{ lan, public }` for `VirtualEmbyPanel`.
 * When `endpoints` is provided by the parent, uses it authoritatively (so dynamic changes
 * and address removals via props take effect immediately). When `endpoints` is omitted,
 * preserves backward compatibility from the current access origin.
 */
export function resolveEmbyEndpoints(input: {
  endpoints?: VirtualEmbyEndpoints | undefined;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
}): VirtualEmbyEndpoints {
  if (input.endpoints !== undefined) {
    return {
      lan: normalizeEmbyOrigin(input.endpoints.lan, "lan"),
      public: normalizeEmbyOrigin(input.endpoints.public, "public"),
    };
  }
  const candidate =
    normalizeEmbyOrigin(input.currentOrigin) ?? normalizeEmbyOrigin(input.fallbackOrigin);
  if (!input.isRemote) {
    const lan = normalizeEmbyOrigin(candidate, "lan");
    if (lan) return { lan, public: null };
  }
  const pub = normalizeEmbyOrigin(candidate, "public");
  return { lan: null, public: pub };
}

export function detectCurrentAccessMode(input: {
  endpoints: VirtualEmbyEndpoints;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
}): EmbyEndpointMode {
  const accessOrigin =
    normalizeEmbyOrigin(input.currentOrigin) ?? normalizeEmbyOrigin(input.fallbackOrigin);
  if (accessOrigin && input.endpoints.public === accessOrigin) return "public";
  if (accessOrigin && input.endpoints.lan === accessOrigin) return "lan";
  if (input.isRemote) return "public";
  if (accessOrigin && normalizeEmbyOrigin(accessOrigin, "public") !== null) return "public";
  return "lan";
}

export function selectPreferredEmbyMode(input: {
  endpoints: VirtualEmbyEndpoints;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
}): EmbyEndpointMode {
  const preferred = detectCurrentAccessMode(input);
  const alternate: EmbyEndpointMode = preferred === "lan" ? "public" : "lan";
  if (input.endpoints[preferred] !== null) return preferred;
  if (input.endpoints[alternate] !== null) return alternate;
  return preferred;
}

export function chooseManualEmbyMode(
  mode: EmbyEndpointMode,
  endpoints: VirtualEmbyEndpoints,
): EmbyEndpointSelectionState {
  return {
    manualMode: mode,
    manualOriginAtSelect: endpoints[mode],
  };
}

export function reconcileEmbySelection(
  state: EmbyEndpointSelectionState,
  nextEndpoints: VirtualEmbyEndpoints,
): EmbyEndpointSelectionState {
  if (state.manualMode === null) return state;
  const currentOrigin = nextEndpoints[state.manualMode];
  if (state.manualOriginAtSelect !== null && currentOrigin === null) {
    return INITIAL_EMBY_SELECTION_STATE;
  }
  if (currentOrigin !== state.manualOriginAtSelect) {
    return {
      manualMode: state.manualMode,
      manualOriginAtSelect: currentOrigin,
    };
  }
  return state;
}

export function resolveActiveEmbyMode(
  state: EmbyEndpointSelectionState,
  context: {
    endpoints: VirtualEmbyEndpoints;
    currentOrigin?: string | null | undefined;
    fallbackOrigin?: string | null | undefined;
    isRemote?: boolean | undefined;
  },
): EmbyEndpointMode {
  const reconciled = reconcileEmbySelection(state, context.endpoints);
  return reconciled.manualMode ?? selectPreferredEmbyMode(context);
}

export function describeEmbyDriveScope(mode: EmbyEndpointMode): EmbyDriveScopeCopy {
  return mode === "lan"
    ? { mode, driveCount: 6, addressHint: "支持全部 6 类网盘。夸克和 UC 通过家里的主机串流，其余网盘直连。" }
    : { mode, driveCount: 4, addressHint: "支持 4 类直连网盘，包括 115、123、光鸭和天翼。夸克和 UC 仅限局域网。" };
}
