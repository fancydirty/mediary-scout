import {
  CompositeResourceProvider, ExternalConnectorProvider, ProwlarrResourceProvider,
  type ConnectorChannel, type ConnectorSubtitleProviderOptions, type DiscoveryObservation,
  type ResourceProvider, type WorkflowRepository,
} from "@media-track/workflow";
import { connectorDisplayName, installedCapabilities, type readConnectorBindings, recordConnectorSearchHealth, type ConnectorCheck, type StoredConnectorItem } from "./connector-registry";

export type ConnectorBinding = Awaited<ReturnType<typeof readConnectorBindings>>[number];

export interface DiscoverySources {
  connectors: ConnectorBinding[];
  prowlarr?: { baseURL: string; apiKey: string };
}

export function discoverySources(connectors: ConnectorBinding[], prowlarr: {
  baseURL: string | undefined; apiKey: string | undefined;
}): DiscoverySources {
  const { baseURL, apiKey } = prowlarr;
  return { connectors, ...(baseURL && apiKey ? { prowlarr: { baseURL, apiKey } } : {}) };
}

interface HealthWriter { repo: WorkflowRepository; accountId: string }
export async function recordObservation(writer: HealthWriter | undefined, item: StoredConnectorItem, check: ConnectorCheck, result: DiscoveryObservation) {
  if (!writer || result.status === "skipped") return;
  const status = result.status === "failed" ? "fault" : result.status === "partial" ? "degraded" : "ok";
  await recordConnectorSearchHealth(writer.repo, writer.accountId, item.id, item.rev, status, result.reason, check, result.status, result.matched, result.channels);
}

export function connectorOptions({ item, bearerToken, panSouAccount }: ConnectorBinding, signal?: AbortSignal) {
  return {
    baseUrl: item.baseUrl, expectedOrigin: item.origin, connectorId: item.id,
    ...(item.networkClass ? { expectedNetworkClass: item.networkClass } : {}),
    ...(bearerToken ? { bearerToken } : {}),
    ...(item.driver ? { driver: item.driver, ...(panSouAccount ? { panSouAccount } : {}) } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function subtitleOptions(binding: ConnectorBinding, writer?: HealthWriter): ConnectorSubtitleProviderOptions {
  const { item } = binding;
  const query = item.manifest.capabilities.subtitleQuery;
  return {
    ...connectorOptions(binding), configRev: item.rev, ...(query ? { query } : {}),
    onObservation: (stage, observation) => recordObservation(writer, item, stage === "search" ? "lastSubtitleSearch" : "lastSubtitleFetch", observation),
  };
}

/** Workers, Cue, verification and the read-only API share routing and wire validation.
 * Only an acquisition worker supplies a health writer. */
export function mediaProvider(sources: DiscoverySources, allowed: readonly ConnectorChannel[], signal?: AbortSignal, writer?: HealthWriter) {
  const providers: Array<{ id: string; name: string; provider: ResourceProvider }> = [];
  for (const binding of sources.connectors) {
    const { item } = binding;
    if (!item.enabled) continue;
    const { media, mediaQuery } = installedCapabilities(item);
    const channels = allowed.filter(channel => media.includes(channel));
    if (!channels.length) continue;
    const name = connectorDisplayName(item);
    providers.push({
      id: item.id, name,
      provider: new ExternalConnectorProvider({
        ...connectorOptions(binding, signal), connectorLabel: name, channels,
        revision: item.rev, requiresToken: item.hasToken, ...(item.definition ? { definition: item.definition } : {}), ...(mediaQuery ? { query: mediaQuery } : {}),
        onSourceHealth: (_health, observation) => recordObservation(writer, item, "lastHealth", observation),
      }),
    });
  }
  if (allowed.includes("magnet") && sources.prowlarr) {
    providers.push({ id: "prowlarr", name: "Prowlarr", provider: new ProwlarrResourceProvider({
      ...sources.prowlarr, ...(signal ? { signal } : {}),
    }) });
  }
  return providers.length > 1 ? new CompositeResourceProvider({ providers }) : providers[0]?.provider;
}
