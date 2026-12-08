import { createHash } from "node:crypto";
import { canonicalizeInfoHash, canonicalizeShareCandidateUrl, resourceLinkKey } from "./acquisition-v2/resource-link.js";
import {
  ConnectorMediaReplySchema,
  ConnectorSearchRequestSchema,
  type ConnectorChannel,
  type ConnectorMediaHit,
} from "./connector-protocol.js";
import {
  DISCOVERY_LIMITS,
  DiscoveryEndpointError,
  fetchDiscoveryJson,
  normalizeDiscoveryBaseUrl,
  type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";
import type { ResourceCandidate, ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import type { MergedSourceHealth } from "./resource-source-health.js";

export interface ExternalConnectorProviderOptions extends DiscoveryEndpointOptions {
  baseUrl: string;
  connectorLabel?: string;
  /** Supply the persisted token origin when loading a previously stored credential. */
  expectedOrigin?: string;
  channels?: readonly ConnectorChannel[];
  now?: () => string;
  onSourceHealth?: (health: MergedSourceHealth) => void | Promise<void>;
}

type CandidateFact = Pick<ResourceCandidate, "title" | "type" | "providerPayload">;

export class ExternalConnectorProvider implements ResourceProvider {
  constructor(private readonly options: ExternalConnectorProviderOptions) {}

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const source = this.options.connectorLabel ?? "Connector";
    const unhealthySources = [source];
    let sourceHealth: MergedSourceHealth;
    const facts: CandidateFact[] = [];
    try {
      const baseUrl = normalizeDiscoveryBaseUrl(this.options.baseUrl);
      const body = ConnectorSearchRequestSchema.safeParse({
        keyword: input.keyword,
        mediaContext: input.mediaContext,
        channels: this.options.channels,
      });
      if (!body.success) throw new DiscoveryEndpointError("invalid_json", "Invalid connector search request");
      const raw = await fetchDiscoveryJson(`${baseUrl}/search`, {
        ...this.options,
        ...DISCOVERY_LIMITS.mediaSearch,
        expectedOrigin: this.options.expectedOrigin ?? new URL(baseUrl).origin,
        body: body.data,
      });
      const reply = ConnectorMediaReplySchema.safeParse(raw);
      if (!reply.success) throw new DiscoveryEndpointError("invalid_json", "Invalid connector media reply");
      const data = reply.data;
      if (data.status === "fault") {
        sourceHealth = {
          status: data.reason === "protocol" ? "protocol_error" : "unreachable",
          unhealthySources,
          errorCode: `CONNECTOR_${data.reason.toUpperCase()}`,
          message: `Connector reported a search fault (${data.reason})`,
        };
      } else {
        sourceHealth = data.status === "ok"
          ? { status: "healthy", unhealthySources: [] }
          : { status: "degraded", unhealthySources, reason: data.reason };
        const channels = body.data.channels;
        const seen = new Map<string, CandidateFact>();
        let inChannel = 0;
        for (const hit of data.results) {
          if (channels && !channels.includes(hit.kind === "magnet" ? "magnet" : hit.brand)) continue;
          inChannel++;
          const fact = candidateFact(hit);
          if (!fact) continue;
          const url = String(fact.providerPayload["url"]);
          const key = resourceLinkKey(url) ?? url;
          const prior = seen.get(key);
          if (!prior) {
            seen.set(key, fact);
            facts.push(fact);
            continue;
          }
          const hasPassword = (payload: CandidateFact["providerPayload"]) => Boolean(payload["password"]);
          if (hasPassword(fact.providerPayload) && !hasPassword(prior.providerPayload)) {
            prior.title = fact.title;
            prior.providerPayload["url"] = url;
          }
          for (const field of ["password", "seeders", "sizeBytes", "postedAt"] as const) {
            const value = prior.providerPayload[field];
            const next = fact.providerPayload[field];
            if ((value === undefined || value === "") && next !== undefined && next !== "") prior.providerPayload[field] = next;
          }
        }
        // An "ok" reply whose entire non-empty array was discarded is not
        // authoritative zero-result evidence. `safeParse` already checked the array shape.
        const allMalformed = data.status === "ok" && data.results.length === 0 &&
          (raw as { results: unknown[] }).results.length > 0;
        if (allMalformed || (inChannel > 0 && facts.length === 0)) {
          sourceHealth = { status: "protocol_error", unhealthySources, errorCode: "CONNECTOR_BAD_HITS", message: "Connector returned no valid hits for the requested channels" };
        }
      }
    } catch (error) {
      const failure = error instanceof DiscoveryEndpointError ? error : undefined;
      const reason = failure?.reason ?? "unreachable";
      sourceHealth = {
        status: reason === "unreachable" || reason === "http_error" || reason === "auth_failed" ? "unreachable" : "protocol_error",
        unhealthySources,
        errorCode: reason === "auth_failed" ? "CONNECTOR_AUTH" : `CONNECTOR_${reason.toUpperCase()}`,
        message: failure?.message ?? "Connector search failed",
      };
      facts.length = 0;
    }
    try {
      await this.options.onSourceHealth?.(sourceHealth);
    } catch {
      // Advisory persistence must never turn a valid search into a source fault.
    }
    const hash = createHash("sha256").update(JSON.stringify([this.options.baseUrl, source, input, facts, sourceHealth])).digest("hex").slice(0, 16);
    const id = input.workflowRunId ? `connector_${input.workflowRunId}_${hash}` : `connector_${hash}`;
    return {
      id,
      provider: "connector",
      keyword: input.keyword,
      candidates: facts.map((fact, index) => ({ ...fact, id: `${id}_candidate_${index + 1}`, snapshotId: id, index, source })),
      createdAt: this.options.now?.() ?? new Date().toISOString(),
      sourceHealth,
    };
  }
}

function candidateFact(hit: ConnectorMediaHit): CandidateFact | null {
  const metadata = {
    ...(hit.postedAt !== undefined ? { postedAt: hit.postedAt } : {}),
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
