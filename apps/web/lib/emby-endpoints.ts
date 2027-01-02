import { DIRECT_REDIRECT_PROVIDERS, STORAGE_BRAND_LABELS, shortDriveLabel } from "@media-track/workflow/storage-brand-labels";

const directNames = DIRECT_REDIRECT_PROVIDERS.map(provider => shortDriveLabel(STORAGE_BRAND_LABELS[provider]));
export const DIRECT_DRIVE_NAMES = directNames.slice(0, -1).join("、") + "和 " + directNames.at(-1);
export const LAN_DRIVE_COUNT = Object.keys(STORAGE_BRAND_LABELS).length;

export type EmbyEndpointMode = "lan" | "tailscale" | "public";

export interface VirtualEmbyEndpoints {
  lan: string | null;
  public: string | null;
  tailscale?: string | null | undefined;
}

export interface ParsedEmbyEndpoint {
  origin: string;
  protocol: "HTTP" | "HTTPS";
  host: string;
  port: string;
}

export interface EmbyDriveScopeCopy {
  mode: EmbyEndpointMode;
  driveCount: number;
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

function isTailscaleIpv4(host: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  if (
    host === "100.64.0.0" ||
    host === "100.127.255.255" ||
    host === "100.100.100.200"
  ) {
    return false;
  }
  const [a, b, c, d] = host.split(".").map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return a === 100 && b >= 64 && b <= 127;
}

function isTailscaleMagicDnsHost(host: string): boolean {
  if (host.length > 253 || !host.endsWith(".ts.net")) return false;
  const labels = host.split(".");
  if (labels.length !== 4 || labels[2] !== "ts" || labels[3] !== "net") return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function ipv4Scope(host: string): EmbyEndpointMode | null {
  // URL has already validated the four octets and normalized their spelling.
  const [a, b] = host.split(".").map(Number) as [number, number];
  if (!a || a >= 224 || (a === 198 && (b === 18 || b === 19)) ||
      ["169.254.169.254", "169.254.170.2", "100.100.100.200", "100.64.0.0", "100.127.255.255"].includes(host)) return null;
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
  if (host === "ts.net" || host.endsWith(".ts.net")) {
    return isTailscaleMagicDnsHost(host) ? "tailscale" : null;
  }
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
  const base = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:[1-9]\d{0,4})?\/?$/i.exec(text);
  if (!base) return null;
  const explicitPort = base[2];
  try {
    const url = new URL(text);
    if (!url.hostname.startsWith("[") && base[1]!.toLowerCase() !== url.hostname) return null;
    if (expectedMode === "tailscale") {
      if (explicitPort !== undefined) return null;
      if (url.protocol === "http:" && isTailscaleIpv4(url.hostname)) return url.origin;
      if (url.protocol === "https:" && isTailscaleMagicDnsHost(url.hostname)) return url.origin;
      return null;
    }
    const scope = hostScope(url.hostname);
    if (!scope) return null;
    if (scope === "tailscale") {
      if (explicitPort !== undefined || url.protocol !== "https:" || expectedMode) return null;
      return url.origin;
    }
    if (expectedMode && scope !== expectedMode) return null;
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
 * Composes `{ lan, public }` (plus optional `tailscale`) from known/configured origins
 * and the current request origin without inventing container-internal or tailnet addresses,
 * or allowing confirmed tailnet requests to fall into LAN or public slots.
 */
export function composeEmbyEndpoints(input: {
  lan?: string | null | undefined;
  public?: string | null | undefined;
  tailscale?: string | null | undefined;
  requestOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
  isTailnet?: boolean | undefined;
}): VirtualEmbyEndpoints {
  const tailscale = normalizeEmbyOrigin(input.tailscale, "tailscale");
  const requestLan =
    !input.isRemote && !input.isTailnet
      ? normalizeEmbyOrigin(input.requestOrigin, "lan")
      : null;
  const lan =
    normalizeEmbyOrigin(input.lan, "lan") ??
    (requestLan && requestLan !== tailscale ? requestLan : null);
  const pub =
    normalizeEmbyOrigin(input.public, "public") ??
    (input.isRemote && !input.isTailnet
      ? normalizeEmbyOrigin(input.requestOrigin, "public")
      : null);
  if (input.tailscale === undefined && input.isTailnet === undefined) {
    return { lan, public: pub };
  }
  return { lan, tailscale, public: pub };
}

/**
 * Resolves `{ lan, public }` (plus optional `tailscale`) for `VirtualEmbyPanel`.
 * When `endpoints` is provided by the parent, uses it authoritatively (so dynamic changes
 * and address removals via props take effect immediately). When `endpoints` is omitted,
 * preserves backward compatibility from the current access origin without guessing Tailscale.
 */
export function resolveEmbyEndpoints(input: {
  endpoints?: VirtualEmbyEndpoints | undefined;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
  isTailnet?: boolean | undefined;
}): VirtualEmbyEndpoints {
  if (input.endpoints !== undefined) {
    const lan = normalizeEmbyOrigin(input.endpoints.lan, "lan");
    const pub = normalizeEmbyOrigin(input.endpoints.public, "public");
    if (input.endpoints.tailscale === undefined) {
      return { lan, public: pub };
    }
    return {
      lan,
      tailscale: normalizeEmbyOrigin(input.endpoints.tailscale, "tailscale"),
      public: pub,
    };
  }
  if (input.isTailnet) {
    return { lan: null, tailscale: null, public: null };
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

function endpointOriginForMode(
  endpoints: VirtualEmbyEndpoints,
  mode: EmbyEndpointMode,
): string | null {
  return normalizeEmbyOrigin(endpoints[mode], mode);
}

export function detectCurrentAccessMode(input: {
  endpoints: VirtualEmbyEndpoints;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
  isTailnet?: boolean | undefined;
}): EmbyEndpointMode {
  const lanOrigin = endpointOriginForMode(input.endpoints, "lan");
  const tailscaleOrigin = endpointOriginForMode(input.endpoints, "tailscale");
  const publicOrigin = endpointOriginForMode(input.endpoints, "public");
  const accessOrigin =
    normalizeEmbyOrigin(input.currentOrigin) ?? normalizeEmbyOrigin(input.fallbackOrigin);
  if (accessOrigin && tailscaleOrigin === accessOrigin) return "tailscale";
  if (accessOrigin && publicOrigin === accessOrigin) return "public";
  if (accessOrigin && lanOrigin === accessOrigin) return "lan";
  if (input.isTailnet) return "tailscale";
  if (accessOrigin && classifyEmbyHostScope(new URL(accessOrigin).hostname) === "tailscale") {
    return "tailscale";
  }
  if (input.isRemote) return "public";
  if (accessOrigin && normalizeEmbyOrigin(accessOrigin, "public") !== null) return "public";
  return "lan";
}

const FALLBACK_PRIORITY: Record<EmbyEndpointMode, readonly EmbyEndpointMode[]> = {
  lan: ["lan", "tailscale", "public"],
  tailscale: ["tailscale", "public", "lan"],
  public: ["public", "tailscale", "lan"],
};

export function selectPreferredEmbyMode(input: {
  endpoints: VirtualEmbyEndpoints;
  currentOrigin?: string | null | undefined;
  fallbackOrigin?: string | null | undefined;
  isRemote?: boolean | undefined;
  isTailnet?: boolean | undefined;
}): EmbyEndpointMode {
  const preferred = detectCurrentAccessMode(input);
  for (const candidate of FALLBACK_PRIORITY[preferred]) {
    if (endpointOriginForMode(input.endpoints, candidate) !== null) return candidate;
  }
  return preferred;
}

export function chooseManualEmbyMode(
  mode: EmbyEndpointMode,
  endpoints: VirtualEmbyEndpoints,
): EmbyEndpointSelectionState {
  return {
    manualMode: mode,
    manualOriginAtSelect: endpointOriginForMode(endpoints, mode),
  };
}

export function reconcileEmbySelection(
  state: EmbyEndpointSelectionState,
  nextEndpoints: VirtualEmbyEndpoints,
): EmbyEndpointSelectionState {
  if (state.manualMode === null) return state;
  const currentOrigin = endpointOriginForMode(nextEndpoints, state.manualMode);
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
    isTailnet?: boolean | undefined;
  },
): EmbyEndpointMode {
  const reconciled = reconcileEmbySelection(state, context.endpoints);
  return reconciled.manualMode ?? selectPreferredEmbyMode(context);
}

export const PRIVATE_PLAYBACK_HINT = "夸克和 UC 需要家庭局域网、Tailscale 设备直连或私人中继。";

export function describeEmbyDriveScope(
  mode: EmbyEndpointMode,
  tailnetMedia?: boolean,
): EmbyDriveScopeCopy {
  if (mode === "lan") {
    return {
      mode,
      driveCount: LAN_DRIVE_COUNT,
      addressHint: `支持全部 ${LAN_DRIVE_COUNT} 类网盘。夸克和 UC 通过家里的主机串流，其余网盘直连。`,
    };
  }
  if (mode === "tailscale") {
    if (tailnetMedia === true) {
      return {
        mode,
        driveCount: LAN_DRIVE_COUNT,
        addressHint: `当前支持 ${LAN_DRIVE_COUNT} 类网盘。夸克和 UC 通过家里的主机串流，其余网盘直连。`,
      };
    }
    if (tailnetMedia === false) {
      return {
        mode,
        driveCount: directNames.length,
        addressHint: `当前支持 ${directNames.length} 类直连网盘（${DIRECT_DRIVE_NAMES}）。${PRIVATE_PLAYBACK_HINT}`,
      };
    }
    return {
      mode,
      driveCount: directNames.length,
      addressHint: `${DIRECT_DRIVE_NAMES} 可直连。设备直连或使用私人中继时，也能播放夸克和 UC。`,
    };
  }
  return {
    mode,
    driveCount: directNames.length,
    addressHint: `公网支持 ${directNames.length} 类直连网盘（${DIRECT_DRIVE_NAMES}）。${PRIVATE_PLAYBACK_HINT}`,
  };
}
