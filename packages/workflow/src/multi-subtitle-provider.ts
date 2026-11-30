/**
 * Multi-source Chinese subtitle aggregator implementing `AssrtProviderPort`.
 *
 * Unifies official free REST API subtitle providers:
 *  - `assrt.net` (official free API, user token)
 *  - `SubDL` (official free REST API, optional user API key, supports TMDB ID matching)
 *
 * Keeps full compatibility with `TaskSandbox` / `orchestrator.ts` while enabling
 * stateless source-aware detail fetches from `/api/subtitles/assrt` and Muse tools.
 */
import {
  AssrtSubtitleProvider,
  type AssrtCandidate,
  type AssrtProviderPort,
  type AssrtSubtitleFile,
  type SubtitleCandidateSource,
} from "./subtitle-provider.js";
import { SubdlSubtitleProvider } from "./subdl-provider.js";

export interface SubtitleProviderConfig {
  assrtToken?: string | undefined;
  subdlApiKey?: string | undefined;
  tmdbId?: number | undefined;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  signal?: AbortSignal | undefined;
}

export function hasAnySubtitleSource(config?: SubtitleProviderConfig | null): boolean {
  if (!config) return false;
  return Boolean(config.assrtToken?.trim() || config.subdlApiKey?.trim());
}

const MAX_ROUTED_CANDIDATES = 512;
const SUBDL_SYNTHETIC_MIN_ID = 2_000_000_001;

export class CompositeSubtitleProvider implements AssrtProviderPort {
  private readonly assrt?: AssrtSubtitleProvider;
  private readonly subdl?: SubdlSubtitleProvider;
  private readonly routeById = new Map<number, { source: SubtitleCandidateSource; externalId?: string }>();

  constructor(options: {
    assrt?: AssrtSubtitleProvider;
    subdl?: SubdlSubtitleProvider;
  }) {
    if (options.assrt) this.assrt = options.assrt;
    if (options.subdl) this.subdl = options.subdl;
  }

  private rememberRoute(id: number, source: SubtitleCandidateSource, externalId?: string): void {
    if (this.routeById.has(id)) {
      this.routeById.delete(id);
    } else if (this.routeById.size >= MAX_ROUTED_CANDIDATES) {
      const oldest = this.routeById.keys().next().value;
      if (oldest !== undefined) this.routeById.delete(oldest);
    }
    this.routeById.set(id, { source, ...(externalId ? { externalId } : {}) });
  }

  resolveCandidateSource(id: number): SubtitleCandidateSource | undefined {
    const cached = this.routeById.get(id)?.source;
    if (cached) return cached;
    if (id >= SUBDL_SYNTHETIC_MIN_ID) return "subdl";
    return undefined;
  }

  async search(keyword: string): Promise<AssrtCandidate[]> {
    const tasks: Array<{ source: SubtitleCandidateSource; run: () => Promise<AssrtCandidate[]> }> = [];
    if (this.assrt) tasks.push({ source: "assrt", run: () => this.assrt!.search(keyword) });
    if (this.subdl) tasks.push({ source: "subdl", run: () => this.subdl!.search(keyword) });
    if (tasks.length === 0) return [];

    const settled = await Promise.allSettled(tasks.map((t) => t.run()));
    const combined: AssrtCandidate[] = [];
    const seenRouteKeys = new Set<string>();

    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i]!;
      const source = tasks[i]!.source;
      if (res.status !== "fulfilled") continue;
      for (const item of res.value) {
        const effectiveSource = item.source ?? source;
        const routeKey = `${effectiveSource}:${item.externalId ?? item.id}`;
        if (seenRouteKeys.has(routeKey)) continue;
        seenRouteKeys.add(routeKey);
        const tagged: AssrtCandidate = {
          ...item,
          source: effectiveSource,
        };
        this.rememberRoute(tagged.id, effectiveSource, tagged.externalId);
        combined.push(tagged);
      }
    }
    return combined;
  }

  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const route = this.routeById.get(id);
    if (route) {
      return this.detailByCandidate({
        id,
        source: route.source,
        ...(route.externalId !== undefined ? { externalId: route.externalId } : {}),
      });
    }
    // Route by synthetic ID namespace so uncached SubDL IDs never leak to assrt.net
    if (id >= SUBDL_SYNTHETIC_MIN_ID) {
      return this.subdl ? this.subdl.detail(id) : [];
    }
    if (this.assrt) {
      return this.assrt.detail(id);
    }
    return [];
  }

  async detailByCandidate(input: {
    id: number;
    source?: SubtitleCandidateSource | undefined;
    externalId?: string | undefined;
  }): Promise<AssrtSubtitleFile[]> {
    const effectiveSource = input.source ?? this.routeById.get(input.id)?.source ?? "assrt";
    const externalId = input.externalId ?? this.routeById.get(input.id)?.externalId;

    if (effectiveSource === "subdl") {
      if (!this.subdl) return [];
      return externalId ? this.subdl.detailByExternalId(externalId) : this.subdl.detail(input.id);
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
  const subdl = config.subdlApiKey?.trim()
    ? new SubdlSubtitleProvider({
        apiKey: config.subdlApiKey.trim(),
        ...(config.tmdbId !== undefined ? { tmdbId: config.tmdbId } : {}),
        ...(config.mediaType !== undefined ? { mediaType: config.mediaType } : {}),
        ...(sig ? { signal: sig } : {}),
      })
    : undefined;
  return new CompositeSubtitleProvider({
    ...(assrt ? { assrt } : {}),
    ...(subdl ? { subdl } : {}),
  });
}
