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
  details: Pick<DiscoveryObservation, "received" | "channels" | "missing"> = {},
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
  received: number, accepted: number, limit: number): MergedSourceHealth {
  if (reply.status === "fault") return connectorFault(source, reply.reason ?? "protocol");
  if (received > 0 && !accepted) return {
    status: "protocol_error", unhealthySources: [source], errorCode: "CONNECTOR_BAD_HITS",
    message: "Connector returned no valid hits for the requested channels",
  };
  if (reply.status === "degraded" && !accepted && (reply.reason === "unsupported_context" || reply.reason === "no_source")) {
    return skippedDiscovery(source, reply.reason);
  }
  if (reply.status === "degraded" || accepted < received) {
    return { status: "degraded", unhealthySources: [source], reason: reply.reason ?? (received > limit ? "truncated" : "invalid_hits") };
  }
  return { status: "healthy", unhealthySources: [] };
}

export function mergeOrigins(...lists: ReadonlyArray<readonly DiscoveryOrigin[]>): DiscoveryOrigin[] {
  const unique = new Map<string, DiscoveryOrigin>();
  for (const origins of lists) for (const origin of origins) {
    unique.set(JSON.stringify([origin.sourceId, origin.revision, origin.upstream]), origin);
  }
  return [...unique.values()];
}
