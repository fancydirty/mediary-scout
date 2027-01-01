import { airedThrough } from "./season-sync.js";
import { airDateParts, isEpisodeAired, todayInShanghai } from "./episode-airing.js";
import {
  episodeCode,
  type AcquisitionSeasonScope,
  type LatestAiredSource,
  type MediaTitle,
  type MediaType,
  type SeasonBroadcastStatus,
  type TmdbEnrichedPerson,
  type TmdbEpisodeEnrichment,
  type TmdbPersonDetail,
  type TmdbPersonKnownWork,
  type TmdbSeasonEnrichment,
  type TmdbTitleEnrichment,
  type TrackedSeason,
} from "./domain.js";
import type { MetadataProvider } from "./ports.js";
import { classifyMediaType } from "./media-classification.js";
import { MAX_TITLE_GENRES, normalizeGenreIds } from "./sync/genres.js";
import type { MediaSearchCandidate, MediaSearchProvider } from "./search-view.js";

/** Refine a TV details record into tv/anime by genre + origin. */
function tvMediaType(details: TmdbTvDetails): MediaType {
  return classifyMediaType({
    baseType: "tv",
    genreIds: details.genres ?? [],
    originCountries: details.origin_country,
  });
}

export interface TmdbFetchInit {
  method: "GET";
  headers: Record<string, string>;
  /** Per-hop timeout the access chain picked for this access (direct = fail-fast,
   *  proxy = patient). defaultFetchJson honors it; injected fetchJson may ignore. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type TmdbFetchJson = (url: string, init: TmdbFetchInit) => Promise<unknown>;

export class TmdbHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number, readonly retryAfter: string | null = null) {
    super(message);
    this.name = "TmdbHttpError";
    this.status = status;
  }
}

export class TmdbNotFoundError extends TmdbHttpError {
  constructor(message: string) {
    super(message, 404);
    this.name = "TmdbNotFoundError";
  }
}

export const TMDB_DIRECT_BASE_URL = "https://api.themoviedb.org/3";

/** One way to reach TMDB: a base URL and an optional bearer token. The proxy
 *  access omits the token (the Worker injects the author's key server-side). */
export interface TmdbAccess {
  baseURL: string;
  readToken?: string;
}

function normalizeAccess(access: TmdbAccess): TmdbAccess {
  const baseURL = access.baseURL.replace(/\/+$/, "");
  return access.readToken === undefined ? { baseURL } : { baseURL, readToken: access.readToken };
}

/** Try each access in order; first success wins, all-fail throws. This is the
 *  one chokepoint where user-key → proxy fallback lives.
 *
 *  `deadAccesses` (shared across a provider's lifetime) memoizes which accesses
 *  have already failed so later calls skip them instead of re-paying the cost.
 *  Without it, a user TMDB token whose direct api.themoviedb.org hop is blocked
 *  makes EVERY call (a search fires ~11) re-time-out on that hop before falling
 *  back — the cumulative stall shows as "A server error occurred" (issue #68).
 *  Keyed by baseURL + token (accessKey), so two accesses sharing a host but
 *  carrying different tokens (user key, then env token) are tracked independently
 *  — a failing user key must not skip a still-working env-token access. When every
 *  access is already marked dead the set is left untouched and all are retried
 *  (the prior failures may have been transient) rather than throwing blind. */
export interface TmdbEnrichmentRequestOptions {
  signal?: AbortSignal;
  /** Stop immediately on the first HTTP 429 so background maintenance preserves Retry-After. */
  stopOnRateLimit?: boolean;
}

async function fetchViaAccessChain(
  accesses: TmdbAccess[],
  path: string,
  query: Record<string, string>,
  fetchJson: TmdbFetchJson,
  deadAccesses?: Set<string>,
  options?: TmdbEnrichmentRequestOptions,
): Promise<unknown> {
  const signal = options?.signal;
  const stopOnRateLimit = options?.stopOnRateLimit === true;
  let lastError: unknown = new Error("no TMDB access configured");
  let sawTimeout = false;
  let allErrorsWereNotFound = accesses.length > 0;
  // NUL sentinel for a token-less access (undefined) so it never collides with a
  // real (even empty-string) token on the same host — the function treats those
  // distinctly when setting Authorization, and the dead key must too.
  const accessKey = (a: TmdbAccess) => `${a.baseURL}\n${a.readToken === undefined ? "\u0000" : a.readToken}`;
  const isTimeout = (error: unknown): boolean =>
    (error instanceof Error && error.name === "TimeoutError") || /timeout/i.test(String(error));
  const tryOnce = async (list: TmdbAccess[]): Promise<{ ok: true; value: unknown } | { ok: false }> => {
    for (const access of list) {
      signal?.throwIfAborted();
      const url = `${access.baseURL}/${path}?${new URLSearchParams(query).toString()}`;
      const headers: Record<string, string> = { "Content-Type": "application/json;charset=utf-8" };
      if (access.readToken !== undefined) {
        headers.Authorization = `Bearer ${access.readToken}`;
      }
      // Per-hop timeout: the DIRECT api.themoviedb.org hop keeps the fail-fast
      // budget (a GFW-blackholed connection must not stall the chain — #68/#69);
      // any OTHER hop is a proxy we chose on purpose (CF Worker / self-hosted),
      // whose round-trip from a China router measures ~2.4s baseline — live
      // stress-testing (2026-07-02) showed jitter breaching 4.5s and crashing
      // the search page / acquire action, so the proxy gets a patient budget.
      const timeoutMs = access.baseURL.includes("api.themoviedb.org")
        ? TMDB_DIRECT_TIMEOUT_MS
        : TMDB_PROXY_TIMEOUT_MS;
      try {
        const value = await fetchJson(url, { method: "GET", headers, timeoutMs, ...(signal ? { signal } : {}) });
        // Self-heal: a hop that answers is not dead — clear any stale mark so
        // later calls go straight through instead of relying on the all-dead
        // retry fallback.
        deadAccesses?.delete(accessKey(access));
        return { ok: true, value };
      } catch (error) {
        signal?.throwIfAborted();
        // Background maintenance must respect rate limits even on a multi-hop chain.
        if (stopOnRateLimit && error instanceof TmdbHttpError && error.status === 429) throw error;
        lastError = error;
        const notFound = error instanceof TmdbHttpError && error.status === 404;
        if (!notFound) {
          allErrorsWereNotFound = false;
        }
        if (isTimeout(error)) {
          sawTimeout = true;
        }
        // A 404 is this resource's answer, not a dead hop — the access responded.
        if (!notFound) {
          deadAccesses?.add(accessKey(access));
        }
      }
    }
    return { ok: false };
  };
  const live = deadAccesses ? accesses.filter((a) => !deadAccesses.has(accessKey(a))) : accesses;
  const candidates = live.length > 0 ? live : accesses;
  const first = await tryOnce(candidates);
  if (first.ok) {
    return first.value;
  }
  // A timeout is the transient failure mode (network jitter, Worker cold start)
  // — give the FULL chain exactly one more pass before surfacing an error to
  // the page/action. Non-timeout failures (401/404/parse) are deterministic;
  // retrying them only adds latency.
  if (sawTimeout) {
    const second = await tryOnce(accesses);
    if (second.ok) {
      return second.value;
    }
  }
  if (allErrorsWereNotFound) {
    throw new TmdbNotFoundError(`All ${candidates.length} TMDB access(es) returned HTTP 404`);
  }
  if (lastError instanceof TmdbHttpError && lastError.status === 429) throw lastError;
  throw new Error(`All ${candidates.length} TMDB access(es) failed: ${String(lastError)}`);
}

/** Build the access list from either the new `accesses` or the legacy single
 *  `{readToken, baseURL}` options shape. */
function resolveAccesses(options: {
  accesses?: TmdbAccess[];
  readToken?: string;
  baseURL?: string;
}): TmdbAccess[] {
  if (options.accesses && options.accesses.length > 0) {
    return options.accesses.map(normalizeAccess);
  }
  if (options.readToken !== undefined) {
    return [normalizeAccess({ baseURL: options.baseURL ?? TMDB_DIRECT_BASE_URL, readToken: options.readToken })];
  }
  throw new Error("TmdbMetadataProvider requires `accesses` or `readToken`");
}

export interface TmdbMetadataProviderOptions {
  readToken?: string;
  accesses?: TmdbAccess[];
  baseURL?: string;
  language?: string;
  fetchJson?: TmdbFetchJson;
}

export interface TmdbSearchProviderOptions extends TmdbMetadataProviderOptions {
  maxResults?: number;
  tvDetailsLimit?: number;
}

export interface TvTrackingTargetInput {
  tmdbId: number;
  mediaType: Extract<MediaType, "tv">;
  seasonNumber: number;
  qualityPreference: string;
  storageDirectoryId?: string;
  metadataProvider: TmdbMetadataProvider;
  now?: Date;
  includeAirDates?: boolean;
}

export interface PreparedTrackingTarget {
  airDates?: ReadonlyMap<number, string>;
  episodeTitles?: ReadonlyMap<number, string>;
  title: MediaTitle;
  season: TrackedSeason;
  keyword: string;
}

interface TmdbEpisodePointer {
  season_number?: number;
  episode_number?: number;
  air_date?: string;
  episode_type?: string;
}

interface TmdbTvDetails {
  id: number;
  name: string;
  original_name: string;
  first_air_date: string;
  number_of_episodes: number;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  status: string;
  number_of_seasons: number;
  last_episode_to_air?: TmdbEpisodePointer | null;
  next_episode_to_air?: TmdbEpisodePointer | null;
  seasons?: Array<{
    season_number?: number;
    episode_count?: number;
  }>;
  genres: number[] | undefined;
  origin_country: string[];
}

interface TmdbSeasonDetails {
  season_number: number;
  episodes?: Array<{
    episode_number?: number;
    name?: string;
    air_date?: string | null;
  }>;
}

const TMDB_EPISODE_GROUP_TYPE_TV = 6;

interface TmdbEpisodeGroupSummary {
  id: string;
  type?: number;
}

interface TmdbEpisodeGroupEpisode {
  order?: number;
  air_date?: string | null;
  season_number?: number;
  episode_number?: number;
  show_id?: number;
}

interface TmdbEpisodeGroupSubgroup {
  name: string;
  order?: number;
  episodes: TmdbEpisodeGroupEpisode[];
}

interface TmdbEpisodeGroupDetails {
  type?: number;
  groups: TmdbEpisodeGroupSubgroup[];
}

interface TmdbMovieDetails {
  id: number;
  title: string;
  original_title: string;
  release_date: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  genres: number[] | undefined;
  origin_country: string[];
}

export class TmdbMetadataProvider implements MetadataProvider {
  private readonly accesses: TmdbAccess[];
  private readonly language: string;
  private readonly fetchJson: TmdbFetchJson;
  /** Per-instance memo of accesses that already failed (issue #68): skip them on
   *  later calls so a blocked direct hop isn't re-probed once per TMDB request. */
  private readonly deadAccesses = new Set<string>();

  constructor(options: TmdbMetadataProviderOptions) {
    this.accesses = resolveAccesses(options);
    this.language = options.language ?? "zh-CN";
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
  }

  async getTvDetails(tmdbId: number): Promise<TmdbTvDetails> {
    return parseTvDetails(
      await this.get(`tv/${tmdbId}`, {
        language: this.language,
      }),
    );
  }

  async getTvSeason(tmdbId: number, seasonNumber: number): Promise<TmdbSeasonDetails> {
    return parseSeasonDetails(
      await this.get(`tv/${tmdbId}/season/${seasonNumber}`, {
        language: this.language,
      }),
    );
  }

  async getTvEpisodeGroups(tmdbId: number): Promise<TmdbEpisodeGroupSummary[]> {
    return parseEpisodeGroupSummaries(
      await this.get(`tv/${tmdbId}/episode_groups`, {
        language: this.language,
      }),
    );
  }

  async getTvEpisodeGroup(groupId: string): Promise<TmdbEpisodeGroupDetails> {
    return parseEpisodeGroupDetails(
      await this.get(`tv/episode_group/${encodeURIComponent(groupId)}`, {
        language: this.language,
      }),
    );
  }

  async getSeasonEpisodeAliases(tmdbId: number): Promise<Map<string, string>> {
    if (!isPositiveSafeInt(tmdbId)) {
      return new Map();
    }
    const summaries = await this.getTvEpisodeGroups(tmdbId);
    const tvSeasonGroups = summaries.filter((group) => group.type === TMDB_EPISODE_GROUP_TYPE_TV);
    if (tvSeasonGroups.length !== 1) {
      return new Map();
    }
    const details = await this.getTvEpisodeGroup(tvSeasonGroups[0]!.id);
    return buildSeasonEpisodeAliases(tmdbId, details);
  }

  async getMovieDetails(tmdbId: number, options?: TmdbEnrichmentRequestOptions): Promise<TmdbMovieDetails> {
    return parseMovieDetails(await this.get(`movie/${tmdbId}`, { language: this.language }, options));
  }

  async getExternalIds(mediaType: "movie" | "tv", tmdbId: number): Promise<{ imdbId: string | null }> {
    const raw = await this.get(`${mediaType}/${tmdbId}/external_ids`, {});
    const imdbId = isRecord(raw) ? raw["imdb_id"] : null;
    return { imdbId: typeof imdbId === "string" && /^tt[0-9]{7,12}$/.test(imdbId) ? imdbId : null };
  }

  async getMovieEnrichment(tmdbId: number, options?: TmdbEnrichmentRequestOptions): Promise<TmdbTitleEnrichment> {
    const raw = await this.get(`movie/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits",
    }, options);
    return parseTitleEnrichment(raw, "movie", tmdbId);
  }

  async getTvEnrichment(tmdbId: number, options?: TmdbEnrichmentRequestOptions): Promise<TmdbTitleEnrichment> {
    const raw = await this.get(`tv/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits",
    }, options);
    return parseTitleEnrichment(raw, "tv", tmdbId);
  }

  async getTvSeasonEnrichment(
    tmdbId: number,
    seasonNumber: number,
    options?: TmdbEnrichmentRequestOptions,
  ): Promise<TmdbSeasonEnrichment> {
    const raw = await this.get(`tv/${tmdbId}/season/${seasonNumber}`, {
      language: this.language,
    }, options);
    return parseSeasonEnrichment(raw, seasonNumber);
  }

  async getPersonDetails(
    personId: number,
    options?: TmdbEnrichmentRequestOptions,
  ): Promise<TmdbPersonDetail> {
    const raw = await this.get(`person/${personId}`, {
      language: this.language,
      append_to_response: "combined_credits",
    }, options);
    return parsePersonDetail(raw, personId);
  }

  private async get(
    path: string,
    query: Record<string, string>,
    options?: TmdbEnrichmentRequestOptions,
  ): Promise<unknown> {
    return fetchViaAccessChain(this.accesses, path, query, this.fetchJson, this.deadAccesses, options);
  }
}

export class TmdbSearchProvider implements MediaSearchProvider {
  private readonly accesses: TmdbAccess[];
  private readonly language: string;
  private readonly fetchJson: TmdbFetchJson;
  /** Per-instance memo of accesses that already failed (issue #68): skip them on
   *  later calls so a blocked direct hop isn't re-probed once per TMDB request. */
  private readonly deadAccesses = new Set<string>();
  private readonly maxResults: number;
  private readonly tvDetailsLimit: number;

  constructor(options: TmdbSearchProviderOptions) {
    this.accesses = resolveAccesses(options);
    this.language = options.language ?? "zh-CN";
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.maxResults = options.maxResults ?? 10;
    this.tvDetailsLimit = options.tvDetailsLimit ?? this.maxResults;
  }

  async searchMedia(input: { query: string }): Promise<MediaSearchCandidate[]> {
    const query = normalizeTitle(input.query);
    if (!query) {
      return [];
    }

    const response = await this.get("search/multi", {
      query,
      include_adult: "false",
      language: this.language,
      page: "1",
    });
    const results = parseSearchResults(response).slice(0, this.maxResults);
    const candidates: MediaSearchCandidate[] = [];
    let tvDetailsRequests = 0;

    for (const result of results) {
      if (result.media_type === "movie") {
        candidates.push(movieSearchCandidate(result));
      }

      if (result.media_type === "tv") {
        const details =
          tvDetailsRequests < this.tvDetailsLimit ? await this.getTvDetails(result.id) : null;
        tvDetailsRequests += details ? 1 : 0;
        candidates.push(tvSearchCandidate(result, details));
      }
    }

    return candidates;
  }

  private async getTvDetails(tmdbId: number): Promise<TmdbTvDetails> {
    return parseTvDetails(
      await this.get(`tv/${tmdbId}`, {
        language: this.language,
      }),
    );
  }

  private async get(path: string, query: Record<string, string>): Promise<unknown> {
    return fetchViaAccessChain(this.accesses, path, query, this.fetchJson, this.deadAccesses);
  }
}

export function createTmdbMetadataProvider(
  accesses: TmdbAccess[],
  opts: { language?: string; fetchJson?: TmdbFetchJson } = {},
): TmdbMetadataProvider {
  return new TmdbMetadataProvider({ accesses, ...opts });
}

export function createTmdbSearchProvider(
  accesses: TmdbAccess[],
  opts: { language?: string; fetchJson?: TmdbFetchJson; maxResults?: number; tvDetailsLimit?: number } = {},
): TmdbSearchProvider {
  return new TmdbSearchProvider({ accesses, ...opts });
}

/** Fetch an arbitrary TMDB list path (e.g. trending/discover) through the same
 *  user-key → proxy access chain every provider uses — the single chokepoint for
 *  fallback + timeout + dead-access memoization. Returns the raw parsed body
 *  (typically `{ results: [...] }`); callers map it. Lives here (not in apps/web)
 *  because defaultFetchJson is module-private and the fallback logic must not be
 *  duplicated. */
export async function fetchTmdbList(
  accesses: TmdbAccess[],
  path: string,
  query: Record<string, string> = {},
  opts: { fetchJson?: TmdbFetchJson } = {},
): Promise<unknown> {
  return fetchViaAccessChain(accesses, path, query, opts.fetchJson ?? defaultFetchJson);
}

export function createTmdbMetadataProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TmdbMetadataProvider {
  const readToken = env.TMDB_READ_TOKEN;
  if (!readToken) {
    throw new Error("TMDB_READ_TOKEN is required to create TmdbMetadataProvider");
  }
  return new TmdbMetadataProvider({ readToken });
}

export function createTmdbSearchProviderFromEnv(env: NodeJS.ProcessEnv = process.env): TmdbSearchProvider {
  const readToken = env.TMDB_READ_TOKEN;
  if (!readToken) {
    throw new Error("TMDB_READ_TOKEN is required to create TmdbSearchProvider");
  }
  return new TmdbSearchProvider({ readToken });
}

export function tmdbSeriesBroadcastStatus(rawStatus: string | undefined): SeasonBroadcastStatus | undefined {
  const status = (rawStatus ?? "").trim().toLowerCase();
  if (status === "ended" || status === "canceled" || status === "cancelled") return "ended";
  if (["returning series", "in production", "planned", "pilot"].includes(status)) return "ongoing";
  return undefined;
}

/** TMDB can add episodes one by one. A count is not a finale. A real next
 * episode of this season takes precedence over an announced later season,
 * but never invents an episode, an air date, or a gap in the schedule. */
function broadcastEvidence(details: TmdbTvDetails, season: AcquisitionSeasonScope, today: string):
  Pick<AcquisitionSeasonScope, "broadcastStatus"> {
  const { seasonNumber: n, latestAiredEpisode, totalEpisodes } = season;
  if (n < 1) return {};
  const next = details.next_episode_to_air;
  const last = details.last_episode_to_air;
  const lastHasAired = isEpisodeAired(last?.air_date, today, false);
  const series = tmdbSeriesBroadcastStatus(details.status);
  if (series === "ended" ||
      (lastHasAired && isPositiveSafeInt(last?.season_number) && last.season_number > n && isPositiveSafeInt(last.episode_number))) {
    return { broadcastStatus: "ended" };
  }
  const nextSeason = next?.season_number ?? 0;
  const nextEpisode = next?.episode_number ?? 0;
  const upcoming = next && isPositiveSafeInt(nextSeason) && isPositiveSafeInt(nextEpisode) &&
    next.air_date && airDateParts(next.air_date) && next.air_date >= today;
  if (upcoming && nextSeason === n && nextEpisode > latestAiredEpisode) {
    return { broadcastStatus: "ongoing" };
  }
  const later = details.seasons?.filter(s => isPositiveSafeInt(s.season_number) && s.season_number > n) ?? [];
  const hasSuccessor = later.some(s => isPositiveSafeInt(s.episode_count)) ||
    (!later.length && isPositiveSafeInt(details.number_of_seasons) && details.number_of_seasons > n) ||
    (upcoming && nextSeason > n);
  const finale = last?.season_number === n && last.episode_number === totalEpisodes &&
    last.episode_type === "finale" && lastHasAired;
  if (hasSuccessor || finale) return { broadcastStatus: "ended" };
  return series ? { broadcastStatus: series } : {};
}

export async function prepareTrackingTarget(input: TvTrackingTargetInput): Promise<PreparedTrackingTarget> {
  const [detailsResult, seasonResult] = await Promise.allSettled([
    input.metadataProvider.getTvDetails(input.tmdbId),
    input.metadataProvider.getTvSeason(input.tmdbId, input.seasonNumber),
  ]);
  if (detailsResult.status === "rejected") {
    throw detailsResult.reason;
  }
  const details = detailsResult.value;
  let seasonDetails: TmdbSeasonDetails;
  if (seasonResult.status === "fulfilled") {
    seasonDetails = seasonResult.value;
  } else if (
    seasonResult.reason instanceof TmdbNotFoundError &&
    !(details.seasons ?? []).some((season) => season.season_number === input.seasonNumber)
  ) {
    seasonDetails = await seasonFromEpisodeGroupFallback({
      metadataProvider: input.metadataProvider,
      tmdbId: input.tmdbId,
      seasonNumber: input.seasonNumber,
      originalError: seasonResult.reason,
    });
  } else {
    throw seasonResult.reason;
  }
  const titleId = `tmdb_tv_${details.id}`;
  const title = normalizeTitle(details.name);
  let totalEpisodes = totalEpisodesForSeason(details, seasonDetails, input.seasonNumber);
  const last = details.last_episode_to_air;
  const cursor = last?.season_number === input.seasonNumber ? last.episode_number ?? 0 : 0;
  const airDates = new Map<number, string>();
  const episodeTitles = new Map<number, string>();
  for (const ep of seasonDetails.episodes ?? []) {
    const n = ep.episode_number;
    if (!n || !Number.isSafeInteger(n) || n < 1 || n > 50_000) continue;
    if (input.includeAirDates && ep.name) episodeTitles.set(n, ep.name);
    // A season row and last_episode_to_air can agree before the summary
    // count catches up. A next_episode_to_air pointer alone never grows it.
    const date = ep.air_date || (n === cursor ? last?.air_date : undefined);
    if (n === cursor) totalEpisodes = Math.max(totalEpisodes, n);
    if (date && airDateParts(date)) {
      totalEpisodes = Math.max(totalEpisodes, n);
      airDates.set(n, date.trim());
    }
  }
  const today = todayInShanghai(input.now);
  const latestAiredEpisode = airedThrough(cursor, airDates, today);
  const latestAiredSource: LatestAiredSource = "metadata";

  return {
    ...(input.includeAirDates && { airDates }),
    ...(episodeTitles.size && { episodeTitles }),
    title: {
      ...(details.genres ? { genres: details.genres } : {}),
      id: titleId,
      tmdbId: details.id,
      type: tvMediaType(details),
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_name) || title,
      year: yearFromDate(details.first_air_date),
      aliases: aliasList(title, details.original_name),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
    },
    season: {
      id: `${titleId}_s${input.seasonNumber}`,
      mediaTitleId: titleId,
      seasonNumber: input.seasonNumber,
      // A freshly-tracked season has obtained NOTHING yet, so it starts "active"
      // (has episodes to acquire) even for a 完结/fully-aired show. The bridge
      // graduates it to "completed" only once actually fully obtained; marking it
      // completed at track time made the patrol skip 完结剧-with-gaps forever.
      status: "active",
      ...broadcastEvidence(details, { seasonNumber: input.seasonNumber, totalEpisodes, latestAiredEpisode }, today),
      qualityPreference: input.qualityPreference,
      storageDirectoryId: input.storageDirectoryId ?? "",
      totalEpisodes,
      latestAiredEpisode,
      ...(input.includeAirDates && latestAiredEpisode !== cursor && { summaryAiredEpisode: cursor }),
      ...(input.includeAirDates && { scheduleCheckedAt: (input.now ?? new Date()).toISOString() }),
      latestAiredSource,
    },
    // Quality preference NEVER enters the keyword (search-methodology law): it
    // filters out title matches and drifts to same-quality wrong works. Quality
    // is post-recall selection guidance (getQualityGuidance), not a search term.
    keyword: title,
  };
}

async function seasonFromEpisodeGroupFallback(input: {
  metadataProvider: TmdbMetadataProvider;
  tmdbId: number;
  seasonNumber: number;
  originalError: TmdbNotFoundError;
}): Promise<TmdbSeasonDetails> {
  // Fetch failures propagate as themselves: a transient error must not read as "this season is gone".
  const summaries = await input.metadataProvider.getTvEpisodeGroups(input.tmdbId);
  const groupDetails = await Promise.all(summaries.map(({ id }) => input.metadataProvider.getTvEpisodeGroup(id)));
  // Position can shift (e.g. Specials), and a group type cannot disambiguate
  // two matching names: alternate orders may assign different episodes to the season.
  const matches = groupDetails.flatMap(({ groups }) =>
    groups.filter((group) => parseSeasonGroupNumber(group.name) === input.seasonNumber),
  );
  if (matches.length !== 1) {
    throw input.originalError;
  }
  const episodes = [...matches[0]!.episodes]
    .sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER))
    .map((episode, index) => ({ episode_number: index + 1, air_date: episode.air_date ?? null }));
  return { season_number: input.seasonNumber, episodes };
}

function parseSeasonGroupNumber(name: string): number | null {
  const match = /^(?:season\s*([1-9]\d*)|第\s*([1-9]\d*)\s*季)$/i.exec(name.trim());
  const digits = match?.[1] ?? match?.[2];
  if (!digits) {
    return null;
  }
  const seasonNumber = Number(digits);
  return isPositiveSafeInt(seasonNumber) ? seasonNumber : null;
}

function isPositiveSafeInt(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

function buildSeasonEpisodeAliases(tmdbId: number, details: TmdbEpisodeGroupDetails): Map<string, string> {
  if (details.type !== TMDB_EPISODE_GROUP_TYPE_TV) {
    return new Map();
  }
  const aliases = new Map<string, string>();
  const seenSeasons = new Set<number>();
  const seenCanonicalTargets = new Set<string>();

  for (const subgroup of details.groups) {
    for (const episode of subgroup.episodes) {
      if (episode.show_id !== undefined && episode.show_id !== tmdbId) {
        return new Map();
      }
    }

    const aliasSeason = parseSeasonGroupNumber(subgroup.name);
    if (aliasSeason === null) {
      continue;
    }
    if (seenSeasons.has(aliasSeason)) {
      return new Map();
    }
    seenSeasons.add(aliasSeason);

    const seenOrders = new Set<number>();
    for (const episode of subgroup.episodes) {
      const order = episode.order;
      if (order === undefined || !Number.isSafeInteger(order) || order < 0 || !Number.isSafeInteger(order + 1)) {
        continue;
      }
      if (seenOrders.has(order)) {
        return new Map();
      }
      seenOrders.add(order);

      if (!isPositiveSafeInt(episode.season_number) || !isPositiveSafeInt(episode.episode_number)) {
        continue;
      }

      const aliasKey = episodeCode(aliasSeason, order + 1);
      const canonicalValue = episodeCode(episode.season_number, episode.episode_number);
      if (seenCanonicalTargets.has(canonicalValue)) {
        return new Map();
      }
      seenCanonicalTargets.add(canonicalValue);
      if (aliasKey !== canonicalValue) {
        aliases.set(aliasKey, canonicalValue);
      }
    }
  }

  return aliases;
}

export interface PreparedMovieTarget {
  title: MediaTitle;
  keyword: string;
}

/** "获取电影" prepare step: one TMDB movie details call → a movie MediaTitle. */
export async function prepareMovieTarget(input: {
  tmdbId: number;
  qualityPreference: string;
  metadataProvider: TmdbMetadataProvider;
  signal?: AbortSignal | undefined;
}): Promise<PreparedMovieTarget> {
  const details = await input.metadataProvider.getMovieDetails(input.tmdbId, input.signal ? { signal: input.signal } : undefined);
  const titleId = `tmdb_movie_${details.id}`;
  const title = normalizeTitle(details.title);
  return {
    title: {
      id: titleId,
      tmdbId: details.id,
      type: classifyMediaType({
        baseType: "movie",
        genreIds: details.genres ?? [],
        originCountries: details.origin_country,
      }),
      ...(details.genres ? { genres: details.genres } : {}),
      // Carried so the movie agent can skip the 中文 subtitle floor for 国产片
      // (CN-origin = natively Chinese-spoken; details.origin_country is mapped from
      // the movie's production_countries). Search itself stays origin-independent.
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_title) || title,
      year: yearFromDate(details.release_date),
      releaseDate: details.release_date || null,
      aliases: aliasList(title, details.original_title),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
    },
    // Bare title only — the agent owns keyword variation (year, quality,
    // original title) to maximize coverage. Quality is a preference it applies,
    // not a hardcoded filter baked into the search.
    keyword: title,
  };
}

export interface PreparedSeriesTarget {
  title: MediaTitle;
  seasons: AcquisitionSeasonScope[];
  keyword: string;
}

function seriesSeasons(details: TmdbTvDetails, today = todayInShanghai()): PreparedSeriesTarget["seasons"] {
  const lastAiredSeason = details.last_episode_to_air?.season_number ?? 0;
  const lastAiredEpisode = details.last_episode_to_air?.episode_number ?? 0;

  return (details.seasons ?? [])
    .map((season) => ({
      seasonNumber: season.season_number ?? 0,
      totalEpisodes: season.episode_count ?? 0,
    }))
    .filter((season) => season.seasonNumber > 0 && season.totalEpisodes > 0)
    .sort((left, right) => left.seasonNumber - right.seasonNumber)
    .map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.totalEpisodes,
      latestAiredEpisode:
        season.seasonNumber < lastAiredSeason
          ? season.totalEpisodes
          : season.seasonNumber === lastAiredSeason
            ? lastAiredEpisode
            : 0,
    }))
    .map(season => ({ ...season, ...broadcastEvidence(details, season, today) }));
}

/**
 * Title-level prepare step for "获取全剧": one TMDB details call yields every
 * season's shape and the latest-aired cursor. Specials (season 0) are
 * excluded; seasons after the cursor's season have zero aired episodes.
 */
export async function prepareSeriesTarget(input: {
  tmdbId: number;
  qualityPreference: string;
  metadataProvider: TmdbMetadataProvider;
  now?: Date;
}): Promise<PreparedSeriesTarget> {
  const details = await input.metadataProvider.getTvDetails(input.tmdbId);
  const titleId = `tmdb_tv_${details.id}`;
  const title = normalizeTitle(details.name);
  const seasons = seriesSeasons(details, todayInShanghai(input.now));
  if (seasons.length === 0) {
    throw new Error(`TMDB tv/${input.tmdbId} exposes no seasons with episodes`);
  }

  return {
    title: {
      id: titleId,
      tmdbId: details.id,
      type: tvMediaType(details),
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_name) || title,
      year: yearFromDate(details.first_air_date),
      aliases: aliasList(title, details.original_name),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
      ...(details.genres ? { genres: details.genres } : {}),
    },
    seasons,
    // Quality preference NEVER enters the keyword (search-methodology law): it
    // filters out title matches and drifts to same-quality wrong works. Quality
    // is post-recall selection guidance (getQualityGuidance), not a search term.
    keyword: title,
  };
}

/** Per-request timeout for the DIRECT api.themoviedb.org hop. A blocked direct
 *  connection otherwise hangs on the platform default (~10s+), and a search fires
 *  many hops in series — the cumulative stall is what surfaced as a server error
 *  in issue #68. Bounding it lets the access chain fail over to the proxy
 *  well within the page's render budget. TMDB itself answers in well under a second. */
const TMDB_DIRECT_TIMEOUT_MS = 4500;
/** Per-request timeout for PROXY hops (CF Worker / self-hosted). Deliberately
 *  patient: from a China router the Worker round-trip measures ~2.4s baseline,
 *  and live stress-testing (2026-07-02) saw jitter breach 4.5s twice — crashing
 *  the search page and silently dropping an acquire action. A proxy is the LAST
 *  hop in the chain, so patience here delays only the error path, not a fallback. */
const TMDB_PROXY_TIMEOUT_MS = 12000;

async function defaultFetchJson(url: string, init: TmdbFetchInit): Promise<unknown> {
  const deadline = AbortSignal.timeout(init.timeoutMs ?? TMDB_DIRECT_TIMEOUT_MS);
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
  });
  if (!response.ok) {
    throw new TmdbHttpError(`TMDB request failed with HTTP ${response.status}`, response.status, response.headers.get("Retry-After"));
  }
  return response.json();
}

function parseGenreIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TITLE_GENRES) return undefined;
  return normalizeGenreIds(value.map(genre => isRecord(genre) ? genre.id : undefined));
}

function parseTvDetails(value: unknown): TmdbTvDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB TV details response must be an object");
  }
  return {
    id: numberValue(value["id"]),
    name: stringValue(value["name"]),
    original_name: stringValue(value["original_name"]),
    first_air_date: stringValue(value["first_air_date"]),
    number_of_episodes: numberValue(value["number_of_episodes"]),
    number_of_seasons: numberValue(value["number_of_seasons"]),
    status: stringValue(value["status"]).trim(),
    next_episode_to_air: isRecord(value["next_episode_to_air"])
      ? optionalEpisodePointer(value["next_episode_to_air"])
      : null,
    overview: stringValue(value["overview"]),
    poster_path: optionalStringOrNull(value["poster_path"]),
    backdrop_path: optionalStringOrNull(value["backdrop_path"]),
    last_episode_to_air: isRecord(value["last_episode_to_air"])
      ? optionalEpisodePointer(value["last_episode_to_air"])
      : null,
    seasons: Array.isArray(value["seasons"])
      ? value["seasons"].filter(isRecord).map(optionalSeasonSummary)
      : [],
    genres: parseGenreIds(value["genres"]),
    origin_country: Array.isArray(value["origin_country"])
      ? value["origin_country"].filter((country): country is string => typeof country === "string")
      : [],
  };
}

function parseMovieDetails(value: unknown): TmdbMovieDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB movie details response must be an object");
  }
  return {
    id: numberValue(value["id"]),
    title: stringValue(value["title"]),
    original_title: stringValue(value["original_title"]),
    release_date: stringValue(value["release_date"]),
    overview: stringValue(value["overview"]),
    poster_path: optionalStringOrNull(value["poster_path"]),
    backdrop_path: optionalStringOrNull(value["backdrop_path"]),
    genres: parseGenreIds(value["genres"]),
    // Movies expose production_countries rather than origin_country.
    origin_country: Array.isArray(value["production_countries"])
      ? value["production_countries"]
          .filter(isRecord)
          .map((country) => country["iso_3166_1"])
          .filter((code): code is string => typeof code === "string")
      : [],
  };
}

function parseSeasonDetails(value: unknown): TmdbSeasonDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB season response must be an object");
  }
  return {
    season_number: numberValue(value["season_number"]),
    episodes: Array.isArray(value["episodes"])
      ? value["episodes"].filter(isRecord).map(optionalSeasonEpisode)
      : [],
  };
}

function parseEpisodeGroupSummaries(value: unknown): TmdbEpisodeGroupSummary[] {
  if (!isRecord(value) || !Array.isArray(value["results"])) {
    return [];
  }
  return value["results"].filter(isRecord).flatMap((entry) => {
    const id = typeof entry["id"] === "string" ? entry["id"] : "";
    if (!id) return [];
    const type = optionalNumberValue(entry["type"]);
    return [{ id, ...(type === undefined ? {} : { type }) }];
  });
}

function parseEpisodeGroupDetails(value: unknown): TmdbEpisodeGroupDetails {
  if (!isRecord(value)) {
    return { groups: [] };
  }
  const groups = Array.isArray(value["groups"])
    ? value["groups"].filter(isRecord).map((group) => {
        const order = optionalNumberValue(group["order"]);
        return {
          name: stringValue(group["name"]),
          ...(order === undefined ? {} : { order }),
          episodes: Array.isArray(group["episodes"])
            ? group["episodes"].filter(isRecord).map((episode) => {
                const episodeOrder = optionalNumberValue(episode["order"]);
                const seasonNumber = optionalNumberValue(episode["season_number"]);
                const episodeNumber = optionalNumberValue(episode["episode_number"]);
                const showId = optionalNumberValue(episode["show_id"]);
                return {
                  ...(episodeOrder === undefined ? {} : { order: episodeOrder }),
                  air_date: typeof episode["air_date"] === "string" ? episode["air_date"] : null,
                  ...(seasonNumber === undefined ? {} : { season_number: seasonNumber }),
                  ...(episodeNumber === undefined ? {} : { episode_number: episodeNumber }),
                  ...(showId === undefined ? {} : { show_id: showId }),
                };
              })
            : [],
        };
      })
    : [];
  const type = optionalNumberValue(value["type"]);
  return { groups, ...(type === undefined ? {} : { type }) };
}

type TmdbSearchResult =
  | {
      id: number;
      media_type: "movie";
      title: string;
      original_title: string;
      release_date: string;
      overview: string;
      poster_path: string | null;
      backdrop_path: string | null;
    }
  | {
      id: number;
      media_type: "tv";
      name: string;
      original_name: string;
      first_air_date: string;
      overview: string;
      poster_path: string | null;
      backdrop_path: string | null;
    };

function parseSearchResults(value: unknown): TmdbSearchResult[] {
  if (!isRecord(value)) {
    throw new Error("TMDB search response must be an object");
  }
  if (!Array.isArray(value["results"])) {
    return [];
  }
  return value["results"].filter(isRecord).flatMap(optionalSearchResult);
}

function optionalSearchResult(value: Record<string, unknown>): TmdbSearchResult[] {
  const mediaType = value["media_type"];
  if (mediaType === "movie") {
    const title = normalizeTitle(stringValue(value["title"]));
    if (!title) {
      return [];
    }
    return [
      {
        id: numberValue(value["id"]),
        media_type: "movie",
        title,
        original_title: stringValue(value["original_title"]),
        release_date: stringValue(value["release_date"]),
        overview: stringValue(value["overview"]),
        poster_path: optionalStringOrNull(value["poster_path"]),
        backdrop_path: optionalStringOrNull(value["backdrop_path"]),
      },
    ];
  }
  if (mediaType === "tv") {
    const name = normalizeTitle(stringValue(value["name"]));
    if (!name) {
      return [];
    }
    return [
      {
        id: numberValue(value["id"]),
        media_type: "tv",
        name,
        original_name: stringValue(value["original_name"]),
        first_air_date: stringValue(value["first_air_date"]),
        overview: stringValue(value["overview"]),
        poster_path: optionalStringOrNull(value["poster_path"]),
        backdrop_path: optionalStringOrNull(value["backdrop_path"]),
      },
    ];
  }
  return [];
}

function tvSearchCandidate(result: Extract<TmdbSearchResult, { media_type: "tv" }>, details: TmdbTvDetails | null): MediaSearchCandidate {
  const title = normalizeTitle(result.name);
  return {
    tmdbId: result.id,
    mediaType: "tv",
    title,
    originalTitle: normalizeTitle(result.original_name) || title,
    year: yearFromDate(result.first_air_date),
    overview: result.overview,
    posterPath: result.poster_path,
    backdropPath: result.backdrop_path,
    seasons: details ? searchSeasonsFromTvDetails(details) : [],
  };
}

function movieSearchCandidate(result: Extract<TmdbSearchResult, { media_type: "movie" }>): MediaSearchCandidate {
  const title = normalizeTitle(result.title);
  return {
    tmdbId: result.id,
    mediaType: "movie",
    title,
    originalTitle: normalizeTitle(result.original_title) || title,
    year: yearFromDate(result.release_date),
    releaseDate: result.release_date || null,
    overview: result.overview,
    posterPath: result.poster_path,
    backdropPath: result.backdrop_path,
    seasons: [],
  };
}

function searchSeasonsFromTvDetails(details: TmdbTvDetails): MediaSearchCandidate["seasons"] {
  return (details.seasons ?? [])
    // Same filter as prepareSeriesTarget: a real season (not specials) that
    // actually HAS episodes. An announced-but-empty season (episode_count 0)
    // must not be offered for acquisition — it would only ever be no_coverage,
    // and it made the card show "共 2 季" while the detail page showed 1.
    .filter((season) => (season.season_number ?? 0) > 0 && (season.episode_count ?? 0) > 0)
    .map((season) => {
      const seasonNumber = season.season_number ?? 0;
      const episodeCount = season.episode_count ?? 0;
      const latestAiredEpisode =
        details.last_episode_to_air?.season_number === seasonNumber
          ? details.last_episode_to_air.episode_number ?? 0
          : episodeCount;
      return {
        seasonNumber,
        episodeCount,
        latestAiredEpisode: Math.min(episodeCount, latestAiredEpisode),
      };
    });
}

function optionalEpisodePointer(value: Record<string, unknown>): TmdbEpisodePointer {
  const pointer: TmdbEpisodePointer = {};
  if (typeof value.air_date === "string") pointer.air_date = value.air_date.trim();
  if (typeof value.episode_type === "string") pointer.episode_type = value.episode_type.trim().toLowerCase();
  const seasonNumber = optionalNumberValue(value["season_number"]);
  if (seasonNumber !== undefined) {
    pointer.season_number = seasonNumber;
  }
  const episodeNumber = optionalNumberValue(value["episode_number"]);
  if (episodeNumber !== undefined) {
    pointer.episode_number = episodeNumber;
  }
  return pointer;
}

function optionalSeasonSummary(value: Record<string, unknown>): {
  season_number?: number;
  episode_count?: number;
} {
  const summary: {
    season_number?: number;
    episode_count?: number;
  } = {};
  const seasonNumber = optionalNumberValue(value["season_number"]);
  if (seasonNumber !== undefined) {
    summary.season_number = seasonNumber;
  }
  const episodeCount = optionalNumberValue(value["episode_count"]);
  if (episodeCount !== undefined) {
    summary.episode_count = episodeCount;
  }
  return summary;
}

function optionalSeasonEpisode(value: Record<string, unknown>) {
  const episodeNumber = optionalNumberValue(value["episode_number"]);
  return {
    ...(episodeNumber !== undefined && { episode_number: episodeNumber }),
    ...(typeof value["name"] === "string" && { name: value["name"].trim() }),
    air_date: typeof value["air_date"] === "string" ? value["air_date"] : null,
  };
}

function totalEpisodesForSeason(
  details: TmdbTvDetails,
  seasonDetails: TmdbSeasonDetails,
  seasonNumber: number,
): number {
  const seasonEpisodeCount = details.seasons?.find((season) => season.season_number === seasonNumber)?.episode_count;
  return seasonEpisodeCount ?? seasonDetails.episodes?.length ?? details.number_of_episodes;
}

function normalizeTitle(value: string): string {
  return value.trim();
}

function aliasList(title: string, originalTitle: string): string[] {
  const normalizedOriginal = normalizeTitle(originalTitle);
  if (!normalizedOriginal || normalizedOriginal === title) {
    return [];
  }
  return [normalizedOriginal];
}

function yearFromDate(value: string): number {
  const match = /^(\d{4})/.exec(value);
  return match ? Number(match[1]) : 0;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const SAFE_TMDB_ENRICHMENT_IMAGE_RE = /^\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i;

function sanitizeTmdbImagePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return SAFE_TMDB_ENRICHMENT_IMAGE_RE.test(normalized) ? normalized : null;
}

function sanitizeVoteAverage(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 10) {
    return undefined;
  }
  return Math.round(value * 10) / 10;
}

function sanitizeRuntimeMinutes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const mins = Math.round(value);
  return mins > 0 && mins <= 1440 ? mins : undefined;
}

function uniqueNonEmptyNames(items: unknown, maxCount: number): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const name = typeof item["name"] === "string" ? item["name"].trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxCount) break;
  }
  return out;
}

function parseEnrichedPeople(raw: Record<string, unknown>, kind: "movie" | "tv"): TmdbEnrichedPerson[] {
  const people: TmdbEnrichedPerson[] = [];
  const seen = new Set<string>();
  const push = (person: TmdbEnrichedPerson) => {
    if (!Number.isInteger(person.id) || person.id <= 0 || !person.name) return;
    const key = `${person.type}:${person.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    people.push(person);
  };

  const credits = isRecord(raw["credits"]) ? raw["credits"] : {};
  const crew = Array.isArray(credits["crew"]) ? credits["crew"].filter(isRecord) : [];

  // 1. Directors (and TV creators)
  let directorsCount = 0;
  if (kind === "tv" && Array.isArray(raw["created_by"])) {
    for (const creator of raw["created_by"]) {
      if (!isRecord(creator) || directorsCount >= 4) continue;
      const id = Math.trunc(numberValue(creator["id"]));
      const name = stringValue(creator["name"]).trim();
      if (id > 0 && name) {
        push({
          id,
          name,
          role: "主创",
          type: "Director",
          profilePath: sanitizeTmdbImagePath(creator["profile_path"]),
        });
        directorsCount += 1;
      }
    }
  }
  for (const member of crew) {
    if (directorsCount >= 4) break;
    const job = stringValue(member["job"]).trim();
    if (job !== "Director" && job !== "Series Director") continue;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: "导演",
        type: "Director",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      directorsCount += 1;
    }
  }

  // 2. Writers
  let writersCount = 0;
  for (const member of crew) {
    if (writersCount >= 3) break;
    const job = stringValue(member["job"]).trim();
    if (job !== "Screenplay" && job !== "Writer" && job !== "Story") continue;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: "编剧",
        type: "Writer",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      writersCount += 1;
    }
  }

  // 3. Top billed cast (max 12)
  const cast = Array.isArray(credits["cast"]) ? credits["cast"].filter(isRecord) : [];
  const sortedCast = [...cast].sort(
    (a, b) =>
      (optionalNumberValue(a["order"]) ?? Number.MAX_SAFE_INTEGER) -
      (optionalNumberValue(b["order"]) ?? Number.MAX_SAFE_INTEGER),
  );
  let actorsCount = 0;
  for (const member of sortedCast) {
    if (actorsCount >= 12) break;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: stringValue(member["character"]).trim(),
        type: "Actor",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      actorsCount += 1;
    }
  }

  return people;
}

function parseTitleEnrichment(value: unknown, kind: "movie" | "tv", tmdbId: number): TmdbTitleEnrichment {
  if (!isRecord(value) || (value.id !== undefined && value.id !== tmdbId)) {
    throw new Error(`Invalid TMDB ${kind} enrichment response`);
  }
  const overview = stringValue(value["overview"]).trim() || undefined;
  const tagline = stringValue(value["tagline"]).trim() || undefined;
  const voteAverage = sanitizeVoteAverage(value["vote_average"]);
  const status = stringValue(value["status"]).trim() || undefined;
  const releaseDate =
    (kind === "movie" ? stringValue(value["release_date"]) : stringValue(value["first_air_date"])).trim() ||
    undefined;

  let runtimeMinutes: number | undefined;
  if (kind === "movie") {
    runtimeMinutes = sanitizeRuntimeMinutes(value["runtime"]);
  } else {
    if (Array.isArray(value["episode_run_time"])) {
      for (const r of value["episode_run_time"]) {
        const parsed = sanitizeRuntimeMinutes(r);
        if (parsed !== undefined) {
          runtimeMinutes = parsed;
          break;
        }
      }
    }
    if (runtimeMinutes === undefined && isRecord(value["last_episode_to_air"])) {
      runtimeMinutes = sanitizeRuntimeMinutes(value["last_episode_to_air"]["runtime"]);
    }
  }

  const genres = uniqueNonEmptyNames(value["genres"], 8);
  const genreIds = parseGenreIds(value["genres"]);
  const networks = kind === "tv" ? uniqueNonEmptyNames(value["networks"], 5) : [];
  const studios =
    networks.length > 0 ? networks : uniqueNonEmptyNames(value["production_companies"], 5);
  const people = parseEnrichedPeople(value, kind);
  const seasonSummaries = kind === "tv" && Array.isArray(value.seasons)
    ? seriesSeasons(parseTvDetails(value)).filter(s => Number.isSafeInteger(s.seasonNumber) &&
      Number.isSafeInteger(s.totalEpisodes) && Number.isSafeInteger(s.latestAiredEpisode) && s.latestAiredEpisode >= 0)
    : [];
  const backdropPath = sanitizeTmdbImagePath(value["backdrop_path"]);
  const last = value["last_episode_to_air"];
  let lastEpisodeToAir: TmdbTitleEnrichment["lastEpisodeToAir"];
  if (kind === "tv" && isRecord(last)) {
    const { season_number: seasonNumber, episode_number: episodeNumber } = optionalEpisodePointer(last);
    const airDate = stringValue(last["air_date"]);
    if (seasonNumber && episodeNumber && Number.isSafeInteger(seasonNumber) && Number.isSafeInteger(episodeNumber)
      && seasonNumber > 0 && episodeNumber > 0 && /^\d{4}-\d{2}-\d{2}$/.test(airDate)
      && Number.isFinite(Date.parse(airDate)) && new Date(airDate).toISOString().slice(0, 10) === airDate) {
      lastEpisodeToAir = { seasonNumber, episodeNumber, airDate };
    }
  }

  return {
    ...(seasonSummaries.length ? { seasonSummaries } : {}),
    ...(lastEpisodeToAir ? { lastEpisodeToAir } : {}),
    ...(overview !== undefined ? { overview } : {}),
    ...(backdropPath ? { backdropPath } : {}),
    ...(tagline !== undefined ? { tagline } : {}),
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(runtimeMinutes !== undefined ? { runtimeMinutes } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
    ...(status !== undefined ? { status } : {}),
    genres,
    ...(genreIds ? { genreIds } : {}),
    studios,
    people,
  };
}

function parseSeasonEnrichment(value: unknown, fallbackSeasonNumber: number): TmdbSeasonEnrichment {
  if (!isRecord(value)) {
    throw new Error("Invalid TMDB season enrichment response");
  }
  const seasonNumber = optionalNumberValue(value["season_number"]) ?? fallbackSeasonNumber;
  const name = stringValue(value["name"]).trim();
  const overview = stringValue(value["overview"]).trim();
  const airDate = typeof value["air_date"] === "string" && value["air_date"].trim() ? value["air_date"].trim() : null;
  const posterPath = sanitizeTmdbImagePath(value["poster_path"]);

  const rawEpisodes = Array.isArray(value["episodes"]) ? value["episodes"].filter(isRecord) : [];
  const episodes: TmdbEpisodeEnrichment[] = [];
  for (const ep of rawEpisodes) {
    const epNum = Math.trunc(numberValue(ep["episode_number"]));
    if (epNum <= 0) continue;
    episodes.push({
      episodeNumber: epNum,
      name: stringValue(ep["name"]).trim(),
      overview: stringValue(ep["overview"]).trim(),
      airDate: typeof ep["air_date"] === "string" && ep["air_date"].trim() ? ep["air_date"].trim() : null,
      runtimeMinutes: sanitizeRuntimeMinutes(ep["runtime"]) ?? null,
      stillPath: sanitizeTmdbImagePath(ep["still_path"]),
      voteAverage: sanitizeVoteAverage(ep["vote_average"]) ?? null,
    });
  }
  episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);

  return {
    seasonNumber,
    name,
    overview,
    airDate,
    posterPath,
    episodes,
  };
}

function parsePersonDetail(value: unknown, expectedId: number): TmdbPersonDetail {
  if (!isRecord(value) || value.adult === true) {
    throw new Error("Invalid TMDB person response");
  }
  const rawId = value["id"];
  if (typeof rawId !== "number" || !Number.isSafeInteger(rawId) || rawId <= 0 || rawId !== expectedId) {
    throw new Error("TMDB person id mismatch");
  }
  const id = rawId;
  const name = stringValue(value["name"]).trim();
  if (!name) {
    throw new Error("TMDB person name missing");
  }
  const rawCredits = isRecord(value["combined_credits"]) ? value["combined_credits"] : {};
  const castCredits = Array.isArray(rawCredits["cast"]) ? rawCredits["cast"].filter(isRecord) : [];
  const crewCredits = Array.isArray(rawCredits["crew"]) ? rawCredits["crew"].filter(isRecord) : [];
  const combined = [...castCredits, ...crewCredits]
    .filter((entry) => entry["adult"] !== true)
    .sort((a, b) => (optionalNumberValue(b["popularity"]) ?? 0) - (optionalNumberValue(a["popularity"]) ?? 0));
  const seenWorks = new Set<string>();
  const knownFor: TmdbPersonKnownWork[] = [];
  for (const entry of combined) {
    const mediaType = entry["media_type"];
    if (mediaType !== "movie" && mediaType !== "tv") continue;
    const rawWorkId = entry["id"];
    if (typeof rawWorkId !== "number" || !Number.isSafeInteger(rawWorkId) || rawWorkId <= 0) continue;
    const tmdbId = rawWorkId;
    const key = `${mediaType}:${tmdbId}`;
    if (seenWorks.has(key)) continue;
    const title = stringValue(mediaType === "movie" ? entry["title"] : entry["name"]).trim();
    if (!title) continue;
    seenWorks.add(key);
    const dateRaw = stringValue(mediaType === "movie" ? entry["release_date"] : entry["first_air_date"]);
    const year = yearFromDate(dateRaw);
    const roleRaw = stringValue(entry["character"] ?? entry["job"]).trim();
    knownFor.push({
      tmdbId,
      mediaType,
      title: title.slice(0, 120),
      year: year > 0 ? year : null,
      character: roleRaw ? roleRaw.slice(0, 80) : null,
      posterPath: sanitizeTmdbImagePath(entry["poster_path"]),
    });
    if (knownFor.length >= 6) break;
  }
  const biography = stringValue(value["biography"]).trim();
  const birthday = stringValue(value["birthday"]).trim();
  const placeOfBirth = stringValue(value["place_of_birth"]).trim();
  const department = stringValue(value["known_for_department"]).trim();
  return {
    id,
    name: name.slice(0, 120),
    // TMDB /person/{id} only exposes unverified aliases in `also_known_as`, not an authoritative original name.
    originalName: null,
    biography: biography ? biography.slice(0, 2000) : null,
    birthday: /^\d{4}-\d{2}-\d{2}$/.test(birthday) ? birthday : null,
    placeOfBirth: placeOfBirth ? placeOfBirth.slice(0, 160) : null,
    knownForDepartment: department ? department.slice(0, 80) : null,
    profilePath: sanitizeTmdbImagePath(value["profile_path"]),
    knownFor,
  };
}
