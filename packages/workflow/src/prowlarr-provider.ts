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
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_RE = /[A-Za-z]/;
const MAX_SUPPLEMENTAL_QUERY_LENGTH = 256;

function parseChineseOrArabicPositiveInt(raw: string): number | null {
  const s = raw.trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  const digitOf: Record<string, number> = {
    零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (!s.includes("十") && !s.includes("百")) {
    let acc = 0;
    for (const ch of s) {
      const d = digitOf[ch];
      if (d === undefined) return null;
      acc = acc * 10 + d;
    }
    return acc > 0 ? acc : null;
  }
  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else {
      const d = digitOf[ch];
      if (d === undefined) return null;
      current = d;
    }
  }
  total += current;
  return total > 0 ? total : null;
}

export function buildSupplementalProwlarrQuery(input: ResourceSearchInput): string | null {
  const keyword = input.keyword.trim();
  if (!keyword || !CJK_RE.test(keyword)) return null;
  const rawOriginal = input.originalTitle?.trim();
  if (!rawOriginal || !LATIN_RE.test(rawOriginal) || /[\p{Cc}\uD800-\uDFFF]/u.test(rawOriginal)) {
    return null;
  }
  const baseOriginal = rawOriginal
    .normalize("NFKC")
    .replace(/\s*[:：/]+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!baseOriginal || !LATIN_RE.test(baseOriginal)) return null;

  const normKeyword = keyword
    .normalize("NFKC")
    .replace(/\s*[:：/]+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const normRawKeyword = keyword.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const normOriginal = baseOriginal.toLowerCase();
  const normRawOriginal = rawOriginal.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  if (
    normOriginal === normKeyword ||
    normRawOriginal === normRawKeyword ||
    normKeyword.includes(normOriginal) ||
    normRawKeyword.includes(normRawOriginal)
  ) {
    return null;
  }

  const tokens: string[] = [];
  const enSeMatch = /(?:^|[^A-Za-z0-9])S(\d{1,2})E(\d{1,4})(?:-?E?(\d{1,4}))?(?![A-Za-z0-9])/i.exec(keyword);
  if (enSeMatch) {
    const s = String(Number(enSeMatch[1])).padStart(2, "0");
    const e1 = String(Number(enSeMatch[2])).padStart(2, "0");
    const seToken = enSeMatch[3]
      ? `S${s}E${e1}-E${String(Number(enSeMatch[3])).padStart(2, "0")}`
      : `S${s}E${e1}`;
    if (!new RegExp(`\\b${seToken.replace("-", "\\-")}\\b`, "i").test(baseOriginal)) {
      tokens.push(seToken);
    }
  } else {
    const enSMatch = /(?:^|[^A-Za-z0-9])S(\d{1,2})(?![A-Za-z0-9])/i.exec(keyword);
    const zhSMatch = /第\s*([0-9零〇一二两三四五六七八九十百]{1,5})\s*季/.exec(keyword);
    const zhEMatch = /第\s*([0-9零〇一二两三四五六七八九十百]{1,5})\s*[集话話期]/.exec(keyword);
    const parsedZhSeason = zhSMatch ? parseChineseOrArabicPositiveInt(zhSMatch[1]!) : null;
    const seasonNum = enSMatch
      ? Number(enSMatch[1])
      : parsedZhSeason !== null && parsedZhSeason <= 99
        ? parsedZhSeason
        : undefined;
    const parsedZhEpisode = zhEMatch ? parseChineseOrArabicPositiveInt(zhEMatch[1]!) : null;
    const episodeNum = parsedZhEpisode !== null && parsedZhEpisode <= 9999 ? parsedZhEpisode : undefined;

    if (episodeNum !== undefined) {
      const contextSeason =
        input.mediaContext?.season !== undefined && input.mediaContext.season > 0 && input.mediaContext.season <= 99
          ? input.mediaContext.season
          : undefined;
      const effectiveSeason = seasonNum !== undefined && seasonNum > 0 ? seasonNum : contextSeason;
      const epToken =
        effectiveSeason !== undefined
          ? `S${String(effectiveSeason).padStart(2, "0")}E${String(episodeNum).padStart(2, "0")}`
          : `E${String(episodeNum).padStart(2, "0")}`;
      if (!new RegExp(`\\b${epToken}\\b`, "i").test(baseOriginal)) {
        tokens.push(epToken);
      }
    } else if (seasonNum !== undefined && seasonNum > 0 && seasonNum <= 99) {
      const sToken = `S${String(seasonNum).padStart(2, "0")}`;
      if (!new RegExp(`\\b${sToken}\\b`, "i").test(baseOriginal)) {
        tokens.push(sToken);
      }
    }
  }

  const yearMatch = /(?:^|[^0-9A-Za-z])((?:19|20)\d{2})(?![0-9A-Za-z])/.exec(keyword);
  if (yearMatch) {
    const year = yearMatch[1]!;
    if (!baseOriginal.includes(year)) {
      tokens.push(year);
    }
  }

  const assembled = [baseOriginal, ...tokens].join(" ").trim();
  return assembled.length <= MAX_SUPPLEMENTAL_QUERY_LENGTH
    ? assembled
    : assembled.slice(0, MAX_SUPPLEMENTAL_QUERY_LENGTH).trim();
}

export function interleaveReleases<T>(primary: readonly T[], supplemental: readonly T[]): T[] {
  const out: T[] = [];
  const maxLen = Math.max(primary.length, supplemental.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < primary.length) out.push(primary[i]!);
    if (i < supplemental.length) out.push(supplemental[i]!);
  }
  return out;
}

function classifyProwlarrFailure(error: unknown): MergedSourceHealth {
  const failure = error instanceof ProwlarrSearchError ? error : error instanceof DiscoveryEndpointError
    ? new ProwlarrSearchError(error.reason === "auth_failed" ? "PROWLARR_AUTH_FAILED"
      : error.reason === "invalid_json" || error.reason === "body_too_large" ? "PROWLARR_BAD_RESPONSE"
      : "PROWLARR_UNREACHABLE", error.message)
    : undefined;
  const protocolError = failure?.code === "PROWLARR_BAD_RESPONSE" || error instanceof SyntaxError;
  return {
    status: protocolError ? "protocol_error" : "unreachable",
    unhealthySources: ["Prowlarr"],
    errorCode: failure?.code ?? (protocolError ? "PROWLARR_BAD_RESPONSE" : "PROWLARR_UNREACHABLE"),
    message: failure?.message ?? (protocolError ? "Prowlarr search returned invalid JSON" : "Could not reach Prowlarr or read its response"),
  };
}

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
    let partialFailure: unknown;
    const supplementalKeyword = buildSupplementalProwlarrQuery(input);

    if (supplementalKeyword === null) {
      try {
        const started = Date.now();
        const { response, inspect } = await this.query(input.keyword);
        releases = readReleases(response);
        incomplete = await hasUnavailableIndexers(inspect, started);
      } catch (error) {
        sourceHealth = classifyProwlarrFailure(error);
      }
    } else {
      const started = Date.now();
      const runLeg = async (kw: string) => {
        const { response, inspect } = await this.query(kw);
        return { releases: readReleases(response), inspect };
      };
      const [primaryRes, supplementalRes] = await Promise.allSettled([
        runLeg(input.keyword),
        runLeg(supplementalKeyword),
      ]);
      if (primaryRes.status === "fulfilled" && supplementalRes.status === "fulfilled") {
        releases = interleaveReleases(primaryRes.value.releases, supplementalRes.value.releases);
        incomplete = await hasUnavailableIndexers(primaryRes.value.inspect, started);
      } else if (primaryRes.status === "rejected" && supplementalRes.status === "rejected") {
        sourceHealth = classifyProwlarrFailure(primaryRes.reason);
      } else {
        const okLeg = primaryRes.status === "fulfilled" ? primaryRes.value : (supplementalRes as PromiseFulfilledResult<{ releases: unknown[]; inspect: (path: "indexerstatus" | "indexer") => Promise<unknown> }>).value;
        partialFailure = primaryRes.status === "rejected" ? primaryRes.reason : (supplementalRes as PromiseRejectedResult).reason;
        releases = okLeg.releases;
        incomplete = true;
      }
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
      } else if (partialFailure !== undefined && !facts.length) {
        sourceHealth = classifyProwlarrFailure(partialFailure);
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
    const snapshotId = createSnapshotId(input.keyword, facts, sourceHealth, input.workflowRunId, supplementalKeyword);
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

function createSnapshotId(
  keyword: string,
  facts: ProwlarrFact[],
  sourceHealth: MergedSourceHealth,
  workflowRunId?: string,
  supplementalKeyword?: string | null,
): string {
  const material = JSON.stringify({
    workflowRunId: workflowRunId ?? null,
    keyword,
    ...(supplementalKeyword ? { supplementalKeyword } : {}),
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
