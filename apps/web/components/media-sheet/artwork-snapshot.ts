import type { TmdbEnrichedPerson, TmdbPersonKnownWork } from "@media-track/workflow";
import type { MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import type { TitleHubEpisode } from "../../lib/library-catalog";
import type { MediaSheetTarget } from "../cinema-overlay-context";

type EpisodeArt = Pick<TitleHubEpisode, "stillPath" | "realTitle" | "overview" | "runtimeMinutes">;

export const TITLE_ARTWORK_CACHE_LIMIT = 24;
export const PERSON_ARTWORK_CACHE_LIMIT = 32;
export const DEFAULT_ARTWORK_LOCALE = "zh-CN";

/** Explicit allowlist. Neither progress, playback tokens, drive authorizations,
 * subtitles, stream URLs, nor management permissions may enter the L1 cache. */
export interface ArtworkSnapshot {
  scope: string | undefined;
  locale: string;
  revision: string;
  kind: MediaSheetResponse["view"]["kind"];
  tmdbId: number;
  title: string;
  originalTitle: string;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  episodes: Map<string, EpisodeArt>;
  genres: string[];
  runtimeMinutes: number | null;
  voteAverage: number | null;
  credits: TmdbEnrichedPerson[];
}

export interface CachedPersonSnapshot {
  scope: string | undefined;
  locale: string;
  revision: string;
  kind: MediaSheetResponse["view"]["kind"];
  tmdbId: number;
  personId: number;
  name: string;
  originalName: string | null;
  role: string;
  type: TmdbEnrichedPerson["type"];
  profilePath: string | null;
  biography: string | null;
  birthday: string | null;
  placeOfBirth: string | null;
  knownForDepartment: string | null;
  knownFor: TmdbPersonKnownWork[];
}

function scopeSegment(scope: string | undefined): string {
  return scope ?? "local";
}

function revisionFor(payload: MediaSheetResponse, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  return payload.enrichmentPending ? "pending" : "settled";
}

export function titleArtworkKey(input: {
  scope: string | undefined;
  locale?: string;
  kind: MediaSheetResponse["view"]["kind"];
  tmdbId: number;
}): string {
  return [
    scopeSegment(input.scope),
    input.locale ?? DEFAULT_ARTWORK_LOCALE,
    input.kind,
    String(Math.trunc(input.tmdbId)),
    "title",
  ].join("\0");
}

export function personArtworkKey(input: {
  scope: string | undefined;
  locale?: string;
  kind: MediaSheetResponse["view"]["kind"];
  tmdbId: number;
  personId: number;
}): string {
  return [
    scopeSegment(input.scope),
    input.locale ?? DEFAULT_ARTWORK_LOCALE,
    input.kind,
    String(Math.trunc(input.tmdbId)),
    `person:${Math.trunc(input.personId)}`,
  ].join("\0");
}

export function artworkSnapshot(
  payload: MediaSheetResponse,
  scope: string | undefined,
  options?: { locale?: string; revision?: string },
): ArtworkSnapshot {
  const { kind, tmdbId, title, originalTitle, overview, posterPath, backdropPath } = payload.view;
  const episodes = new Map<string, EpisodeArt>();
  if (payload.view.kind === "tv") {
    for (const season of payload.view.seasons) {
      for (const ep of season.episodes) {
        // Composite season:episodeCode keeps S0 specials strictly separate from title-level data.
        episodes.set(`${season.seasonNumber}:${ep.episodeCode}`, {
          stillPath: ep.stillPath ?? null,
          realTitle: ep.realTitle ?? null,
          overview: ep.overview ?? null,
          runtimeMinutes: ep.runtimeMinutes ?? null,
        });
      }
    }
  }
  return {
    scope,
    locale: options?.locale ?? DEFAULT_ARTWORK_LOCALE,
    revision: revisionFor(payload, options?.revision),
    kind,
    tmdbId,
    title,
    originalTitle,
    overview,
    posterPath: posterPath ?? null,
    backdropPath: backdropPath ?? null,
    episodes,
    genres: [...payload.genres],
    runtimeMinutes: payload.runtimeMinutes,
    voteAverage: payload.voteAverage ?? null,
    credits: (payload.credits ?? []).map((person) => ({
      id: person.id,
      name: person.name,
      role: person.role,
      type: person.type,
      profilePath: person.profilePath ?? null,
    })),
  };
}

export function currentArtwork(
  art: ArtworkSnapshot | null,
  target: MediaSheetTarget | null,
  scope: string | undefined,
  locale = DEFAULT_ARTWORK_LOCALE,
): ArtworkSnapshot | null {
  return art &&
    scope === art.scope &&
    locale === art.locale &&
    target?.mediaType &&
    target.tmdbId === art.tmdbId &&
    (target.mediaType === "movie") === (art.kind === "movie")
    ? art
    : null;
}

/** Only fill holes in an incomplete response. Every action, token, subtitle,
 * drive binding and all progress always come from the new authenticated response. */
export function fillMissingArtwork(
  payload: MediaSheetResponse,
  art: ArtworkSnapshot | null,
): MediaSheetResponse {
  if (!art || art.tmdbId !== payload.view.tmdbId || art.kind !== payload.view.kind) return payload;
  const view = {
    ...payload.view,
    backdropPath: payload.view.backdropPath ?? art.backdropPath,
    posterPath: payload.view.posterPath ?? art.posterPath,
    overview: payload.view.overview || art.overview,
  };
  if (view.kind === "tv") {
    view.seasons = view.seasons.map((season) => ({
      ...season,
      episodes: season.episodes.map((ep) => {
        const old = art.episodes.get(`${season.seasonNumber}:${ep.episodeCode}`);
        if (!old) return ep;
        return {
          ...ep,
          stillPath: ep.stillPath ?? old.stillPath ?? null,
          realTitle: ep.realTitle ?? old.realTitle ?? null,
          overview: ep.overview ?? old.overview ?? null,
          runtimeMinutes: ep.runtimeMinutes ?? old.runtimeMinutes ?? null,
        };
      }),
    }));
  }
  return {
    ...payload,
    view,
    genres: payload.genres.length ? payload.genres : art.genres,
    credits: payload.credits?.length ? payload.credits : art.credits,
    voteAverage: payload.voteAverage ?? art.voteAverage,
    runtimeMinutes: payload.runtimeMinutes ?? art.runtimeMinutes,
  };
}

/** Bounded silent LRU L1 cache scoped by installation/account/partition generation. */
export class ArtworkLruCache {
  private readonly titles = new Map<string, ArtworkSnapshot>();
  private readonly people = new Map<string, CachedPersonSnapshot>();
  private activeScope: string | undefined;
  private initialized = false;

  constructor(
    private readonly maxTitles = TITLE_ARTWORK_CACHE_LIMIT,
    private readonly maxPeople = PERSON_ARTWORK_CACHE_LIMIT,
  ) {}

  syncScope(scope: string | undefined): void {
    if (!this.initialized) {
      this.initialized = true;
      this.activeScope = scope;
      return;
    }
    if (this.activeScope !== scope) {
      this.clear();
      this.activeScope = scope;
    }
  }

  peekTitle(
    scope: string | undefined,
    target: MediaSheetTarget | null,
    locale = DEFAULT_ARTWORK_LOCALE,
  ): ArtworkSnapshot | null {
    if (!target?.mediaType) return null;
    if (this.initialized && this.activeScope !== scope) return null;
    const kind: ArtworkSnapshot["kind"] = target.mediaType === "movie" ? "movie" : "tv";
    const key = titleArtworkKey({ scope, locale, kind, tmdbId: target.tmdbId });
    const hit = this.titles.get(key);
    if (!hit || hit.scope !== scope || hit.locale !== locale) return null;
    return hit;
  }

  getTitle(
    target: MediaSheetTarget | null,
    scope: string | undefined,
    locale = DEFAULT_ARTWORK_LOCALE,
  ): ArtworkSnapshot | null {
    if (!target?.mediaType) return null;
    if (this.initialized && this.activeScope !== scope) return null;
    const kind: ArtworkSnapshot["kind"] = target.mediaType === "movie" ? "movie" : "tv";
    const key = titleArtworkKey({ scope, locale, kind, tmdbId: target.tmdbId });
    const hit = this.titles.get(key);
    if (!hit || hit.scope !== scope || hit.locale !== locale) return null;
    this.titles.delete(key);
    this.titles.set(key, hit);
    return hit;
  }

  setTitle(snapshot: ArtworkSnapshot): void {
    this.syncScope(snapshot.scope);
    const key = titleArtworkKey({
      scope: snapshot.scope,
      locale: snapshot.locale,
      kind: snapshot.kind,
      tmdbId: snapshot.tmdbId,
    });
    this.titles.delete(key);
    this.titles.set(key, snapshot);
    while (this.titles.size > this.maxTitles) {
      const oldest = this.titles.keys().next().value;
      if (oldest === undefined) break;
      this.titles.delete(oldest);
    }
  }

  deleteTitle(kind: ArtworkSnapshot["kind"], tmdbId: number, scope: string | undefined, locale = DEFAULT_ARTWORK_LOCALE): void {
    const key = titleArtworkKey({ scope, locale, kind, tmdbId });
    this.titles.delete(key);
    const personPrefix = `${scopeSegment(scope)}\0${locale}\0${kind}\0${Math.trunc(tmdbId)}\0person:`;
    for (const entryKey of this.people.keys()) {
      if (entryKey.startsWith(personPrefix)) this.people.delete(entryKey);
    }
  }

  getPerson(input: {
    scope: string | undefined;
    locale?: string;
    kind: ArtworkSnapshot["kind"];
    tmdbId: number;
    personId: number;
  }): CachedPersonSnapshot | null {
    if (this.initialized && this.activeScope !== input.scope) return null;
    const locale = input.locale ?? DEFAULT_ARTWORK_LOCALE;
    const key = personArtworkKey({ ...input, locale });
    const hit = this.people.get(key);
    if (!hit || hit.scope !== input.scope || hit.locale !== locale) return null;
    this.people.delete(key);
    this.people.set(key, hit);
    return hit;
  }

  setPerson(snapshot: CachedPersonSnapshot): void {
    this.syncScope(snapshot.scope);
    const key = personArtworkKey({
      scope: snapshot.scope,
      locale: snapshot.locale,
      kind: snapshot.kind,
      tmdbId: snapshot.tmdbId,
      personId: snapshot.personId,
    });
    this.people.delete(key);
    this.people.set(key, snapshot);
    while (this.people.size > this.maxPeople) {
      const oldest = this.people.keys().next().value;
      if (oldest === undefined) break;
      this.people.delete(oldest);
    }
  }

  clearScope(scope: string | undefined): void {
    const prefix = `${scopeSegment(scope)}\0`;
    for (const key of this.titles.keys()) {
      if (key.startsWith(prefix)) this.titles.delete(key);
    }
    for (const key of this.people.keys()) {
      if (key.startsWith(prefix)) this.people.delete(key);
    }
  }

  clear(): void {
    this.titles.clear();
    this.people.clear();
  }

  get size(): { titles: number; people: number } {
    return { titles: this.titles.size, people: this.people.size };
  }
}
