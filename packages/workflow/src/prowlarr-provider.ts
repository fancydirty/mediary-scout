import { createHash } from "node:crypto";
import { createDiscoveryCredentialGuard, type DiscoveryCredentialGuard } from "./discovery-credentials.js";
import {
  DISCOVERY_LIMITS, DiscoveryEndpointError, fetchDiscoveryJson, fetchResolvedDiscoveryJson,
  normalizeDiscoveryBaseUrl, type DiscoveryEndpointOptions,
} from "./discovery-endpoint.js";
import {
  compareTitleRank, discoveryObservation, makeTitleRank, mergeOrigins, mergeSeeders, mergeSizeBytes, sortOrigins,
  type DiscoveryOrigin, type TitleRank,
} from "./discovery-evidence.js";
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
// Prowlarr's interactive search treats -2 as all torrent indexers. Without a
// selection even an instance with no available indexers returns HTTP 200 [].
const torrentIndexers = "-2";

function readReleases(response: unknown): unknown[] {
  if (!Array.isArray(response) || !response.every(row => isRecord(row) && stringValue(row.protocol).trim())) {
    throw new ProwlarrSearchError("PROWLARR_BAD_RESPONSE", "Prowlarr returned malformed release records");
  }
  return response;
}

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
    let incomplete = false;
    let sourceHealth: MergedSourceHealth = { status: "healthy", unhealthySources: [] };
    try {
      const started = Date.now();
      const { response, inspect } = await this.query(input.keyword);
      releases = readReleases(response);
      incomplete = await hasUnavailableIndexers(inspect, started);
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

    const guard = createDiscoveryCredentialGuard({ apiKey: this.apiKey });
    const { facts, unsupported, truncated, tainted } = collectFacts(releases, guard, !input.workflowRunId);
    if (sourceHealth.status === "healthy") {
      if (tainted && !facts.length) {
        sourceHealth = {
          status: "protocol_error",
          unhealthySources: ["Prowlarr"],
          reason: "protocol",
          errorCode: "PROWLARR_BAD_RESPONSE",
          message: "Prowlarr response reflected configured credentials",
        };
      } else if (releases.length && !facts.length && !incomplete) {
        sourceHealth = { status: "skipped", reason: "no_magnet", unhealthySources: ["Prowlarr"], errorCode: "PROWLARR_NO_MAGNET" };
      } else if (unsupported || truncated || tainted || incomplete) {
        sourceHealth = {
          status: "degraded",
          reason: truncated ? "truncated" : tainted ? "protocol" : incomplete ? "upstream" : "invalid_hits",
          unhealthySources: ["Prowlarr"],
        };
      }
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

  private async query(keyword: string) {
    const baseURL = normalizeDiscoveryBaseUrl(this.baseURL);
    const searchParams = new URLSearchParams({ query: keyword, type: "search", indexerIds: torrentIndexers });
    const fetchJson = this.fetchJson;
    if (fetchJson) {
      const get = (path: string) => fetchJson(`${baseURL}/api/v1/${path}`, {
        method: "GET", headers: { "X-Api-Key": this.apiKey, Accept: "application/json" },
      });
      return { response: await get("search?" + searchParams), inspect: get };
    }
    const { lookupImpl, fetchImpl, signal } = this.options;
    const deadline = AbortSignal.timeout(this.requestTimeoutMs);
    const options = {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(lookupImpl ? { lookupImpl } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      maxBytes: DISCOVERY_LIMITS.mediaSearch.maxBytes,
      timeoutMs: this.requestTimeoutMs,
      expectedOrigin: new URL(baseURL).origin,
      authHeader: { name: "X-Api-Key", value: this.apiKey },
    };
    const { json: response, networkClass } = await fetchResolvedDiscoveryJson(`${baseURL}/api/v1/search`, {
      ...options, searchParams,
    });
    const inspect = (path: string) => fetchDiscoveryJson(`${baseURL}/api/v1/${path}`, {
      ...options, expectedNetworkClass: networkClass, timeoutMs: Math.min(this.requestTimeoutMs, 1500),
    });
    return { response, inspect };
  }
}

// A successful aggregate omits temporarily blocked indexers. Only consult
// configuration if there is an active block, never expose names or fields.
async function hasUnavailableIndexers(inspect: (path: "indexerstatus" | "indexer") => Promise<unknown>, started: number): Promise<boolean> {
  try {
    const statuses = await inspect("indexerstatus");
    if (!Array.isArray(statuses)) return true;
    const blocked = new Set<number>();
    for (const status of statuses) {
      if (!isRecord(status) || typeof status.indexerId !== "number") return true;
      if (status.disabledTill == null) continue;
      const until = Date.parse(stringValue(status.disabledTill));
      if (!Number.isFinite(until)) return true;
      if (until > started) blocked.add(status.indexerId);
    }
    if (!blocked.size) return false;
    const indexers = await inspect("indexer");
    if (!Array.isArray(indexers)) return true;
    return indexers.some(item => {
      if (!isRecord(item) || typeof item.id !== "number") return true;
      return blocked.has(item.id) && item.enable !== false && item.protocol !== "usenet";
    });
  } catch {
    return true;
  }
}

function releaseMagnet(release: Record<string, unknown>) {
  let canonical = canonicalizeInfoHash(stringValue(release.infoHash));
  for (const field of ["magnetUrl", "downloadUrl"]) {
    const link = stringValue(release[field]).trim();
    if (!/^magnet:\?/i.test(link)) continue;
    const parsed = canonicalizeInfoHash(link);
    if (!parsed || (canonical && parsed.infoHash !== canonical.infoHash)) return null;
    canonical = parsed;
  }
  return canonical;
}

function collectFacts(releases: unknown[], guard: DiscoveryCredentialGuard, stableOrigins: boolean) {
  type Tracked = { fact: ProwlarrFact; titleRank: TitleRank };
  const byHash = new Map<string, Tracked>();
  let unsupported = false;
  let truncated = false;
  let tainted = false;
  for (const release of releases) {
    if (!isRecord(release)) continue;
    if (stringValue(release["protocol"]) !== "torrent") continue; // usenet can't 秒传

    const canonical = releaseMagnet(release);
    const title = stringValue(release["title"]);
    if (!canonical || !title.trim()) { unsupported = true; continue; }
    const rawIndexer = stringValue(release["indexer"]);
    const indexer = rawIndexer.slice(0, 128);
    if (guard.active && guard.matchesAny([title, rawIndexer, indexer, canonical.infoHash])) {
      tainted = true;
      continue;
    }
    const seeders = numberOrNull(release["seeders"]);
    const sizeBytes = numberOrNull(release["size"]);
    const origin = { sourceId: "prowlarr", ...(indexer ? { upstream: indexer } : {}) };
    const titleRank = makeTitleRank({ title, seeders, sizeBytes });
    const prior = byHash.get(canonical.infoHash);
    if (prior) {
      prior.fact.origins = mergeOrigins(prior.fact.origins, [origin]);
      prior.fact.seeders = mergeSeeders(prior.fact.seeders ?? undefined, seeders ?? undefined) ?? null;
      prior.fact.sizeBytes = mergeSizeBytes(prior.fact.sizeBytes ?? undefined, sizeBytes ?? undefined) ?? null;
      const cmp = compareTitleRank(titleRank, prior.titleRank);
      if (cmp > 0 || (cmp === 0 && indexer && (!prior.fact.indexer || indexer < prior.fact.indexer))) {
        prior.titleRank = titleRank;
        prior.fact.title = title;
        prior.fact.indexer = indexer;
      }
      continue;
    }
    if (byHash.size >= 500) { truncated = true; continue; }
    byHash.set(canonical.infoHash, {
      titleRank,
      fact: {
        title, indexer, origins: [origin],
        magnet: canonical.magnetUri,
        infoHash: canonical.infoHash,
        seeders,
        sizeBytes,
      },
    });
  }
  const facts = [...byHash.values()].map(({ fact }) =>
    stableOrigins ? { ...fact, origins: sortOrigins(fact.origins) } : fact,
  );
  return { facts, unsupported, truncated, tainted };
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
