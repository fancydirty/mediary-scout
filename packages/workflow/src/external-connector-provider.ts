import { fetchJsonSource, sourceManifest, type JsonSourceDefinition } from "./json-source.js";
import { fetchPanSou, type PanSouAccount } from "./pansou.js";
import { createHash } from "node:crypto";
import { canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey } from "./acquisition-v2/resource-link.js";
import {
  ConnectorMediaReplySchema,
  ConnectorSearchRequestSchema,
  type ConnectorChannel,
  type ConnectorMediaHit,
  type ConnectorQuery,
} from "./connector-protocol.js";
import {
  DISCOVERY_LIMITS,
  DiscoveryEndpointError,
  fetchDiscoveryJson,
  normalizeDiscoveryBaseUrl,
  type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";
import {
  connectorFailure, discoveryObservation, mergeOrigins, queryExclusion, replyHealth, skippedDiscovery,
  type DiscoveryOrigin, type DiscoveryObservation,
} from "./discovery-evidence.js";
import type { ResourceCandidate, ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import type { MergedSourceHealth } from "./resource-source-health.js";

export interface ExternalConnectorProviderOptions extends DiscoveryEndpointOptions {
  baseUrl: string;
  connectorLabel?: string;
  connectorId?: string;
  revision?: number;
  query?: ConnectorQuery;
  requiresToken?: boolean;
  definition?: JsonSourceDefinition;
  driver?: "pansou";
  panSouAccount?: PanSouAccount;
  /** Supply the persisted token origin when loading a previously stored credential. */
  expectedOrigin?: string;
  channels?: readonly ConnectorChannel[];
  now?: () => string;
  onSourceHealth?: (health: MergedSourceHealth, observation: DiscoveryObservation) => void | Promise<void>;
}

type CandidateFact = Pick<ResourceCandidate, "title" | "type" | "providerPayload">;

export class ExternalConnectorProvider implements ResourceProvider {
  constructor(private readonly options: ExternalConnectorProviderOptions) {}

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const source = this.options.connectorLabel ?? "Connector";
    const { revision, connectorId, definition } = this.options;
    const panSouPage = this.options.driver === "pansou" && !input.workflowRunId;
    const query = definition ? sourceManifest(definition).capabilities.mediaQuery : this.options.query;
    const channels = definition
      ? definition.channels.filter(c => !this.options.channels || this.options.channels.includes(c))
      : this.options.channels;
    const origin = { sourceId: connectorId ?? source, ...(revision !== undefined ? { revision } : {}) };
    const excluded = queryExclusion(query, input);
    let facts: Array<CandidateFact & { origins: DiscoveryOrigin[] }> = [];
    let sourceHealth: MergedSourceHealth;
    let received: number | undefined;
    const body = ConnectorSearchRequestSchema.safeParse({
      keyword: input.keyword, mediaContext: input.mediaContext, channels,
      ...(query?.episode || query?.requires?.includes("episode") ? { episode: input.episode } : {}),
    });
    if (excluded || channels?.length === 0 || !body.success) {
      sourceHealth = skippedDiscovery(source, excluded?.reason ?? (!body.success ? "unsupported_context" : "channel_mismatch"));
    } else if (this.options.requiresToken && !this.options.bearerToken && !this.options.panSouAccount) {
      sourceHealth = connectorFailure(source, new DiscoveryEndpointError("auth_failed", "访问密钥缺失，请重新填写。"));
    } else if (this.options.panSouAccount && this.options.driver !== "pansou" || this.options.driver && definition) {
      sourceHealth = connectorFailure(source, new DiscoveryEndpointError("invalid_url", "资源来源配置不匹配。"));
    } else {
      try {
        const baseUrl = normalizeDiscoveryBaseUrl(this.options.baseUrl);
        const raw = this.options.driver === "pansou" ? await fetchPanSou(baseUrl, body.data, this.options, panSouPage)
          : definition ? await fetchJsonSource(definition, body.data, this.options) : await fetchDiscoveryJson(`${baseUrl}/search`, {
          ...this.options, ...DISCOVERY_LIMITS.mediaSearch,
          expectedOrigin: this.options.expectedOrigin ?? new URL(baseUrl).origin, body: body.data,
        });
        ({ facts, sourceHealth, received } = inspectConnectorReply(raw, channels, source, origin));
        if (panSouPage) received = facts.length;
      } catch (error) {
        sourceHealth = connectorFailure(source, error);
      }
    }
    const searches = [discoveryObservation(origin, sourceHealth, facts.length, {
      ...(channels ? { channels } : {}), ...(received !== undefined ? { received } : {}),
      ...(excluded?.missing ? { missing: excluded.missing } : {}),
    })];
    if (sourceHealth.status !== "skipped") {
      try { await this.options.onSourceHealth?.(sourceHealth, searches[0]!); } catch { /* Advisory only. */ }
    }
    // A cached PanSou link can be attributed to different internal channels on
    // each read. Only installation identity is public. Preserve full credits on
    // the candidates and bind them to the snapshot of an actual acquisition.
    const identity = panSouPage ? facts.map(({ type, title, providerPayload }) => [type, title, providerPayload]) : facts;
    const hash = createHash("sha256").update(JSON.stringify([origin, source, input, identity, sourceHealth, searches])).digest("hex").slice(0, 16);
    const id = input.workflowRunId ? `connector_${input.workflowRunId}_${hash}` : `connector_${hash}`;
    return {
      id, provider: "connector", keyword: input.keyword, searches,
      candidates: facts.map((fact, index) => ({ ...fact, id: `${id}_candidate_${index + 1}`, snapshotId: id, index, source })),
      createdAt: this.options.now?.() ?? new Date().toISOString(),
      sourceHealth,
    };
  }
}

function candidateFact(hit: ConnectorMediaHit): CandidateFact | null {
  const metadata = {
    ...(hit.postedAt?.trim() ? { postedAt: hit.postedAt } : {}),
    ...(hit.sizeBytes !== undefined ? { sizeBytes: hit.sizeBytes } : {}),
  };
  if (hit.kind === "share") {
    const share = canonicalizeShareCandidateUrl(hit.url, hit.brand, hit.password);
    return share ? { type: hit.brand, title: hit.title, providerPayload: { ...metadata, ...share } } : null;
  }
  const magnet = canonicalizeInfoHash(hit.infoHash);
  return magnet ? {
    type: "magnet",
    title: hit.title,
    providerPayload: { ...metadata, url: magnet.magnetUri, infoHash: magnet.infoHash, ...(hit.seeders !== undefined ? { seeders: hit.seeders } : {}) },
  } : null;
}

/** The same validation and canonicalization path runs on samples and live responses. */
export function inspectConnectorReply(raw: unknown, channels: readonly ConnectorChannel[] | undefined, source: string, origin: DiscoveryOrigin) {
  const facts: Array<CandidateFact & { origins: DiscoveryOrigin[] }> = [];
  const reply = ConnectorMediaReplySchema.safeParse(raw);
  if (!reply.success) throw new DiscoveryEndpointError("invalid_json", "Invalid connector media reply");
  const received = (raw as { results: unknown[] }).results.length;
  const seen = new Map<string, typeof facts[number]>();
  let accepted = 0;
  for (const hit of reply.data.results) {
    if (channels && !channels.includes(hit.kind === "magnet" ? "magnet" : hit.brand)) continue;
    const fact = candidateFact(hit);
    if (!fact) continue;
    accepted++;
    const url = String(fact.providerPayload["url"]);
    const key = resourceLinkKey(url) ?? url;
    const prior = seen.get(key);
    const credit = hit.upstream ? { ...origin, upstream: hit.upstream } : origin;
    if (!prior) {
      const candidate = { ...fact, origins: [credit] };
      seen.set(key, candidate);
      facts.push(candidate);
      continue;
    }
    prior.origins = mergeOrigins(prior.origins, [credit]);
    if (fact.providerPayload["password"] && !prior.providerPayload["password"]) {
      prior.title = fact.title;
      prior.providerPayload["url"] = url;
    }
    for (const field of ["password", "seeders", "sizeBytes", "postedAt"] as const) {
      const value = prior.providerPayload[field];
      const next = fact.providerPayload[field];
      if ((value === undefined || value === "") && next !== undefined && next !== "") prior.providerPayload[field] = next;
    }
  }
  const sourceHealth = replyHealth(source, reply.data, received, accepted, 500);
  return { facts, sourceHealth, received };
}
