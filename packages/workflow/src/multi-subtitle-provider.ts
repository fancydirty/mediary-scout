/**
 * Multi-source Chinese subtitle aggregator implementing `AssrtProviderPort`.
 *
 * Unifies:
 *  - `Xunlei` (`api-shoulei-ssl.xunlei.com`, ZERO API key / ZERO CAPTCHA, default enabled)
 *  - `assrt.net` (official free API, optional user token)
 *  - `SubDL` (official free REST API, optional user API key, TMDB ID + ZH/ZH_BG + season/episode matching)
 *
 * Keeps full compatibility with `TaskSandbox` / `orchestrator.ts` while enabling
 * stateless source-aware detail fetches from `/api/subtitles/assrt` and Muse tools.
 */
import {
  AssrtSubtitleProvider,
  type AssrtCandidate,
  type AssrtProviderPort,
  type AssrtSubtitleFile,
  type SubtitleCandidateRef,
  type SubtitleCandidateSource,
} from "./subtitle-provider.js";
import { CONNECTOR_SYNTHETIC_MAX_ID, CONNECTOR_SYNTHETIC_MIN_ID, ConnectorSubtitleProvider, type ConnectorSubtitleProviderOptions } from "./connector-subtitle-provider.js";
import { SubdlSubtitleProvider } from "./subdl-provider.js";
import {
  XUNLEI_SYNTHETIC_MAX_ID,
  XUNLEI_SYNTHETIC_MIN_ID,
  XunleiSubtitleProvider,
} from "./xunlei-subtitle-provider.js";

export interface SubtitleProviderConfig {
  connectors?: readonly ConnectorSubtitleProviderOptions[];
  assrtToken?: string | undefined;
  subdlApiKey?: string | undefined;
  /** Zero-API-key Xunlei Chinese subtitle oracle. Explicitly set `true` by runtime defaults. */
  xunleiEnabled?: boolean | undefined;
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
      config.xunleiEnabled === true ||
      config.connectors?.length,
  );
}

const MAX_ROUTED_CANDIDATES = 512;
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
  private readonly xunlei?: XunleiSubtitleProvider;
  private readonly connectors: readonly ConnectorSubtitleProvider[];
  private readonly routeById = new Map<number, { source: SubtitleCandidateSource; externalId?: string; connector?: ConnectorSubtitleProvider }>();

  constructor(options: {
    assrt?: AssrtSubtitleProvider;
    subdl?: SubdlSubtitleProvider;
    xunlei?: XunleiSubtitleProvider;
    connectors?: readonly ConnectorSubtitleProvider[];
  }) {
    this.connectors = options.connectors ?? [];
    if (options.assrt) this.assrt = options.assrt;
    if (options.subdl) this.subdl = options.subdl;
    if (options.xunlei) this.xunlei = options.xunlei;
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

  async search(keyword: string): Promise<AssrtCandidate[]> {
    const tasks: Array<{ source: SubtitleCandidateSource; run: () => Promise<AssrtCandidate[]>; connector?: ConnectorSubtitleProvider }> = [];
    if (this.assrt) tasks.push({ source: "assrt", run: () => this.assrt!.search(keyword) });
    if (this.xunlei) tasks.push({ source: "xunlei", run: () => this.xunlei!.search(keyword) });
    if (this.subdl) tasks.push({ source: "subdl", run: () => this.subdl!.search(keyword) });
    for (const connector of this.connectors) tasks.push({ source: "connector", run: () => connector.search(keyword), connector });
    if (tasks.length === 0) return [];

    const settled = await Promise.allSettled(tasks.map((t) => t.run()));
    const combined: AssrtCandidate[] = [];
    const seenRouteKeys = new Set<string>();
    const seenIds = new Set<number>();

    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i]!;
      const { source, connector } = tasks[i]!;
      if (res.status !== "fulfilled") continue;
      for (const item of res.value) {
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
      }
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
      if (input.externalId !== undefined) {
        const connector = this.connectors.find((provider) => provider.acceptsTicket(input));
        return connector ? connector.detailByCandidate(input) : [];
      }
      return route?.connector ? route.connector.detail(input.id) : [];
    }
    const externalId = input.externalId ?? route?.externalId;

    if (effectiveSource === "subdl") {
      if (!this.subdl) return [];
      return externalId ? this.subdl.detailByExternalId(externalId) : this.subdl.detail(input.id);
    }
    if (effectiveSource === "xunlei") {
      if (!this.xunlei) return [];
      if (!input.filenameHint) {
        const cached = await this.xunlei.detail(input.id);
        if (cached.length > 0 && (!externalId || cached[0]?.url === externalId)) {
          return cached;
        }
      }
      return externalId
        ? this.xunlei.detailByExternalId(externalId, input.filenameHint)
        : this.xunlei.detail(input.id);
    }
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
        ...(sig
          ? {
              fetchJson: async (url: string) => {
                const resp = await fetch(url, {
                  headers: { Accept: "application/json" },
                  signal: AbortSignal.any([sig, AbortSignal.timeout(15_000)]),
                });
                if (!resp.ok) throw new Error(`assrt request failed with HTTP ${resp.status}`);
                return resp.json();
              },
            }
          : {}),
      })
    : undefined;
  const xunlei =
    config.xunleiEnabled === true
      ? new XunleiSubtitleProvider({
          ...(config.mediaType !== undefined ? { mediaType: config.mediaType } : {}),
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
      ...(options.mediaContext === undefined && config.tmdbId !== undefined && config.mediaType !== undefined ? {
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
    ...(xunlei ? { xunlei } : {}),
    ...(subdl ? { subdl } : {}),
  });
}
