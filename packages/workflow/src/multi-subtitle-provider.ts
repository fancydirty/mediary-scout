/**
 * Multi-source Chinese subtitle aggregator implementing `AssrtProviderPort`.
 *
 * Unifies:
 *  - enabled Mediary connectors with `text-v1` subtitle support
 *  - `assrt.net` (official free API, optional user token)
 *  - `SubDL` (official free REST API, optional user API key, TMDB ID + ZH/ZH_BG + season/episode matching)
 *
 * Keeps full compatibility with `TaskSandbox` / `orchestrator.ts` while enabling
 * stateless source-aware detail fetches from `/api/subtitles/assrt` and Muse tools.
 */
import {
  AssrtSubtitleProvider, type SubtitleSearchWarning,
  type AssrtCandidate,
  type AssrtProviderPort,
  type AssrtSubtitleFile,
  type SubtitleCandidateRef,
  type SubtitleCandidateSource,
} from "./subtitle-provider.js";
import { CONNECTOR_SYNTHETIC_MAX_ID, CONNECTOR_SYNTHETIC_MIN_ID, ConnectorSubtitleProvider, type ConnectorSubtitleProviderOptions } from "./connector-subtitle-provider.js";
import { SubdlSubtitleProvider } from "./subdl-provider.js";

export interface SubtitleProviderConfig {
  connectors?: readonly ConnectorSubtitleProviderOptions[];
  /** Acquisition runs provide verified context per connector; do not reconstruct it. */
  deriveConnectorMediaContext?: boolean;
  assrtToken?: string | undefined;
  subdlApiKey?: string | undefined;
  tmdbId?: number | undefined;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
  signal?: AbortSignal | undefined;
}

export function hasAnySubtitleSource(config?: SubtitleProviderConfig | null): boolean {
  if (!config) return false;
  return Boolean(
    config.assrtToken?.trim() ||
      config.subdlApiKey?.trim() ||
      config.connectors?.length,
  );
}

const MAX_ROUTED_CANDIDATES = 512;
// Reserved for historical candidates; this source no longer performs network I/O.
export const XUNLEI_SYNTHETIC_MIN_ID = 1_000_000_001;
export const XUNLEI_SYNTHETIC_MAX_ID = 1_999_999_999;
export const SUBDL_SYNTHETIC_MIN_ID = 2_000_000_001;
export const SUBDL_SYNTHETIC_MAX_ID = 2_090_000_000;

function syntheticSource(id: number): SubtitleCandidateSource | undefined {
  if (id >= CONNECTOR_SYNTHETIC_MIN_ID && id <= CONNECTOR_SYNTHETIC_MAX_ID) return "connector";
  if (id >= SUBDL_SYNTHETIC_MIN_ID && id <= SUBDL_SYNTHETIC_MAX_ID) return "subdl";
  if (id >= XUNLEI_SYNTHETIC_MIN_ID && id <= XUNLEI_SYNTHETIC_MAX_ID) return "xunlei";
  return undefined;
}

export class CompositeSubtitleProvider implements AssrtProviderPort {
  private readonly assrt?: AssrtSubtitleProvider;
  private readonly subdl?: SubdlSubtitleProvider;
  private readonly connectors: readonly ConnectorSubtitleProvider[];
  private readonly routeById = new Map<number, { source: SubtitleCandidateSource; externalId?: string; connector?: ConnectorSubtitleProvider }>();

  constructor(options: {
    assrt?: AssrtSubtitleProvider;
    subdl?: SubdlSubtitleProvider;
    connectors?: readonly ConnectorSubtitleProvider[];
  }) {
    this.connectors = options.connectors ?? [];
    if (options.assrt) this.assrt = options.assrt;
    if (options.subdl) this.subdl = options.subdl;
  }

  private rememberRoute(id: number, source: SubtitleCandidateSource, externalId?: string, connector?: ConnectorSubtitleProvider): void {
    if (this.routeById.has(id)) {
      this.routeById.delete(id);
    } else if (this.routeById.size >= MAX_ROUTED_CANDIDATES) {
      const oldest = this.routeById.keys().next().value;
      if (oldest !== undefined) this.routeById.delete(oldest);
    }
    this.routeById.set(id, { source, ...(externalId ? { externalId } : {}), ...(connector ? { connector } : {}) });
  }

  resolveCandidateSource(id: number): SubtitleCandidateSource | undefined {
    return syntheticSource(id) ?? this.routeById.get(id)?.source;
  }

  async search(keyword: string, onIncomplete?: SubtitleSearchWarning,
    onBatch?: (items: AssrtCandidate[], pending: number) => Promise<void> | void): Promise<AssrtCandidate[]> {
    const tasks: Array<{ source: SubtitleCandidateSource; run: () => Promise<AssrtCandidate[]>; connector?: ConnectorSubtitleProvider }> = [];
    if (this.assrt) tasks.push({ source: "assrt", run: () => this.assrt!.search(keyword, onIncomplete) });
    if (this.subdl) tasks.push({ source: "subdl", run: () => this.subdl!.search(keyword, onIncomplete) });
    for (const connector of this.connectors) {
      if (connector.supportsCurrentType()) tasks.push({ source: "connector", run: () => connector.search(keyword, onIncomplete), connector });
    }
    if (tasks.length === 0) { onIncomplete?.(); return []; }

    const combined: AssrtCandidate[] = [];
    const seenRouteKeys = new Set<string>();
    const seenIds = new Set<number>();
    const active = new Map(tasks.map(({ run }, i) => [i, run().then(
      items => ({ i, items }), () => { onIncomplete?.(); return { i, items: [] }; },
    )]));
    // All requests start together. Preserve configured source order unless
    // the caller wants to display results as they become available.
    while (active.size) {
      const { i, items } = await (onBatch ? Promise.race(active.values()) : active.values().next().value!);
      active.delete(i);
      const { source, connector } = tasks[i]!;
      const batch: AssrtCandidate[] = [];
      for (const item of items) {
        const effectiveSource = item.source ?? source;
        const declaredNamespace = syntheticSource(item.id);
        if (declaredNamespace && declaredNamespace !== effectiveSource) continue;
        const routeKey = `${effectiveSource}:${item.externalId ?? item.id}`;
        if (seenIds.has(item.id) || seenRouteKeys.has(routeKey)) continue;
        if (connector && this.routeById.get(item.id)?.connector && this.routeById.get(item.id)?.connector !== connector) continue;
        seenIds.add(item.id);
        seenRouteKeys.add(routeKey);
        const tagged: AssrtCandidate = {
          ...item,
          source: effectiveSource,
        };
        this.rememberRoute(tagged.id, effectiveSource, tagged.externalId, connector);
        combined.push(tagged);
        batch.push(tagged);
      }
      if (batch.length) await onBatch?.(batch, active.size);
    }
    return combined;
  }

  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const route = this.routeById.get(id);
    if (route?.connector) return route.connector.detail(id);
    return this.detailByCandidate({ id });
  }

  async detailByCandidate(input: SubtitleCandidateRef): Promise<AssrtSubtitleFile[]> {
    const route = this.routeById.get(input.id);
    const effectiveSource = syntheticSource(input.id) ?? input.source ?? route?.source ?? "assrt";
    if (effectiveSource === "connector") {
      // This instance already verified the reference by searching the connector.
      // Stateless calls still need a valid, unexpired ticket.
      if (route?.connector && (input.externalId === undefined || input.externalId === route.externalId)) {
        return route.connector.detail(input.id);
      }
      if (input.externalId !== undefined) {
        const connector = this.connectors.find((provider) => provider.acceptsTicket(input));
        return connector ? connector.detailByCandidate(input) : [];
      }
      return [];
    }
    const externalId = input.externalId ?? route?.externalId;

    if (effectiveSource === "subdl") {
      if (!this.subdl) return [];
      return externalId ? this.subdl.detailByExternalId(externalId) : this.subdl.detail(input.id);
    }
    if (effectiveSource === "xunlei") return [];
    if (!this.assrt) return [];
    return this.assrt.detail(input.id);
  }
}

export function createSubtitleProviderFromConfig(
  config: SubtitleProviderConfig,
): CompositeSubtitleProvider | null {
  if (!hasAnySubtitleSource(config)) return null;
  const sig = config.signal;
  const assrt = config.assrtToken?.trim()
    ? new AssrtSubtitleProvider({
        token: config.assrtToken.trim(),
        ...(config.seasonNumber !== undefined ? { seasonNumber: config.seasonNumber } : {}),
        ...(config.episodeNumber !== undefined ? { episodeNumber: config.episodeNumber } : {}),
        ...(sig ? { signal: sig } : {}),
      })
    : undefined;
  const subdl = config.subdlApiKey?.trim()
    ? new SubdlSubtitleProvider({
        apiKey: config.subdlApiKey.trim(),
        ...(config.tmdbId !== undefined ? { tmdbId: config.tmdbId } : {}),
        ...(config.mediaType !== undefined ? { mediaType: config.mediaType } : {}),
        ...(config.seasonNumber !== undefined ? { seasonNumber: config.seasonNumber } : {}),
        ...(config.episodeNumber !== undefined ? { episodeNumber: config.episodeNumber } : {}),
        ...(sig ? { signal: sig } : {}),
      })
    : undefined;
  return new CompositeSubtitleProvider({
    connectors: config.connectors?.map((options) => new ConnectorSubtitleProvider({
      ...options,
      ...(config.deriveConnectorMediaContext !== false && options.mediaContext === undefined && config.tmdbId !== undefined && config.mediaType !== undefined ? {
        mediaContext: {
          tmdbId: config.tmdbId,
          mediaType: config.mediaType,
          ...(config.seasonNumber !== undefined ? { season: config.seasonNumber } : {}),
        },
      } : {}),
      ...(options.episode === undefined && config.episodeNumber !== undefined ? { episode: config.episodeNumber } : {}),
      ...(sig && !options.signal ? { signal: sig } : {}),
    })) ?? [],
    ...(assrt ? { assrt } : {}),
    ...(subdl ? { subdl } : {}),
  });
}
