/**
 * Persisted TMDB cinema-grade metadata enrichment for Virtual Emby.
 *
 * Keeps library browse endpoints O(1) (0 live TMDB calls — reads exclusively
 * from `tmdb_enrichment_cache` in Postgres/SQLite in a single batch query),
 * while automatically warming missing/stale titles & seasons via:
 *  1. Lazy single-flight warming on single-item / season / PlaybackInfo opens
 *     (tight timeout budget + negative cooldown so TMDB hiccups never stall playback)
 *  2. Background progressive library backfill (wired into the background worker)
 */
import type {
  MediaType,
  TmdbEnrichmentKind,
  TmdbEnrichmentRecord,
} from "./domain.js";
import type { WorkflowRepository } from "./repository.js";
import { TmdbNotFoundError, type TmdbMetadataProvider } from "./tmdb-provider.js";

export const TMDB_MOVIE_ENRICHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const TMDB_ENDED_TV_ENRICHMENT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const TMDB_ENRICHMENT_ERROR_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const TMDB_ENRICHMENT_NOT_FOUND_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_ON_DEMAND_ENRICHMENT_TIMEOUT_MS = 2_500;
const MAX_COOLDOWN_ENTRIES = 2_000;

export interface TmdbEnrichmentTarget {
  tmdbKind: TmdbEnrichmentKind;
  tmdbId: number;
  /** 0 for title-level details + credits; >= 1 for season details + per-episode metadata. */
  seasonNumber: number;
}

export function tmdbKindForMediaType(mediaType: MediaType): TmdbEnrichmentKind {
  return mediaType === "movie" ? "movie" : "tv";
}

export function tmdbEnrichmentCacheKey(target: TmdbEnrichmentTarget): string {
  return `${target.tmdbKind}:${Math.trunc(target.tmdbId)}:${Math.trunc(target.seasonNumber)}`;
}

/** True when a persisted enrichment record is still fresh under its TTL policy. */
export function isTmdbEnrichmentFresh(record: TmdbEnrichmentRecord, nowMs: number = Date.now()): boolean {
  const fetchedMs = Date.parse(record.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return false;
  const ageMs = nowMs - fetchedMs;
  if (ageMs < 0) return true;
  if (record.tmdbKind === "movie") {
    return ageMs < TMDB_MOVIE_ENRICHMENT_TTL_MS;
  }
  if (record.seasonNumber === 0) {
    const status = (record.titleData?.status ?? "").toLowerCase();
    const isEnded = status === "ended" || status === "canceled";
    const ttl = isEnded ? TMDB_ENDED_TV_ENRICHMENT_TTL_MS : TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS;
    return ageMs < ttl;
  }
  return ageMs < TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS;
}

/** Map TMDB TV series status string to Emby's canonical `Status` enum ("Continuing" | "Ended"). */
export function mapTmdbSeriesStatusToEmby(tmdbStatus: string | undefined): "Continuing" | "Ended" | undefined {
  const normalized = (tmdbStatus ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "ended" || normalized === "canceled") return "Ended";
  if (
    normalized === "returning series" ||
    normalized === "in production" ||
    normalized === "planned" ||
    normalized === "pilot"
  ) {
    return "Continuing";
  }
  return undefined;
}

export type TmdbEnrichmentProviderLike = Pick<
  TmdbMetadataProvider,
  "getMovieEnrichment" | "getTvEnrichment" | "getTvSeasonEnrichment"
>;

export class TmdbEnrichmentCoordinator {
  private readonly inFlight = new Map<string, Promise<TmdbEnrichmentRecord | null>>();
  private readonly cooldownUntil = new Map<string, number>();

  private setCooldown(key: string, untilMs: number): void {
    if (this.cooldownUntil.size >= MAX_COOLDOWN_ENTRIES && !this.cooldownUntil.has(key)) {
      const oldest = this.cooldownUntil.keys().next().value;
      if (oldest !== undefined) this.cooldownUntil.delete(oldest);
    }
    this.cooldownUntil.set(key, untilMs);
  }

  /** Ensure one target is warmed in `tmdb_enrichment_cache` (coalesced single-flight).
   *  Returns the fresh or freshly fetched record, or falls back to any stale cached record on error. */
  async ensureOne(input: {
    repository: WorkflowRepository;
    getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
    target: TmdbEnrichmentTarget;
    nowMs?: number;
  }): Promise<TmdbEnrichmentRecord | null> {
    const { repository, target } = input;
    if (!repository.getTmdbEnrichment || !repository.upsertTmdbEnrichment) {
      return null;
    }
    const nowMs = input.nowMs ?? Date.now();
    const normalized: TmdbEnrichmentTarget = {
      tmdbKind: target.tmdbKind,
      tmdbId: Math.trunc(target.tmdbId),
      seasonNumber: Math.trunc(target.seasonNumber),
    };
    if (!Number.isInteger(normalized.tmdbId) || normalized.tmdbId <= 0 || normalized.seasonNumber < 0) {
      return null;
    }
    if (normalized.tmdbKind === "movie" && normalized.seasonNumber !== 0) {
      return null;
    }

    const existing = await repository.getTmdbEnrichment(normalized).catch(() => null);
    if (existing && isTmdbEnrichmentFresh(existing, nowMs)) {
      return existing;
    }

    const key = tmdbEnrichmentCacheKey(normalized);
    const coolUntil = this.cooldownUntil.get(key);
    if (coolUntil !== undefined) {
      if (nowMs < coolUntil) {
        return existing;
      }
      this.cooldownUntil.delete(key);
    }

    const running = this.inFlight.get(key);
    if (running) {
      return running;
    }

    const job = (async (): Promise<TmdbEnrichmentRecord | null> => {
      try {
        const provider = await input.getProvider();
        if (!provider) return existing;
        const fetchedAt = new Date(input.nowMs ?? Date.now()).toISOString();
        let record: TmdbEnrichmentRecord;
        if (normalized.tmdbKind === "movie") {
          const titleData = await provider.getMovieEnrichment(normalized.tmdbId);
          record = {
            tmdbKind: "movie",
            tmdbId: normalized.tmdbId,
            seasonNumber: 0,
            titleData,
            fetchedAt,
          };
        } else if (normalized.seasonNumber === 0) {
          const titleData = await provider.getTvEnrichment(normalized.tmdbId);
          record = {
            tmdbKind: "tv",
            tmdbId: normalized.tmdbId,
            seasonNumber: 0,
            titleData,
            fetchedAt,
          };
        } else {
          const seasonData = await provider.getTvSeasonEnrichment(normalized.tmdbId, normalized.seasonNumber);
          record = {
            tmdbKind: "tv",
            tmdbId: normalized.tmdbId,
            seasonNumber: normalized.seasonNumber,
            seasonData,
            fetchedAt,
          };
        }
        await repository.upsertTmdbEnrichment!(record);
        this.cooldownUntil.delete(key);
        return record;
      } catch (err) {
        const currentNow = input.nowMs ?? Date.now();
        const cooldownMs =
          err instanceof TmdbNotFoundError
            ? TMDB_ENRICHMENT_NOT_FOUND_COOLDOWN_MS
            : TMDB_ENRICHMENT_ERROR_COOLDOWN_MS;
        this.setCooldown(key, currentNow + cooldownMs);
        return existing;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, job);
    return job;
  }

  /** Warm a small set of targets within a tight wall-clock budget (for interactive Emby opens).
   *  Never throws; if TMDB exceeds `timeoutMs`, returns immediately while letting in-flight
   *  fetches finish populating the DB cache for subsequent requests. */
  async ensureTargetsWithinBudget(input: {
    repository: WorkflowRepository;
    getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
    targets: readonly TmdbEnrichmentTarget[];
    timeoutMs?: number;
    nowMs?: number;
  }): Promise<void> {
    if (input.targets.length === 0) return;
    const deduped = new Map<string, TmdbEnrichmentTarget>();
    for (const target of input.targets) {
      deduped.set(tmdbEnrichmentCacheKey(target), target);
    }
    const work = Promise.allSettled(
      [...deduped.values()].map((target) =>
        this.ensureOne({
          repository: input.repository,
          getProvider: input.getProvider,
          target,
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        }),
      ),
    ).then(() => undefined);

    const budgetMs = input.timeoutMs ?? DEFAULT_ON_DEMAND_ENRICHMENT_TIMEOUT_MS;
    if (budgetMs <= 0) {
      await work;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

/** Progressive background warmer: scans tracked seasons across accounts, checks cached
 *  enrichment rows in ONE batch DB query, and warms up to `maxFetches` missing/stale
 *  title or season records per pass. */
export async function warmLibraryTmdbEnrichment(input: {
  repository: WorkflowRepository;
  getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
  coordinator?: TmdbEnrichmentCoordinator;
  maxFetches?: number;
  nowMs?: number;
}): Promise<{ checkedTargets: number; fetched: number; failed: number }> {
  const { repository } = input;
  if (!repository.listTmdbEnrichments || !repository.getTmdbEnrichment || !repository.upsertTmdbEnrichment) {
    return { checkedTargets: 0, fetched: 0, failed: 0 };
  }
  const maxFetches = Math.max(1, input.maxFetches ?? 12);
  const nowMs = input.nowMs ?? Date.now();
  const coordinator = input.coordinator ?? new TmdbEnrichmentCoordinator();

  const states = await repository.listAllTrackedSeasonStates();
  const titleKeys = new Map<string, { tmdbKind: TmdbEnrichmentKind; tmdbId: number }>();
  const targets: TmdbEnrichmentTarget[] = [];
  const seenTargets = new Set<string>();

  const addTarget = (t: TmdbEnrichmentTarget) => {
    if (!Number.isInteger(t.tmdbId) || t.tmdbId <= 0 || t.seasonNumber < 0) return;
    const key = tmdbEnrichmentCacheKey(t);
    if (seenTargets.has(key)) return;
    seenTargets.add(key);
    targets.push(t);
    titleKeys.set(`${t.tmdbKind}:${t.tmdbId}`, { tmdbKind: t.tmdbKind, tmdbId: t.tmdbId });
  };

  for (const st of states) {
    const tmdbKind = tmdbKindForMediaType(st.title.type);
    // Title-level enrichment first (movies + series)
    addTarget({ tmdbKind, tmdbId: st.title.tmdbId, seasonNumber: 0 });
    // Season-level enrichment for TV/anime seasons (episode names, stills, runtimes, season posters)
    if (tmdbKind === "tv" && st.season.seasonNumber > 0) {
      addTarget({ tmdbKind: "tv", tmdbId: st.title.tmdbId, seasonNumber: st.season.seasonNumber });
    }
  }

  if (targets.length === 0) {
    return { checkedTargets: 0, fetched: 0, failed: 0 };
  }

  const cachedRows = await repository.listTmdbEnrichments([...titleKeys.values()]);
  const cachedByKey = new Map<string, TmdbEnrichmentRecord>();
  for (const row of cachedRows) {
    cachedByKey.set(tmdbEnrichmentCacheKey(row), row);
  }

  // Prioritize completely missing records before refreshing stale ones.
  const missing: TmdbEnrichmentTarget[] = [];
  const stale: TmdbEnrichmentTarget[] = [];
  for (const target of targets) {
    const existing = cachedByKey.get(tmdbEnrichmentCacheKey(target));
    if (!existing) {
      missing.push(target);
    } else if (!isTmdbEnrichmentFresh(existing, nowMs)) {
      stale.push(target);
    }
  }

  const toWarm = [...missing, ...stale].slice(0, maxFetches);
  let fetched = 0;
  let failed = 0;

  for (const target of toWarm) {
    const before = cachedByKey.get(tmdbEnrichmentCacheKey(target));
    const after = await coordinator.ensureOne({
      repository,
      getProvider: input.getProvider,
      target,
      nowMs,
    });
    if (after && after.fetchedAt !== before?.fetchedAt) {
      fetched += 1;
    } else {
      failed += 1;
    }
  }

  return { checkedTargets: targets.length, fetched, failed };
}
