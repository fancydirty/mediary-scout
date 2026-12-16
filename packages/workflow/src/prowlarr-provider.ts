import { createHash } from "node:crypto";
import { DISCOVERY_LIMITS, DiscoveryEndpointError, fetchDiscoveryJson, normalizeDiscoveryBaseUrl, type DiscoveryEndpointOptions } from "./discovery-endpoint.js";
import { discoveryObservation, type DiscoveryOrigin } from "./discovery-evidence.js";
import type { ResourceCandidate, ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import { canonicalizeInfoHash } from "./acquisition-v2/resource-link.js";
import type { MergedSourceHealth } from "./resource-source-health.js";

export interface ProwlarrFetchInit {
  method: "GET";
  headers: Record<string, string>;
}

export type ProwlarrFetchJson = (url: string, init: ProwlarrFetchInit) => Promise<unknown>;

export interface ProwlarrResourceProviderOptions extends Pick<DiscoveryEndpointOptions, "lookupImpl" | "fetchImpl" | "signal"> {
  baseURL: string;
  apiKey: string;
  fetchJson?: ProwlarrFetchJson;
  now?: () => string;
  requestTimeoutMs?: number;
}

interface ProwlarrFact {
  title: string;
  indexer: string;
  origins: DiscoveryOrigin[];
  magnet: string;
  infoHash: string;
  seeders: number | null;
  sizeBytes: number | null;
}

class ProwlarrSearchError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

export class ProwlarrResourceProvider implements ResourceProvider {
  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly fetchJson: ProwlarrFetchJson | undefined;
  private readonly now: () => string;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: ProwlarrResourceProviderOptions) {
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchJson = options.fetchJson;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    let releases: unknown[] = [];
    let sourceHealth: MergedSourceHealth = { status: "healthy", unhealthySources: [] };
    try {
      const response = this.fetchJson
        ? await this.fetchJson(`${this.baseURL}/api/v1/search?query=${encodeURIComponent(input.keyword)}&type=search`, {
            method: "GET",
            headers: { "X-Api-Key": this.apiKey, Accept: "application/json" },
          })
        : await this.fetchPinned(input.keyword);
      if (!Array.isArray(response)) throw new ProwlarrSearchError("PROWLARR_BAD_RESPONSE", "Prowlarr search did not return an array");
      if (!response.every((release) => isRecord(release) && stringValue(release["protocol"]).trim().length > 0)) {
        throw new ProwlarrSearchError("PROWLARR_BAD_RESPONSE", "Prowlarr returned malformed release records");
      }
      releases = response;
    } catch (error) {
      const failure = error instanceof ProwlarrSearchError ? error : error instanceof DiscoveryEndpointError
        ? new ProwlarrSearchError(error.reason === "auth_failed" ? "PROWLARR_AUTH_FAILED"
          : error.reason === "invalid_json" || error.reason === "body_too_large" ? "PROWLARR_BAD_RESPONSE"
          : "PROWLARR_UNREACHABLE", error.message)
        : undefined;
      const protocolError = failure?.code === "PROWLARR_BAD_RESPONSE" || error instanceof SyntaxError;
      sourceHealth = {
        status: protocolError ? "protocol_error" : "unreachable",
        unhealthySources: ["Prowlarr"],
        errorCode: failure?.code ?? (protocolError ? "PROWLARR_BAD_RESPONSE" : "PROWLARR_UNREACHABLE"),
        message: failure?.message ?? (protocolError ? "Prowlarr search returned invalid JSON" : "Could not reach Prowlarr or read its response"),
      };
    }

    const { facts, unsupported, truncated } = collectFacts(releases);
    if (sourceHealth.status === "healthy" && releases.length && !facts.length) {
      sourceHealth = { status: "skipped", reason: "no_magnet", unhealthySources: ["Prowlarr"], errorCode: "PROWLARR_NO_MAGNET" };
    } else if (unsupported || truncated) {
      sourceHealth = { status: "degraded", reason: truncated ? "truncated" : "invalid_hits", unhealthySources: ["Prowlarr"] };
    }
    const searches = [discoveryObservation({ sourceId: "prowlarr" }, sourceHealth, facts.length, {
      channels: ["magnet"], ...(sourceHealth.status === "unreachable" || sourceHealth.status === "protocol_error" ? {} : { received: releases.length }),
    })];
    const snapshotId = createSnapshotId(input.keyword, facts, sourceHealth, input.workflowRunId);
    const candidates: ResourceCandidate[] = facts.map((fact, index) => ({
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: fact.title,
      type: "magnet",
      source: fact.indexer, origins: fact.origins,
      providerPayload: {
        url: fact.magnet,
        infoHash: fact.infoHash,
        seeders: fact.seeders,
        sizeBytes: fact.sizeBytes,
        indexer: fact.indexer,
      },
    }));

    return { id: snapshotId, provider: "prowlarr", keyword: input.keyword, candidates, createdAt: this.now(), sourceHealth, searches };
  }

  private fetchPinned(keyword: string): Promise<unknown> {
    const baseURL = normalizeDiscoveryBaseUrl(this.baseURL);
    const { lookupImpl, fetchImpl, signal } = this.options;
    return fetchDiscoveryJson(`${baseURL}/api/v1/search`, {
      ...(signal ? { signal } : {}),
      ...(lookupImpl ? { lookupImpl } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      maxBytes: DISCOVERY_LIMITS.mediaSearch.maxBytes,
      timeoutMs: this.requestTimeoutMs,
      expectedOrigin: new URL(baseURL).origin,
      authHeader: { name: "X-Api-Key", value: this.apiKey },
      searchParams: new URLSearchParams({ query: keyword, type: "search" }),
    });
  }
}

function collectFacts(releases: unknown[]) {
  const byHash = new Map<string, ProwlarrFact>();
  const credits = new Set<string>();
  let unsupported = false;
  let truncated = false;
  for (const release of releases) {
    if (!isRecord(release)) continue;
    if (stringValue(release["protocol"]) !== "torrent") continue; // usenet can't 秒传

    const link = stringValue(release["downloadUrl"]);
    const canonical = canonicalizeInfoHash(stringValue(release["infoHash"])) ??
      (/^magnet:\?/i.test(link) ? canonicalizeInfoHash(link) : null);
    const title = stringValue(release["title"]);
    if (!canonical || !title.trim()) { unsupported = true; continue; }
    const indexer = stringValue(release["indexer"]).slice(0, 128);
    const key = canonical.infoHash + ":" + indexer;
    if (credits.has(key)) continue;
    credits.add(key);
    const origin = { sourceId: "prowlarr", ...(indexer ? { upstream: indexer } : {}) };
    const prior = byHash.get(canonical.infoHash);
    if (prior) { prior.origins.push(origin); continue; }
    if (byHash.size >= 500) { truncated = true; continue; }
    byHash.set(canonical.infoHash, {
      title, indexer, origins: [origin],
      magnet: canonical.magnetUri,
      infoHash: canonical.infoHash,
      seeders: numberOrNull(release["seeders"]),
      sizeBytes: numberOrNull(release["size"]),
    });
  }
  return { facts: [...byHash.values()], unsupported, truncated };
}

export function createProwlarrResourceProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ProwlarrResourceProvider {
  const baseURL = env.PROWLARR_BASE_URL;
  const apiKey = env.PROWLARR_API_KEY;
  if (!baseURL || !apiKey) {
    throw new Error("PROWLARR_BASE_URL and PROWLARR_API_KEY are required to create ProwlarrResourceProvider");
  }
  return new ProwlarrResourceProvider({ baseURL, apiKey });
}

function createSnapshotId(keyword: string, facts: ProwlarrFact[], sourceHealth: MergedSourceHealth, workflowRunId?: string): string {
  const material = JSON.stringify({
    workflowRunId: workflowRunId ?? null,
    keyword,
    status: sourceHealth.status,
    errorCode: sourceHealth.errorCode ?? null,
    facts, reason: sourceHealth.reason,
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  return workflowRunId ? `prowlarr_${workflowRunId}_${hash}` : `prowlarr_${hash}`;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
