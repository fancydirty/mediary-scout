import { isDeepStrictEqual } from "node:util";
import {
  ConnectorSubtitleProvider, probeConnectorManifest, type ConnectorChannel, type DiscoveryObservation, type ResourceSearchInput,
} from "@media-track/workflow";
import { connectorOptions, mediaProvider, subtitleOptions, type DiscoverySources } from "./discovery-sources";

export interface DiscoveryCheck {
  sourceId: string;
  manifest?: { status: "ok" | "failed" | "changed"; reason?: string };
  media?: DiscoveryObservation & { matched?: ConnectorChannel[] };
  subtitles?: { search?: DiscoveryObservation; fetch?: DiscoveryObservation };
  status?: "skipped" | "failed";
  reason?: string;
}

/** No worker, repository, ticket secret, subtitle ingestion, or arbitrary endpoint is available here. */
export async function verifyDiscoverySource(
  sources: DiscoverySources, sourceId: string, input: ResourceSearchInput, channels?: readonly ConnectorChannel[], signal?: AbortSignal,
): Promise<DiscoveryCheck> {
  const binding = sources.connectors.find(c => c.item.id === sourceId);
  const prowlarr = sourceId === "prowlarr" ? sources.prowlarr : undefined;
  if (!binding && !prowlarr) return { sourceId, status: "skipped", reason: "unknown_source" };
  const result: DiscoveryCheck = { sourceId };
  if (binding) {
    const { item, bearerToken } = binding;
    if (!item.enabled) return { sourceId, status: "skipped", reason: "disabled" };
    if (item.hasToken && !bearerToken) return { sourceId, status: "failed", reason: "missing_credential" };
    if (!item.definition) {
      const probe = await probeConnectorManifest(item.baseUrl, connectorOptions(binding, signal));
      if (!probe.ok) return { sourceId, manifest: { status: "failed", reason: probe.reason } };
      if (!isDeepStrictEqual(item.manifest, probe.manifest)) return { sourceId, manifest: { status: "changed" } };
      result.manifest = { status: "ok" };
    }
  }
  const capabilities = binding?.item.manifest.capabilities;
  const selected = { connectors: binding ? [binding] : [], ...(prowlarr ? { prowlarr } : {}) };
  const provider = mediaProvider(selected, channels ?? capabilities?.media ?? ["magnet"], signal);
  const checkMedia = async () => {
    if (provider) {
      const snapshot = await provider.search(input);
      const matched = [...new Set(snapshot.candidates.flatMap(c => c.type === "manual" ? [] : [c.type]))];
      result.media = { ...snapshot.searches![0]!, matched };
    } else if (prowlarr || capabilities?.media.length) {
      result.media = { sourceId, status: "skipped", count: 0, reason: "channel_mismatch" };
    }
  };
  const checkSubtitles = async () => {
    if (!binding || capabilities?.subtitles !== "text-v1") return;
    const checks: NonNullable<DiscoveryCheck["subtitles"]> = {};
    const provider = new ConnectorSubtitleProvider({
      ...subtitleOptions(binding),
      ...(input.mediaContext ? { mediaContext: input.mediaContext } : {}),
      ...(input.episode !== undefined ? { episode: input.episode } : {}), ...(signal ? { signal } : {}),
      onObservation(stage, observation) { checks[stage] = observation; },
    });
    const [sample] = await provider.search(input.keyword);
    if (sample) await provider.detail(sample.id);
    else checks.fetch = { sourceId, status: "skipped", count: 0, reason: "no_sample" };
    result.subtitles = checks;
  };
  await Promise.all([checkMedia(), checkSubtitles()]);
  if (!result.media && !result.subtitles) return { ...result, status: "skipped", reason: "no_capability" };
  return result;
}
