import type { TmdbEnrichmentKind, TmdbEnrichmentRecord, TrackedSeasonState, WorkflowRepository } from "@media-track/workflow";

export function tmdbArtworkPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  return /^\/[A-Za-z0-9._-]{1,299}$/.test(path) && path !== "/." && path !== "/.." ? path : null;
}

export function feedTitleKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export function indexBackdrops(tracked: readonly TrackedSeasonState[], cache: readonly TmdbEnrichmentRecord[]) {
  const result = new Map<string, string>();
  for (const row of cache) {
    const path = tmdbArtworkPath(row.titleData?.backdropPath);
    if (path) result.set(feedTitleKey(row.tmdbKind, row.tmdbId), path);
  }
  for (const { title } of tracked) {
    const path = tmdbArtworkPath(title.backdropPath);
    if (path) result.set(feedTitleKey(title.type, title.tmdbId), path);
  }
  return result;
}

export async function readFeedEnrichment(repo: Pick<WorkflowRepository, "listTmdbEnrichments">, titles: readonly {
  mediaType: string; tmdbId: number;
}[]) {
  const keys = new Map<string, { tmdbKind: TmdbEnrichmentKind; tmdbId: number }>();
  for (const { mediaType, tmdbId } of titles) {
    const tmdbKind = mediaType === "movie" ? "movie" : "tv";
    keys.set(feedTitleKey(tmdbKind, tmdbId), { tmdbKind, tmdbId });
  }
  return keys.size && repo.listTmdbEnrichments ? repo.listTmdbEnrichments([...keys.values()]) : [];
}
