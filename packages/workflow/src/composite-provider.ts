import { createHash } from "node:crypto";
import { discoveryObservation, mergeOrigins, type DiscoveryObservation } from "./discovery-evidence.js";
import type { ResourceCandidate, ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import { canonicalizeInfoHash, resourceLinkKey } from "./acquisition-v2/resource-link.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type SourceHealth,
} from "./resource-source-health.js";

export interface CompositeResourceProviderOptions {
  providers: Array<{ id?: string; name: string; provider: ResourceProvider }>;
  now?: () => string;
}

export class CompositeResourceProvider implements ResourceProvider {
  private readonly providers: CompositeResourceProviderOptions["providers"];
  private readonly now: () => string;

  constructor(options: CompositeResourceProviderOptions) {
    this.providers = options.providers;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const settled = await Promise.allSettled(this.providers.map(async entry => entry.provider.search(input)));
    const searches: DiscoveryObservation[] = [];
    const healths: SourceHealth[] = [];
    const sourceSnapshotIds: string[] = [];
    const groups: ResourceCandidate[][] = [];
    for (const [index, result] of settled.entries()) {
      const { id, name } = this.providers[index]!;
      const origin = { sourceId: id ?? name };
      if (result.status === "rejected") {
        const status = classifySourceFailure(result.reason);
        healths.push({ status, source: name });
        searches.push({ ...origin, count: 0, status: "failed", reason: status });
        continue;
      }
      const { candidates, sourceHealth: own } = result.value;
      const status = own?.status === "unhealthy" ? "skipped" : own?.status ?? "healthy";
      healths.push({ ...own, status, source: name });
      const scope = <T extends { sourceId: string }>(credit: T) => id ? { ...credit, sourceId: id } : credit;
      searches.push(...(result.value.searches?.map(scope) ?? [discoveryObservation(origin, own, candidates.length)]));
      sourceSnapshotIds.push(result.value.id);
      groups.push(candidates.map(c => ({ ...c, origins: c.origins?.length ? c.origins.map(scope) : [origin] })));
    }

    // Take one *new* link per service per round. A long run of duplicates cannot
    // spend that service's turn. Visit every row to preserve later credits.
    const byLink = new Map<string, ResourceCandidate>();
    const offsets = groups.map(() => 0);
    let more = true;
    while (more) {
      more = false;
      for (const [i, group] of groups.entries()) {
        while (offsets[i]! < group.length) {
          const candidate = group[offsets[i]!]!;
          offsets[i] = offsets[i]! + 1;
          const key = dedupeKey(candidate);
          const prior = byLink.get(key);
          if (!prior) {
            byLink.set(key, candidate);
            more = true;
            break;
          }
          const preferred = candidate.type !== "magnet" && hasPassword(candidate) && !hasPassword(prior) ? candidate : prior;
          const other = preferred === candidate ? prior : candidate;
          const providerPayload = { ...preferred.providerPayload };
          for (const field of ["sizeBytes", "seeders", "postedAt"]) {
            const value = other.providerPayload[field];
            if ((providerPayload[field] == null || providerPayload[field] === "") && value != null && value !== "") providerPayload[field] = value;
          }
          byLink.set(key, { ...preferred, providerPayload, origins: mergeOrigins(prior.origins!, candidate.origins!) });
        }
      }
    }
    const merged = [...byLink.values()];
    const snapshotId = createSnapshotId(input.keyword, sourceSnapshotIds, searches, input.workflowRunId);
    const candidates: ResourceCandidate[] = merged.map((candidate, index) => ({
      ...candidate,
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
    }));

    return {
      id: snapshotId,
      provider: "composite",
      keyword: input.keyword,
      candidates,
      createdAt: this.now(),
      searches, sourceHealth: mergeSourceHealth(healths),
    };
  }
}

function dedupeKey(candidate: ResourceCandidate): string {
  const url = candidate.providerPayload["url"];
  if (typeof url === "string" && url) {
    const key = resourceLinkKey(url);
    if (key) return key;
  }
  const payloadHash = candidate.providerPayload["infoHash"];
  const magnet = typeof payloadHash === "string" ? canonicalizeInfoHash(payloadHash) : null;
  if (magnet) return `magnet:${magnet.infoHash}`;
  return typeof url === "string" && url ? `url:${url}` : `id:${candidate.id}`;
}

function hasPassword(candidate: ResourceCandidate): boolean {
  const password = candidate.providerPayload["password"];
  return typeof password === "string" && password.trim().length > 0;
}

function createSnapshotId(keyword: string, sourceSnapshotIds: string[], searches: DiscoveryObservation[], workflowRunId?: string): string {
  const material = JSON.stringify({ workflowRunId: workflowRunId ?? null, keyword, sourceSnapshotIds, searches });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  return workflowRunId ? `composite_${workflowRunId}_${hash}` : `composite_${hash}`;
}
