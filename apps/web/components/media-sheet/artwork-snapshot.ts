import type { MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import type { TitleHubEpisode } from "../../lib/library-catalog";
import type { MediaSheetTarget } from "../cinema-overlay-context";

type EpisodeArt = Pick<TitleHubEpisode, "stillPath" | "realTitle" | "overview" | "runtimeMinutes">;
export type ArtworkSnapshot = ReturnType<typeof artworkSnapshot>;

/** Explicit allowlist. Neither a playback token nor the fact a file exists
 * may survive dismissal in the artwork cache. Keep only the last title. */
export function artworkSnapshot(payload: MediaSheetResponse, scope: string | undefined) {
  const { kind, tmdbId, title, originalTitle, overview, posterPath, backdropPath } = payload.view;
  const episodes = new Map<string, EpisodeArt>();
  if (payload.view.kind === "tv") {
    for (const season of payload.view.seasons) for (const ep of season.episodes) {
      episodes.set(season.seasonNumber + ":" + ep.episodeCode, {
        stillPath: ep.stillPath ?? null, realTitle: ep.realTitle ?? null,
        overview: ep.overview ?? null, runtimeMinutes: ep.runtimeMinutes ?? null,
      });
    }
  }
  return { scope, kind, tmdbId, title, originalTitle, overview, posterPath, backdropPath, episodes,
    genres: payload.genres, runtimeMinutes: payload.runtimeMinutes, voteAverage: payload.voteAverage ?? null,
    credits: payload.credits ?? [] };
}

export function currentArtwork(art: ArtworkSnapshot | null, target: MediaSheetTarget | null, scope: string | undefined) {
  return art && scope === art.scope && target?.mediaType && target.tmdbId === art.tmdbId &&
    (target.mediaType === "movie") === (art.kind === "movie") ? art : null;
}

/** Only fill holes in an incomplete response. Every action and all progress
 * always come from the new authenticated response. */
export function fillMissingArtwork(payload: MediaSheetResponse, art: ArtworkSnapshot | null): MediaSheetResponse {
  if (!art || art.tmdbId !== payload.view.tmdbId || art.kind !== payload.view.kind) return payload;
  const view = { ...payload.view, backdropPath: payload.view.backdropPath ?? art.backdropPath,
    posterPath: payload.view.posterPath ?? art.posterPath, overview: payload.view.overview || art.overview };
  if (view.kind === "tv") {
    view.seasons = view.seasons.map(season => ({ ...season, episodes: season.episodes.map(ep => {
      const old = art.episodes.get(season.seasonNumber + ":" + ep.episodeCode);
      if (!old) return ep;
      return { ...ep, stillPath: ep.stillPath ?? old.stillPath ?? null, realTitle: ep.realTitle ?? old.realTitle ?? null,
        overview: ep.overview ?? old.overview ?? null, runtimeMinutes: ep.runtimeMinutes ?? old.runtimeMinutes ?? null };
    }) }));
  }
  return { ...payload, view, genres: payload.genres.length ? payload.genres : art.genres,
    credits: payload.credits?.length ? payload.credits : art.credits,
    voteAverage: payload.voteAverage ?? art.voteAverage, runtimeMinutes: payload.runtimeMinutes ?? art.runtimeMinutes };
}
