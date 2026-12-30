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
  TmdbEnrichmentMeta,
  TmdbEnrichmentRecord,
  TmdbSeasonEnrichment,
} from "./domain.js";
import type { WorkflowRepository } from "./repository.js";
import { normalizeRealEpisodeTitle } from "./season-sync.js";
import { todayInShanghai } from "./episode-airing.js";
import { normalizeGenreIds } from "./sync/genres.js";
import { TmdbHttpError, TmdbNotFoundError, type TmdbMetadataProvider } from "./tmdb-provider.js";

export const TMDB_MOVIE_ENRICHMENT_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (movies are effectively static)
export const TMDB_ENDED_TV_ENRICHMENT_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days (ended TV & completed seasons)
export const TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 72 hours (actively airing shows)
export const TMDB_SEASON_SETTLED_AIR_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days after last aired episode
export const TMDB_ENRICHMENT_ERROR_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const TMDB_ENRICHMENT_NOT_FOUND_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_ON_DEMAND_ENRICHMENT_TIMEOUT_MS = 2_500;
export const DEFAULT_WARM_PASS_BUDGET_MS = 15_000;
const MAX_COOLDOWN_ENTRIES = 2_000;
const AIRING_SEASON_TTL_MS = 2 * 60 * 60 * 1000;

export interface TmdbEnrichmentTarget {
  tmdbKind: TmdbEnrichmentKind;
  tmdbId: number;
  /** 0 for title-level details + credits; >= 1 for season details + per-episode metadata. */
  seasonNumber: number;
  /** Optional hint that a TV season is completed or its parent series has ended/canceled. */
  seasonSettled?: boolean;
  activeSchedule?: boolean;
}

export function tmdbKindForMediaType(mediaType: MediaType): TmdbEnrichmentKind {
  return mediaType === "movie" ? "movie" : "tv";
}

export function tmdbEnrichmentCacheKey(target: TmdbEnrichmentTarget): string {
  return `${target.tmdbKind}:${Math.trunc(target.tmdbId)}:${Math.trunc(target.seasonNumber)}`;
}

export function isTmdbSeriesStatusEnded(rawStatus: string | undefined): boolean {
  const status = (rawStatus ?? "").trim().toLowerCase();
  return status === "ended" || status === "canceled";
}

function isSeasonRecordActivelyAiring(record: TmdbEnrichmentRecord | TmdbEnrichmentMeta, nowMs: number): boolean {
  if (record.tmdbKind !== "tv" || record.seasonNumber <= 0) return false;
  if (!("seasonData" in record) || !record.seasonData) return false;
  const { episodes } = record.seasonData;
  if (episodes.length === 0) return false;
  for (const ep of episodes) {
    if (!ep.airDate) return true;
    const ms = Date.parse(ep.airDate);
    if (!Number.isFinite(ms)) return true;
    // Any future episode or episode aired within the last 30 days means the season is still active.
    if (ms > nowMs || nowMs - ms < TMDB_SEASON_SETTLED_AIR_AGE_MS) {
      return true;
    }
  }
  return false;
}

function isSeasonRecordSettled(record: TmdbEnrichmentRecord | TmdbEnrichmentMeta, nowMs: number): boolean {
  if (record.tmdbKind !== "tv" || record.seasonNumber <= 0) return false;
  if (!("seasonData" in record) || !record.seasonData) return false;
  const { episodes, airDate } = record.seasonData;
  if (episodes.length > 0) {
    return !isSeasonRecordActivelyAiring(record, nowMs);
  }
  if (airDate) {
    const ms = Date.parse(airDate);
    if (Number.isFinite(ms) && nowMs - ms >= 180 * 24 * 60 * 60 * 1000) {
      return true;
    }
  }
  return false;
}

export interface TmdbEnrichmentFreshnessOptions {
  /** True when the tracked season is completed or its parent series has ended/canceled.
   *  Never overrides concrete episode air-date evidence in `seasonData` that the season is still airing. */
  seasonSettled?: boolean;
  activeSchedule?: boolean;
}

/** True when a persisted enrichment record (or lightweight freshness projection) is still fresh under its TTL policy. */
export function isTmdbEnrichmentFresh(
  record: TmdbEnrichmentRecord | TmdbEnrichmentMeta,
  nowMs: number = Date.now(),
  options?: TmdbEnrichmentFreshnessOptions,
): boolean {
  const fetchedMs = Date.parse(record.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return false;
  const ageMs = nowMs - fetchedMs;
  if (ageMs < 0) return true;
  if (record.tmdbKind === "movie") {
    return ageMs < TMDB_MOVIE_ENRICHMENT_TTL_MS;
  }
  // The title's broadcast summary changes less frequently than season details.
  if (options?.activeSchedule) {
    if (ageMs >= (record.seasonNumber === 0 ? 86_400_000 : AIRING_SEASON_TTL_MS)) return false;
    if (record.seasonNumber === 0) {
      const checked = "titleData" in record ? record.titleData?.lastEpisodeToAir !== undefined
        : "broadcastChecked" in record && record.broadcastChecked;
      if (!checked) return false;
    }
  }
  if (record.seasonNumber === 0) {
    const rawStatus =
      "titleData" in record && record.titleData ? record.titleData.status : "status" in record ? record.status : undefined;
    const ttl = isTmdbSeriesStatusEnded(rawStatus) ? TMDB_ENDED_TV_ENRICHMENT_TTL_MS : TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS;
    return ageMs < ttl;
  }
  if (ageMs >= AIRING_SEASON_TTL_MS && "seasonData" in record && record.seasonData) {
    const today = Date.parse(todayInShanghai(new Date(nowMs)));
    if (record.seasonData.episodes.some(ep => ep.airDate && Math.abs(Date.parse(ep.airDate) - today) <= 14 * 86_400_000 &&
        (!ep.stillPath || !normalizeRealEpisodeTitle(ep.name, ep.episodeNumber)))) return false;
  }
  // Evaluate episode-air-date evidence relative to `fetchedMs` (NOT `nowMs`) so a snapshot
  // fetched while a season was actively airing cannot quietly self-promote to a 60-day TTL
  // without being refreshed first.
  const activelyAiring = isSeasonRecordActivelyAiring(record, fetchedMs);
  const settled = !activelyAiring && (Boolean(options?.seasonSettled) || isSeasonRecordSettled(record, fetchedMs));
  return ageMs < (settled ? TMDB_ENDED_TV_ENRICHMENT_TTL_MS : TMDB_ACTIVE_TV_ENRICHMENT_TTL_MS);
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

function withScheduleChanges(next: TmdbSeasonEnrichment, old: TmdbSeasonEnrichment | undefined, now: number): TmdbSeasonEnrichment {
  if (!old) return next;
  const dates = new Map(next.episodes.map(ep => [ep.episodeNumber, ep.airDate]));
  const prior = new Map(old.priorAirDates?.map(ep => [ep.episodeNumber, ep.airDate]));
  for (const ep of old.episodes) {
    if (ep.airDate && ep.airDate !== dates.get(ep.episodeNumber)) prior.set(ep.episodeNumber, ep.airDate);
  }
  const priorAirDates = [...prior].flatMap(([episodeNumber, airDate]) => {
    const dateMs = Date.parse(airDate);
    return dates.get(episodeNumber) !== airDate && dateMs >= now - 8 * 86_400_000 && dateMs <= now + 4 * 86_400_000
      ? [{ episodeNumber, airDate }] : [];
  });
  return priorAirDates.length ? { ...next, priorAirDates } : next;
}

export class TmdbEnrichmentCoordinator {
  constructor(private readonly ownerSignal?: AbortSignal) {}

  private readonly inFlight = new Map<string, Promise<TmdbEnrichmentRecord | null>>();
  private readonly cooldownUntil = new Map<string, number>();
  private rateLimitedUntil = 0;

  rateLimited(nowMs = Date.now()): boolean { return nowMs < this.rateLimitedUntil; }

  hasInFlight(target: TmdbEnrichmentTarget): boolean {
    return this.inFlight.has(tmdbEnrichmentCacheKey(target));
  }

  isInCooldown(target: TmdbEnrichmentTarget, nowMs: number = Date.now()): boolean {
    const key = tmdbEnrichmentCacheKey(target);
    const coolUntil = this.cooldownUntil.get(key);
    if (coolUntil === undefined) return false;
    if (nowMs < coolUntil) return true;
    this.cooldownUntil.delete(key);
    return false;
  }

  /** Defer a target for background warming (e.g. after a warm-pass timeout) without cancelling
   *  any shared in-flight request; if that request eventually succeeds it clears cooldown. */
  deferTarget(target: TmdbEnrichmentTarget, untilMs: number): void {
    this.setCooldown(tmdbEnrichmentCacheKey(target), untilMs);
  }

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
    requireGenreIds?: boolean;
    stopOnRateLimit?: boolean;
    signal?: AbortSignal;
  }): Promise<TmdbEnrichmentRecord | null> {
    const { repository, target } = input;
    if (this.ownerSignal?.aborted || !repository.getTmdbEnrichment || !repository.upsertTmdbEnrichment) {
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
    if (this.ownerSignal?.aborted) return null;
    // A pre-index cache hit may still have a long TTL but no numeric genre evidence.
    if (input.signal?.aborted || this.rateLimited(nowMs) || (existing && (input.requireGenreIds
      ? normalizeGenreIds(existing.titleData?.genreIds) !== undefined
      : isTmdbEnrichmentFresh(existing, nowMs, target)))) {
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

    const waitWithSignal = (promise: Promise<TmdbEnrichmentRecord | null>): Promise<TmdbEnrichmentRecord | null> => {
      const signal = input.signal;
      if (!signal) return promise;
      if (signal.aborted) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const onAbort = () => resolve(existing);
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
          (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
        );
      });
    };

    const running = this.inFlight.get(key);
    if (running) {
      return waitWithSignal(running);
    }

    // Keep the shared single-flight fetch decoupled from caller-local abort signals so a
    // backfill timeout never cancels or cools down a concurrent interactive request.
    // A caller may stop waiting without interrupting other readers. Unmounting
    // the partition, however, cancels the shared job and forbids publication.
    const requestOptions = this.ownerSignal || input.stopOnRateLimit ? {
      ...(this.ownerSignal ? { signal: this.ownerSignal } : {}),
      ...(input.stopOnRateLimit ? { stopOnRateLimit: true } : {}),
    } : undefined;
    const job = (async (): Promise<TmdbEnrichmentRecord | null> => {
      try {
        const provider = await input.getProvider();
        if (this.ownerSignal?.aborted) return null;
        if (!provider || this.rateLimited(input.nowMs)) return existing;
        const fetchedAt = new Date(input.nowMs ?? Date.now()).toISOString();
        let record: TmdbEnrichmentRecord;
        if (normalized.tmdbKind === "movie") {
          const titleData = requestOptions
            ? await provider.getMovieEnrichment(normalized.tmdbId, requestOptions)
            : await provider.getMovieEnrichment(normalized.tmdbId);
          record = {
            tmdbKind: "movie",
            tmdbId: normalized.tmdbId,
            seasonNumber: 0,
            titleData,
            fetchedAt,
          };
        } else if (normalized.seasonNumber === 0) {
          const titleData = requestOptions
            ? await provider.getTvEnrichment(normalized.tmdbId, requestOptions)
            : await provider.getTvEnrichment(normalized.tmdbId);
          record = {
            tmdbKind: "tv",
            tmdbId: normalized.tmdbId,
            seasonNumber: 0,
            // Distinguish a verified absence from an entry written by an older client.
            titleData: { ...titleData, lastEpisodeToAir: titleData.lastEpisodeToAir ?? null },
            fetchedAt,
          };
        } else {
          const seasonData = requestOptions
            ? await provider.getTvSeasonEnrichment(normalized.tmdbId, normalized.seasonNumber, requestOptions)
            : await provider.getTvSeasonEnrichment(normalized.tmdbId, normalized.seasonNumber);
          record = {
            tmdbKind: "tv",
            tmdbId: normalized.tmdbId,
            seasonNumber: normalized.seasonNumber,
            seasonData: withScheduleChanges(seasonData, existing?.seasonData, nowMs),
            fetchedAt,
          };
        }
        if (this.ownerSignal?.aborted) return null;
        if (record.titleData) {
          const genreIds = normalizeGenreIds(record.titleData.genreIds) ?? normalizeGenreIds(existing?.titleData?.genreIds);
          if (genreIds) record.titleData = { ...record.titleData, genreIds };
          else if (input.requireGenreIds) {
            this.setCooldown(key, (input.nowMs ?? Date.now()) + TMDB_ENRICHMENT_ERROR_COOLDOWN_MS);
            return existing;
          }
        }
        await repository.upsertTmdbEnrichment!(record);
        if (this.ownerSignal?.aborted) return null;
        this.cooldownUntil.delete(key);
        return record;
      } catch (err) {
        if (this.ownerSignal?.aborted) return null;
        if (err instanceof Error && err.name === "AbortError") {
          return existing;
        }
        const currentNow = input.nowMs ?? Date.now();
        if (err instanceof TmdbHttpError && err.status === 429) {
          const header = err.retryAfter?.trim() ?? "";
          const until = /^\d+$/.test(header) ? currentNow + Number(header) * 1000 : Date.parse(header);
          this.rateLimitedUntil = Math.max(this.rateLimitedUntil,
            Number.isFinite(until) && until > currentNow ? until : currentNow + TMDB_ENRICHMENT_ERROR_COOLDOWN_MS);
        }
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
    return waitWithSignal(job);
  }

  /** Warm a small set of targets within a tight wall-clock budget (for interactive Emby opens).
   *  Never throws; if TMDB exceeds `timeoutMs`, returns immediately while letting in-flight
   *  fetches finish populating the DB cache for subsequent requests.
   *  Resolves to `true` when at least one requested target still has active in-flight work. */
  async ensureTargetsWithinBudget(input: {
    repository: WorkflowRepository;
    getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
    targets: readonly TmdbEnrichmentTarget[];
    timeoutMs?: number;
    nowMs?: number;
  }): Promise<boolean> {
    if (input.targets.length === 0) return false;
    const deduped = new Map<string, TmdbEnrichmentTarget>();
    for (const target of input.targets) {
      deduped.set(tmdbEnrichmentCacheKey(target), target);
    }
    const targetList = [...deduped.values()];
    const work = Promise.allSettled(
      targetList.map((target) =>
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
      return targetList.some((target) => this.hasInFlight(target));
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
    return targetList.some((target) => this.hasInFlight(target));
  }
}

/** Host-only, opportunistic light index. Never saves a run or an entire title snapshot.
 * Cached IDs win even when stale; names from a pre-index row cannot prove membership. */
export async function backfillTrackedTitleGenres(input: {
  repository: WorkflowRepository;
  accountId: string;
  coordinator: TmdbEnrichmentCoordinator;
  getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
  signal?: AbortSignal;
  budgetMs?: number;
  nowMs?: number;
}): Promise<{ filled: number; attempted: number; hasMore: boolean }> {
  const { repository, coordinator, accountId } = input;
  const result = { filled: 0, attempted: 0, hasMore: false };
  if (!accountId || !repository.listTitlesMissingGenreIndex ||
      !repository.compareAndSetTitleGenres || input.signal?.aborted || coordinator.rateLimited(input.nowMs)) return result;
  const controller = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const budget = Math.min(DEFAULT_WARM_PASS_BUDGET_MS, input.budgetMs ?? DEFAULT_WARM_PASS_BUDGET_MS);
  if (budget <= 0) return result;
  const deadline = Date.now() + budget;
  const expired = () => signal.aborted || Date.now() >= deadline;
  const run = async () => {
    const targets = (await repository.listTitlesMissingGenreIndex!(accountId))
      .filter(t => Number.isSafeInteger(t.tmdbId) && t.tmdbId > 0 && ["movie", "tv", "anime"].includes(t.type))
      .map(title => ({ title, tmdbKind: tmdbKindForMediaType(title.type), tmdbId: title.tmdbId, seasonNumber: 0 }));
    if (!targets.length) return;
    if (expired()) {
      result.hasMore = true;
      return;
    }
    const meta = await repository.listTmdbEnrichmentMeta?.(targets) ?? [];
    const cached = new Map<string, number[]>();
    for (const row of meta) {
      const ids = normalizeGenreIds(row.genreIds);
      if (row.seasonNumber === 0 && ids) cached.set(tmdbEnrichmentCacheKey(row), ids);
    }
    const hit = (t: TmdbEnrichmentTarget) => cached.has(tmdbEnrichmentCacheKey(t));
    const queue = targets.filter(t => hit(t) || !coordinator.isInCooldown(t, input.nowMs))
      .sort((a, b) => Number(hit(b)) - Number(hit(a)));
    const batch = queue.slice(0, 16);
    const unattempted = new Set(queue);
    let providerMissing = false;
    let pending: ReturnType<typeof input.getProvider> | undefined;
    const getProvider = () => pending ??= input.getProvider();
    const worker = async () => {
      while (!expired()) {
        const target = batch.shift();
        if (!target) break;
        if (coordinator.rateLimited(input.nowMs)) return;
        let genres = cached.get(tmdbEnrichmentCacheKey(target));
        if (!genres) {
          if (providerMissing) continue;
          if (!await getProvider()) {
            providerMissing = true;
            continue;
          }
        }
        unattempted.delete(target);
        result.attempted++;
        if (!genres) {
          const record = await coordinator.ensureOne({ repository, getProvider, target, requireGenreIds: true, stopOnRateLimit: true, signal,
            ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}) });
          genres = normalizeGenreIds(record?.titleData?.genreIds);
        }
        if (expired() || coordinator.rateLimited(input.nowMs)) return;
        if (genres && await repository.compareAndSetTitleGenres!({ ...target.title, accountId, genres })) result.filled++;
      }
    };
    await Promise.all([worker(), worker()]);
    result.hasMore = [...unattempted].some(t => hit(t) || (!providerMissing && !coordinator.isInCooldown(t, input.nowMs)));
  };
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    await Promise.race([run(), new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Progressive background warmer: scans tracked seasons across accounts, checks freshness
 *  via the lightweight metadata projection (zero full JSON deserialization), skips targets in
 *  negative cooldown, and warms up to `maxFetches` targets within an overall wall-clock budget. */
export async function warmLibraryTmdbEnrichment(input: {
  repository: WorkflowRepository;
  getProvider: () => Promise<TmdbEnrichmentProviderLike | null>;
  coordinator?: TmdbEnrichmentCoordinator;
  maxFetches?: number;
  budgetMs?: number;
  nowMs?: number;
}): Promise<{ checkedTargets: number; fetched: number; failed: number; hasMore: boolean }> {
  const { repository } = input;
  if (
    (!repository.listTmdbEnrichmentMeta && !repository.listTmdbEnrichments) ||
    !repository.getTmdbEnrichment ||
    !repository.upsertTmdbEnrichment
  ) {
    return { checkedTargets: 0, fetched: 0, failed: 0, hasMore: false };
  }
  const maxFetches = Math.max(1, input.maxFetches ?? 6);
  const nowMs = input.nowMs ?? Date.now();
  const budgetMs = input.budgetMs ?? DEFAULT_WARM_PASS_BUDGET_MS;
  const deadlineMs = Date.now() + budgetMs;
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

  // Track whether every tracked copy of a TV season is already marked completed so
  // finished seasons share the 60-day TTL instead of re-fetching every 72 hours.
  const activeSchedules = new Set<string>();
  const seasonHasActiveState = new Set<string>();
  const seasonHasAnyState = new Set<string>();
  for (const st of states) {
    const tmdbKind = tmdbKindForMediaType(st.title.type);
    addTarget({ tmdbKind, tmdbId: st.title.tmdbId, seasonNumber: 0 });
    if (tmdbKind === "tv" && st.season.seasonNumber > 0) {
      const seasonTarget: TmdbEnrichmentTarget = {
        tmdbKind: "tv",
        tmdbId: st.title.tmdbId,
        seasonNumber: st.season.seasonNumber,
      };
      addTarget(seasonTarget);
      const sKey = tmdbEnrichmentCacheKey(seasonTarget);
      seasonHasAnyState.add(sKey);
      if (st.season.status === "active" && st.season.latestAiredEpisode < st.season.totalEpisodes) {
        activeSchedules.add(sKey);
        activeSchedules.add(`tv:${st.title.tmdbId}:0`);
      }
      if (st.season.status !== "completed") {
        seasonHasActiveState.add(sKey);
      }
    }
  }

  if (targets.length === 0) {
    return { checkedTargets: 0, fetched: 0, failed: 0, hasMore: false };
  }

  // Use lightweight freshness-only projection when available so warm ticks never deserialize full credits/overviews.
  const cachedByKey = new Map<string, TmdbEnrichmentMeta>();
  if (repository.listTmdbEnrichmentMeta) {
    const metas = await repository.listTmdbEnrichmentMeta([...titleKeys.values()]);
    for (const meta of metas) {
      cachedByKey.set(tmdbEnrichmentCacheKey(meta), meta);
    }
  } else if (repository.listTmdbEnrichments) {
    const rows = await repository.listTmdbEnrichments([...titleKeys.values()]);
    for (const row of rows) {
      cachedByKey.set(tmdbEnrichmentCacheKey(row), {
        tmdbKind: row.tmdbKind,
        tmdbId: row.tmdbId,
        seasonNumber: row.seasonNumber,
        ...(row.titleData?.lastEpisodeToAir !== undefined ? { broadcastChecked: true } : {}),
        ...(row.titleData?.status ? { status: row.titleData.status } : {}),
        fetchedAt: row.fetchedAt,
      });
    }
  }

  // Prioritize completely missing records before refreshing stale ones; skip entries in negative cooldown.
  const missing: TmdbEnrichmentTarget[] = [];
  const stale: TmdbEnrichmentTarget[] = [];
  for (const target of targets) {
    if (coordinator.isInCooldown(target, nowMs)) continue;
    const key = tmdbEnrichmentCacheKey(target);
    const existing = cachedByKey.get(key);
    let seasonSettled = false;
    if (target.tmdbKind === "tv" && target.seasonNumber > 0) {
      const parentMeta = cachedByKey.get(`tv:${Math.trunc(target.tmdbId)}:0`);
      const parentEnded = isTmdbSeriesStatusEnded(parentMeta?.status);
      const allTrackedCompleted = seasonHasAnyState.has(key) && !seasonHasActiveState.has(key);
      seasonSettled = parentEnded || allTrackedCompleted;
    }
    const targetWithHint: TmdbEnrichmentTarget = seasonSettled ? { ...target, seasonSettled: true } :
      activeSchedules.has(key) && !isTmdbSeriesStatusEnded(existing?.status) ? { ...target, activeSchedule: true } : target;
    if (!existing) {
      missing.push(targetWithHint);
    } else if (target.tmdbKind === "tv" && target.seasonNumber > 0) {
      const ageMs = nowMs - Date.parse(existing.fetchedAt);
      const inSeasonTtlBand =
        Number.isFinite(ageMs) &&
        !targetWithHint.activeSchedule && ageMs >= AIRING_SEASON_TTL_MS &&
        ageMs < TMDB_ENDED_TV_ENRICHMENT_TTL_MS;
      if (inSeasonTtlBand) {
        // Reconcile against full seasonData episode dates before queuing so the warm pass
        // and ensureOne always agree (neither skipping an actively airing season nor burning
        // a maxFetches slot on an already-settled season).
        const fullRecord = await repository.getTmdbEnrichment(target).catch(() => null);
        if (!fullRecord || !isTmdbEnrichmentFresh(fullRecord, nowMs, targetWithHint)) {
          stale.push(targetWithHint);
        }
      } else if (!isTmdbEnrichmentFresh(existing, nowMs, targetWithHint)) {
        stale.push(targetWithHint);
      }
    } else if (!isTmdbEnrichmentFresh(existing, nowMs, targetWithHint)) {
      stale.push(targetWithHint);
    }
  }

  const eligible = [...missing, ...stale];
  const toWarm = eligible.slice(0, maxFetches);
  let fetched = 0;
  let failed = 0;
  let attempted = 0;

  for (const target of toWarm) {
    const remainingMs = budgetMs > 0 ? deadlineMs - Date.now() : 0;
    if (coordinator.rateLimited(nowMs) || (budgetMs > 0 && remainingMs <= 0)) {
      break;
    }
    attempted += 1;
    const before = cachedByKey.get(tmdbEnrichmentCacheKey(target));
    const singleJob = coordinator.ensureOne({
      repository,
      getProvider: input.getProvider,
      target,
      nowMs,
      stopOnRateLimit: true,
    });
    let after: TmdbEnrichmentRecord | null = null;
    let timedOut = false;
    if (budgetMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const outcome = await Promise.race([
          singleJob.then((record) => ({ timedOut: false as const, record })),
          new Promise<{ timedOut: true; record: null }>((resolve) => {
            timer = setTimeout(() => resolve({ timedOut: true, record: null }), Math.max(1, remainingMs));
          }),
        ]);
        timedOut = outcome.timedOut;
        after = outcome.record;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } else {
      after = await singleJob;
    }
    if (timedOut) {
      // Defer the hung target so the next warm pass moves past it to healthy titles instead of
      // re-joining the same stalled promise indefinitely.
      coordinator.deferTarget(target, Math.max(nowMs, Date.now()) + TMDB_ENRICHMENT_ERROR_COOLDOWN_MS);
      failed += 1;
      break;
    }
    if (after && after.fetchedAt !== before?.fetchedAt) {
      fetched += 1;
    } else {
      failed += 1;
    }
  }

  const hasMore = eligible.length > attempted;
  return { checkedTargets: targets.length, fetched, failed, hasMore };
}
