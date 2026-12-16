import { isDirectRedirectProvider } from "@media-track/workflow";
import { cueNotice, cuePreferences, cueTitleKey, type CueNotice } from "@media-track/workflow/sync";
import { episodeInSeason, finished } from "../episode-continuation";
import type { CinemaLibraryData } from "../cinema-library";
import type { CueWorkspaceFileRecord } from "./shared";

/** Reuse the inventory already read for this view. A failed copy read cannot trigger a notice. */
export function readyCueNotice(
  lib: Pick<CinemaLibraryData, "rawTrackedStates" | "rawProgressRows" | "rawStorages" | "rawEpisodeCopies">,
  files: readonly Pick<CueWorkspaceFileRecord, "path" | "content" | "readToken" | "locked">[],
  allowProxy: boolean,
): CueNotice | null {
  const copies = lib.rawEpisodeCopies;
  if (!copies?.length) return null;
  const preferences = cuePreferences(files.filter(file => file.path.startsWith("memories/watch-"))
    .map(file => ({ ...file, revision: file.readToken })));
  if (!preferences.length) return null;
  const allowed = new Set(lib.rawStorages.filter(d => d.status === "active" &&
    (allowProxy || isDirectRedirectProvider(d.provider))).map(d => d.id));
  for (const pref of preferences) {
    const watch = pref.reminder;
    if (!watch || pref.locked) continue;
    const states = lib.rawTrackedStates.filter(({ title, season }) =>
      title.tmdbId === watch.tmdbId && (title.type === "movie") === (watch.mediaType === "movie") &&
      (watch.mediaType === "movie" || season.seasonNumber === watch.seasonNumber));
    if (!states[0]) continue;
    const movie = watch.mediaType === "movie";
    const total = Math.max(...states.map(s => s.season.totalEpisodes));
    const notice = cueNotice(pref, {
      ...watch, title: states[0].title.title, total,
      aired: Math.max(...states.map(s => s.season.latestAiredEpisode)),
      watched: lib.rawProgressRows.some(p => cueTitleKey(p) === cueTitleKey(watch) && finished(p) &&
        (movie || p.seasonNumber === watch.seasonNumber && p.episodeNumber === total)),
      copies: copies.flatMap(c => {
        if (!states.some(s => s.season.id === c.trackedSeasonId) || !allowed.has(c.storageId) ||
          c.fileStatus === "missing_on_drive" || !c.fileIds.some(Boolean)) return [];
        if (movie && c.episodeCode !== "MOVIE" && episodeInSeason(c.episodeCode, 1) !== 1 &&
          episodeInSeason(c.episodeCode, 0) !== 1) return [];
        const episode = movie ? 1 : episodeInSeason(c.episodeCode, watch.seasonNumber);
        // Older backfills used a desired resolution without ever observing the file.
        return episode ? [{ episode, quality: c.runId === "virtual_emby_backfill" ? null : c.quality }] : [];
      }),
    });
    if (notice) return notice;
  }
  return null;
}
