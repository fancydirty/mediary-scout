import type { ConnectorChannel, ConnectorFaultCode, ConnectorQuery, ConnectorQueryField } from "./connector-protocol.js";
import { DiscoveryEndpointError } from "./discovery-endpoint.js";
import type { ResourceSearchInput } from "./ports.js";
import type { MergedSourceHealth } from "./resource-source-health.js";

/** The local installation, not a name or an ID supplied by the remote party, owns the credit. */
export interface DiscoveryOrigin {
  sourceId: string;
  revision?: number;
  upstream?: string;
}

export interface DiscoveryObservation extends DiscoveryOrigin {
  status: "skipped" | "failed" | "partial" | "empty" | "found";
  count: number;
  received?: number;
  channels?: readonly ConnectorChannel[];
  matched?: ConnectorChannel[];
  reason?: string;
  missing?: ConnectorQueryField[];
}

export function discoveryStatus(health: MergedSourceHealth | undefined, count: number): DiscoveryObservation["status"] {
  switch (health?.status) {
    case undefined: case "healthy": return count ? "found" : "empty";
    case "unhealthy": case "skipped": return "skipped";
    case "degraded": return "partial";
    default: return "failed";
  }
}

export function discoveryObservation(
  origin: DiscoveryOrigin, health: MergedSourceHealth | undefined, count: number,
  details: Pick<DiscoveryObservation, "received" | "channels" | "matched" | "missing"> = {},
): DiscoveryObservation {
  const reason = health?.reason ?? health?.errorCode;
  return { ...origin, ...details, status: discoveryStatus(health, count), count, ...(reason ? { reason } : {}) };
}

export function queryExclusion(query: ConnectorQuery | undefined, input: ResourceSearchInput) {
  const context = input.mediaContext;
  if (context && query?.types && !query.types.includes(context.mediaType)) {
    return { reason: "unsupported_type" } as const;
  }
  const required = new Set(query?.requires);
  if (query?.types && !context) required.add("tmdbId");
  const missing = [...required].filter(field => field === "episode" ? input.episode === undefined : context?.[field] === undefined);
  return missing.length ? { reason: "unsupported_context", missing } as const : null;
}

export function skippedDiscovery(source: string, reason: string): MergedSourceHealth {
  return { status: "skipped", unhealthySources: [source], reason, errorCode: "CONNECTOR_" + reason.toUpperCase() };
}

export function connectorFault(source: string, reason: ConnectorFaultCode): MergedSourceHealth {
  if (reason === "unsupported_context" || reason === "no_source") return skippedDiscovery(source, reason);
  return {
    status: reason === "protocol" ? "protocol_error" : "unreachable",
    unhealthySources: [source], errorCode: "CONNECTOR_" + reason.toUpperCase(), reason,
    message: "Connector reported a fault (" + reason + ")",
  };
}

export function connectorFailure(source: string, error: unknown): MergedSourceHealth {
  const reason = error instanceof DiscoveryEndpointError ? error.reason : "unreachable";
  return {
    status: reason === "unreachable" || reason === "http_error" || reason === "auth_failed" ? "unreachable" : "protocol_error",
    unhealthySources: [source], errorCode: reason === "auth_failed" ? "CONNECTOR_AUTH" : "CONNECTOR_" + reason.toUpperCase(),
    message: error instanceof DiscoveryEndpointError ? error.message : "Connector request failed",
  };
}

/** Invalid rows and bounded results can yield usable candidates, never an exhaustive negative. */
export function replyHealth(source: string, reply: { status: "ok" | "degraded" | "fault"; reason?: ConnectorFaultCode },
  received: number, accepted: number, limit: number, tainted = false): MergedSourceHealth {
  if (reply.status === "fault") return connectorFault(source, reply.reason ?? "protocol");
  if ((received > 0 || tainted) && !accepted) return {
    status: "protocol_error", unhealthySources: [source], errorCode: tainted ? "CONNECTOR_PROTOCOL" : "CONNECTOR_BAD_HITS",
    ...(tainted ? { reason: "protocol" } : {}),
    message: tainted ? "Connector response reflected configured credentials" : "Connector returned no valid hits for the requested channels",
  };
  if (reply.status === "degraded" && !accepted && (reply.reason === "unsupported_context" || reply.reason === "no_source")) {
    return skippedDiscovery(source, reply.reason);
  }
  if (reply.status === "degraded" || accepted < received || tainted) {
    const reason = tainted
      ? "protocol"
      : accepted < Math.min(received, limit)
        ? "invalid_hits"
        : (reply.reason ?? (received > limit ? "truncated" : "invalid_hits"));
    return { status: "degraded", unhealthySources: [source], reason };
  }
  return { status: "healthy", unhealthySources: [] };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function mergeOrigins(...lists: ReadonlyArray<readonly DiscoveryOrigin[]>): DiscoveryOrigin[] {
  const unique = new Map<string, DiscoveryOrigin>();
  for (const origins of lists) for (const origin of origins) {
    unique.set(JSON.stringify([origin.sourceId, origin.revision, origin.upstream]), origin);
  }
  return [...unique.values()];
}

export function sortOrigins(origins: readonly DiscoveryOrigin[]): DiscoveryOrigin[] {
  return [...origins].sort((a, b) =>
    cmpStr(a.sourceId, b.sourceId) ||
    ((a.revision ?? -1) - (b.revision ?? -1)) ||
    cmpStr(a.upstream ?? "", b.upstream ?? ""),
  );
}

export function validPostedAtMs(value: string | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed) || trimmed.startsWith("0001-")) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function mergePostedAt(a: string | undefined, b: string | undefined): string | undefined {
  const left = a?.trim() || undefined;
  const right = b?.trim() || undefined;
  if (!left) return right;
  if (!right) return left;
  const leftMs = validPostedAtMs(left);
  const rightMs = validPostedAtMs(right);
  if (leftMs !== null && rightMs === null) return left;
  if (leftMs === null && rightMs !== null) return right;
  if (leftMs !== null && rightMs !== null) {
    if (leftMs !== rightMs) return leftMs > rightMs ? left : right;
    if (left.length !== right.length) return left.length > right.length ? left : right;
  }
  return cmpStr(left, right) <= 0 ? left : right;
}

export function mergeSizeBytes(a: number | undefined, b: number | undefined): number | undefined {
  const left = typeof a === "number" && Number.isFinite(a) ? a : undefined;
  const right = typeof b === "number" && Number.isFinite(b) ? b : undefined;
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

export function mergeSeeders(a: number | undefined, b: number | undefined): number | undefined {
  const left = typeof a === "number" && Number.isFinite(a) ? a : undefined;
  const right = typeof b === "number" && Number.isFinite(b) ? b : undefined;
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

export interface TitleRank {
  ownTitle: number;
  hasPassword: number;
  postedAtMs: number;
  extraCount: number;
  title: string;
}

export function makeTitleRank(input: {
  title: string;
  hasOwnTitle?: boolean;
  password?: string | undefined;
  postedAt?: string | undefined;
  sizeBytes?: number | null | undefined;
  seeders?: number | null | undefined;
}): TitleRank {
  const sizeOk = typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes) && input.sizeBytes > 0;
  const seedersOk = typeof input.seeders === "number" && Number.isFinite(input.seeders);
  return {
    ownTitle: input.hasOwnTitle === false ? 0 : 1,
    hasPassword: input.password?.trim() ? 1 : 0,
    postedAtMs: validPostedAtMs(input.postedAt) ?? Number.NEGATIVE_INFINITY,
    extraCount: (sizeOk ? 1 : 0) + (seedersOk ? 1 : 0),
    title: input.title,
  };
}

export function compareTitleRank(a: TitleRank, b: TitleRank): number {
  if (a.ownTitle !== b.ownTitle) return a.ownTitle - b.ownTitle;
  if (a.hasPassword !== b.hasPassword) return a.hasPassword - b.hasPassword;
  if (a.postedAtMs !== b.postedAtMs) return a.postedAtMs > b.postedAtMs ? 1 : -1;
  if (a.extraCount !== b.extraCount) return a.extraCount - b.extraCount;
  if (a.title.length !== b.title.length) return a.title.length - b.title.length;
  return cmpStr(b.title, a.title);
}

export interface ShareRank {
  hasPassword: number;
  postedAtMs: number;
  sizeScore: number;
  password: string;
  url: string;
}

export function makeShareRank(input: {
  url: string;
  password?: string | undefined;
  postedAt?: string | undefined;
  sizeBytes?: number | null | undefined;
}): ShareRank {
  const password = input.password?.trim() ?? "";
  return {
    hasPassword: password ? 1 : 0,
    postedAtMs: validPostedAtMs(input.postedAt) ?? Number.NEGATIVE_INFINITY,
    sizeScore: typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes) ? input.sizeBytes : -1,
    password,
    url: input.url,
  };
}

export function compareShareRank(a: ShareRank, b: ShareRank): number {
  if (a.hasPassword !== b.hasPassword) return a.hasPassword - b.hasPassword;
  if (a.postedAtMs !== b.postedAtMs) return a.postedAtMs > b.postedAtMs ? 1 : -1;
  if (a.sizeScore !== b.sizeScore) return a.sizeScore > b.sizeScore ? 1 : -1;
  const pwdCmp = cmpStr(b.password, a.password);
  if (pwdCmp !== 0) return pwdCmp;
  return cmpStr(b.url, a.url);
}
