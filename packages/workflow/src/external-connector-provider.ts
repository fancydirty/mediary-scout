import { COMPAT_SEARCH_DRIVER } from "./runtime-policy.js";
import { fetchJsonSource, sourceManifest, type JsonSourceDefinition } from "./json-source.js";
import { fetchPanSou, PANSOU_MANIFEST, type PanSouAccount } from "./pansou.js";
import { createHash } from "node:crypto";
import { canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey } from "./acquisition-v2/resource-link.js";
import {
  CONNECTOR_CHANNELS,
  ConnectorMediaReplySchema,
  ConnectorSearchRequestSchema,
  type ConnectorChannel,
  type ConnectorMediaHit,
  type ConnectorQuery,
} from "./connector-protocol.js";
import { createDiscoveryCredentialGuard, type DiscoveryCredentialSpec } from "./discovery-credentials.js";
import {
  DISCOVERY_LIMITS,
  DiscoveryEndpointError,
  fetchDiscoveryJson,
  normalizeDiscoveryBaseUrl,
  type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";
import {
  compareShareRank, compareTitleRank, connectorFailure, createPostedAtEvidence, discoveryObservation, makeShareRank,
  makeTitleRank, mergeOrigins, mergeSeeders, mergeSizeBytes, normalizePostedAt, queryExclusion, recordPostedAtEvidence,
  replyHealth, resolvePostedAtEvidence, skippedDiscovery, sortOrigins,
  type DiscoveryOrigin, type DiscoveryObservation, type PostedAtEvidence, type ShareRank, type TitleRank,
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
  driver?: typeof COMPAT_SEARCH_DRIVER;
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
    const label = this.options.connectorLabel;
    const source = this.options.driver && (!label || /pansou|haisou/i.test(label)) ? PANSOU_MANIFEST.name : label ?? "Connector";
    const { revision, connectorId, definition } = this.options;
    const panSouPage = this.options.driver === COMPAT_SEARCH_DRIVER && !input.workflowRunId;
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
    } else if (this.options.panSouAccount && this.options.driver !== COMPAT_SEARCH_DRIVER || this.options.driver && definition) {
      sourceHealth = connectorFailure(source, new DiscoveryEndpointError("invalid_url", "资源来源配置不匹配。"));
    } else {
      try {
        const baseUrl = normalizeDiscoveryBaseUrl(this.options.baseUrl);
        const raw = this.options.driver === COMPAT_SEARCH_DRIVER ? await fetchPanSou(baseUrl, body.data, this.options, panSouPage)
          : definition ? await fetchJsonSource(definition, body.data, this.options) : await fetchDiscoveryJson(`${baseUrl}/search`, {
          ...this.options, ...DISCOVERY_LIMITS.mediaSearch,
          expectedOrigin: this.options.expectedOrigin ?? new URL(baseUrl).origin, body: body.data,
        });
        ({ facts, sourceHealth, received } = inspectConnectorReply(raw, channels, source, origin, {
          credentials: { bearerToken: this.options.bearerToken, panSouAccount: this.options.panSouAccount },
          stableOrigins: !input.workflowRunId,
        }));
        if (panSouPage) received = facts.length;
      } catch (error) {
        sourceHealth = connectorFailure(source, error);
      }
    }
    const matched = CONNECTOR_CHANNELS.filter(c => facts.some(fact => fact.type === c));
    const searches = [discoveryObservation(origin, sourceHealth, facts.length, {
      ...(channels ? { channels } : {}), ...(matched.length ? { matched } : {}),
      ...(received !== undefined ? { received } : {}),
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

function buildCanonicalPayload(
  type: CandidateFact["type"],
  fields: {
    url: string;
    password?: string | undefined;
    infoHash?: string | undefined;
    postedAt?: string | undefined;
    sizeBytes?: number | undefined;
    seeders?: number | undefined;
  },
): Record<string, unknown> {
  const postedAt = normalizePostedAt(fields.postedAt);
  if (type === "magnet") {
    return {
      ...(postedAt ? { postedAt } : {}),
      ...(fields.sizeBytes !== undefined ? { sizeBytes: fields.sizeBytes } : {}),
      url: fields.url,
      infoHash: fields.infoHash,
      ...(fields.seeders !== undefined ? { seeders: fields.seeders } : {}),
    };
  }
  return {
    ...(postedAt ? { postedAt } : {}),
    ...(fields.sizeBytes !== undefined ? { sizeBytes: fields.sizeBytes } : {}),
    url: fields.url,
    ...(fields.password ? { password: fields.password } : {}),
  };
}

function candidateFact(hit: ConnectorMediaHit): CandidateFact | null {
  if (hit.kind === "share") {
    const share = canonicalizeShareCandidateUrl(hit.url, hit.brand, hit.password);
    return share ? {
      type: hit.brand,
      title: hit.title,
      providerPayload: buildCanonicalPayload(hit.brand, {
        url: share.url,
        password: share.password,
        postedAt: hit.postedAt,
        sizeBytes: hit.sizeBytes,
      }),
    } : null;
  }
  const magnet = canonicalizeInfoHash(hit.infoHash);
  return magnet ? {
    type: "magnet",
    title: hit.title,
    providerPayload: buildCanonicalPayload("magnet", {
      url: magnet.magnetUri,
      infoHash: magnet.infoHash,
      postedAt: hit.postedAt,
      sizeBytes: hit.sizeBytes,
      seeders: hit.seeders,
    }),
  } : null;
}

export interface InspectConnectorReplyOptions {
  credentials?: DiscoveryCredentialSpec;
  stableOrigins?: boolean;
}

/** The same validation and canonicalization path runs on samples and live responses. */
export function inspectConnectorReply(
  raw: unknown,
  channels: readonly ConnectorChannel[] | undefined,
  source: string,
  origin: DiscoveryOrigin,
  options?: InspectConnectorReplyOptions,
) {
  const facts: Array<CandidateFact & { origins: DiscoveryOrigin[] }> = [];
  const reply = ConnectorMediaReplySchema.safeParse(raw);
  if (!reply.success) throw new DiscoveryEndpointError("invalid_json", "Invalid connector media reply");
  const received = (raw as { results: unknown[] }).results.length;
  const guard = createDiscoveryCredentialGuard(options?.credentials ?? {});
  type Tracked = {
    candidate: CandidateFact & { origins: DiscoveryOrigin[] };
    titleRank: TitleRank;
    shareRank?: ShareRank;
    postedAt: PostedAtEvidence;
  };
  const seen = new Map<string, Tracked>();
  let accepted = 0;
  let tainted = false;
  for (const hit of reply.data.results) {
    if (channels && !channels.includes(hit.kind === "magnet" ? "magnet" : hit.brand)) continue;
    const fact = candidateFact(hit);
    if (!fact) continue;
    if (guard.active && (
      guard.matchesAny([hit.title, hit.postedAt, fact.title, fact.providerPayload["postedAt"]]) ||
      guard.matchesUpstream(hit.upstream) ||
      (hit.kind === "share"
        ? guard.matchesUrl(hit.url) || guard.matchesUrl(fact.providerPayload["url"]) || guard.matchesAny([hit.password, fact.providerPayload["password"]])
        : guard.matchesValue(hit.infoHash) || guard.matchesValue(fact.providerPayload["infoHash"]))
    )) {
      tainted = true;
      continue;
    }
    accepted++;
    const url = String(fact.providerPayload["url"]);
    const password = typeof fact.providerPayload["password"] === "string" ? fact.providerPayload["password"] : undefined;
    const postedAt = typeof fact.providerPayload["postedAt"] === "string" ? fact.providerPayload["postedAt"] : undefined;
    const sizeBytes = typeof fact.providerPayload["sizeBytes"] === "number" ? fact.providerPayload["sizeBytes"] : undefined;
    const seeders = typeof fact.providerPayload["seeders"] === "number" ? fact.providerPayload["seeders"] : undefined;
    const key = resourceLinkKey(url) ?? url;
    const prior = seen.get(key);
    const credit = hit.upstream ? { ...origin, upstream: hit.upstream } : origin;
    const titleRank = makeTitleRank({ title: fact.title, password, postedAt, sizeBytes, seeders });
    const shareRank = fact.type !== "magnet" ? makeShareRank({ url, password, postedAt, sizeBytes }) : undefined;
    if (!prior) {
      const postedAtEvidence = createPostedAtEvidence();
      recordPostedAtEvidence(postedAtEvidence, { title: fact.title, hasOwnTitle: true, postedAt });
      const candidate = { ...fact, origins: [credit] };
      seen.set(key, { candidate, titleRank, ...(shareRank ? { shareRank } : {}), postedAt: postedAtEvidence });
      facts.push(candidate);
      continue;
    }
    prior.candidate.origins = mergeOrigins(prior.candidate.origins, [credit]);
    recordPostedAtEvidence(prior.postedAt, { title: fact.title, hasOwnTitle: true, postedAt });
    if (compareTitleRank(titleRank, prior.titleRank) > 0) {
      prior.titleRank = titleRank;
    }
    if (shareRank && (!prior.shareRank || compareShareRank(shareRank, prior.shareRank) > 0)) {
      prior.shareRank = shareRank;
    }
    const mergedPostedAt = resolvePostedAtEvidence(prior.postedAt, prior.titleRank.title);
    const mergedSizeBytes = mergeSizeBytes(
      typeof prior.candidate.providerPayload["sizeBytes"] === "number" ? prior.candidate.providerPayload["sizeBytes"] : undefined,
      sizeBytes,
    );
    const mergedSeeders = mergeSeeders(
      typeof prior.candidate.providerPayload["seeders"] === "number" ? prior.candidate.providerPayload["seeders"] : undefined,
      seeders,
    );
    prior.candidate.title = prior.titleRank.title;
    prior.candidate.providerPayload = prior.candidate.type === "magnet"
      ? buildCanonicalPayload("magnet", {
          url: String(prior.candidate.providerPayload["url"]),
          infoHash: String(prior.candidate.providerPayload["infoHash"]),
          postedAt: mergedPostedAt,
          sizeBytes: mergedSizeBytes,
          seeders: mergedSeeders,
        })
      : buildCanonicalPayload(prior.candidate.type, {
          url: prior.shareRank!.url,
          password: prior.shareRank!.password || undefined,
          postedAt: mergedPostedAt,
          sizeBytes: mergedSizeBytes,
        });
  }
  if (options?.stableOrigins) {
    for (const candidate of facts) {
      candidate.origins = sortOrigins(candidate.origins);
    }
  }
  const sourceHealth = replyHealth(source, reply.data, received, accepted, 500, tainted);
  return { facts, sourceHealth, received };
}
