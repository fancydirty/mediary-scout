import { createHash } from "node:crypto";
import { fetchWithTimeout } from "./fetch-with-timeout.js";
import type { ResourceCandidate, ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import { canonicalizeInfoHash } from "./acquisition-v2/resource-link.js";
import type { MergedSourceHealth } from "./resource-source-health.js";

export interface ProwlarrFetchInit {
  method: "GET";
  headers: Record<string, string>;
}

export type ProwlarrFetchJson = (url: string, init: ProwlarrFetchInit) => Promise<unknown>;

export interface ProwlarrResourceProviderOptions {
  baseURL: string;
  apiKey: string;
  fetchJson?: ProwlarrFetchJson;
  now?: () => string;
  requestTimeoutMs?: number;
}

interface ProwlarrFact {
  title: string;
  indexer: string;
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
  private readonly fetchJson: ProwlarrFetchJson;
  private readonly now: () => string;
  private readonly requestTimeoutMs: number;

  constructor(options: ProwlarrResourceProviderOptions) {
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchJson = options.fetchJson ?? ((url, init) => defaultFetchJson(url, init, this.requestTimeoutMs));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const url = `${this.baseURL}/api/v1/search?query=${encodeURIComponent(input.keyword)}&type=search`;
    let releases: unknown[] = [];
    let sourceHealth: MergedSourceHealth = { status: "healthy", unhealthySources: [] };
    try {
      const response = await this.fetchJson(url, {
        method: "GET",
        headers: { "X-Api-Key": this.apiKey, Accept: "application/json" },
      });
      if (!Array.isArray(response)) throw new ProwlarrSearchError("PROWLARR_BAD_RESPONSE", "Prowlarr search did not return an array");
      releases = response;
    } catch (error) {
      const failure = error instanceof ProwlarrSearchError ? error : undefined;
      const protocolError = failure?.code === "PROWLARR_BAD_RESPONSE" || error instanceof SyntaxError;
      sourceHealth = {
        status: protocolError ? "protocol_error" : "unreachable",
        unhealthySources: ["Prowlarr"],
        errorCode: failure?.code ?? (protocolError ? "PROWLARR_BAD_RESPONSE" : "PROWLARR_UNREACHABLE"),
        message: failure?.message ?? (protocolError ? "Prowlarr search returned invalid JSON" : "Could not reach Prowlarr or read its response"),
      };
    }

    const facts = collectFacts(releases);
    const snapshotId = createSnapshotId(input.keyword, facts, input.workflowRunId);
    const candidates: ResourceCandidate[] = facts.map((fact, index) => ({
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: fact.title,
      type: "magnet",
      source: fact.indexer,
      providerPayload: {
        url: fact.magnet,
        infoHash: fact.infoHash,
        seeders: fact.seeders,
        sizeBytes: fact.sizeBytes,
        indexer: fact.indexer,
      },
    }));

    return { id: snapshotId, provider: "prowlarr", keyword: input.keyword, candidates, createdAt: this.now(), sourceHealth };
  }
}

function collectFacts(releases: unknown[]): ProwlarrFact[] {
  const facts: ProwlarrFact[] = [];
  const seen = new Set<string>();
  for (const release of releases) {
    if (!isRecord(release)) continue;
    if (stringValue(release["protocol"]) !== "torrent") continue; // usenet can't 秒传

    const link = stringValue(release["downloadUrl"]);
    const canonical = canonicalizeInfoHash(stringValue(release["infoHash"])) ??
      (/^magnet:\?/i.test(link) ? canonicalizeInfoHash(link) : null);
    if (!canonical || seen.has(canonical.infoHash)) continue;
    seen.add(canonical.infoHash);

    facts.push({
      title: stringValue(release["title"]),
      indexer: stringValue(release["indexer"]),
      magnet: canonical.magnetUri,
      infoHash: canonical.infoHash,
      seeders: numberOrNull(release["seeders"]),
      sizeBytes: numberOrNull(release["size"]),
    });
  }
  return facts;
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

async function defaultFetchJson(url: string, init: ProwlarrFetchInit, timeoutMs: number): Promise<unknown> {
  const response = await fetchWithTimeout(url, { method: init.method, headers: init.headers, redirect: "error" }, timeoutMs);
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined);
    const code = response.status === 401 || response.status === 403 ? "PROWLARR_AUTH_FAILED" : "PROWLARR_HTTP_ERROR";
    throw new ProwlarrSearchError(code, `Prowlarr search failed with HTTP ${response.status}`);
  }
  return response.json();
}

function createSnapshotId(keyword: string, facts: ProwlarrFact[], workflowRunId?: string): string {
  const material = JSON.stringify({
    workflowRunId: workflowRunId ?? null,
    keyword,
    facts: facts.map((f) => ({ title: f.title, infoHash: f.infoHash, magnet: f.magnet, indexer: f.indexer })),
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
  return typeof value === "object" && value !== null;
}
