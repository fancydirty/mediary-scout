import { TMDB_GENRES_ZH_V1 } from "@media-track/workflow/sync";
import type { CinemaPosterEntry } from "./cinema-library";

export type WallTypeFilter = "all" | "movie" | "tv" | "anime";
export type WallStateFilter = "all" | "recent" | "airing" | "missing" | "complete";
export type WallSortMode = "added" | "watched" | "year" | "title";

export interface WallFilterState {
  type: WallTypeFilter;
  state: WallStateFilter;
  sort: WallSortMode;
  genre?: number | null;
}

export function libraryGenreOptions(entries: readonly CinemaPosterEntry[]) {
  const labels = new Map<number, string>();
  for (const entry of entries) {
    const dictionary = TMDB_GENRES_ZH_V1[entry.type === "movie" ? "movie" : "tv"];
    for (const id of entry.genreIds ?? []) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const known = dictionary[id];
      if (known || !labels.has(id)) labels.set(id, known ?? `题材 ${id}`);
    }
  }
  return [...labels].sort((a, b) => a[1].localeCompare(b[1], "zh-CN"));
}

const VALID_WALL_TYPES = new Set<WallTypeFilter>(["all", "movie", "tv", "anime"]);
const VALID_WALL_STATES = new Set<WallStateFilter>(["all", "recent", "airing", "missing", "complete"]);
const VALID_WALL_SORTS = new Set<WallSortMode>(["added", "watched", "year", "title"]);

export function isCinemaEntryPlayable(
  entry: Pick<CinemaPosterEntry, "type" | "state" | "obtainedEpisodes">,
): boolean {
  return entry.type === "movie"
    ? entry.state === "complete" || entry.obtainedEpisodes > 0
    : entry.obtainedEpisodes > 0;
}

function missingEpisodes(entry: CinemaPosterEntry): number {
  return entry.missingAiredCount ?? Math.max(0, entry.totalAiredEpisodes - entry.obtainedEpisodes);
}

export function isPosterEntryMissing(entry: CinemaPosterEntry): boolean {
  if (entry.type !== "movie") {
    return missingEpisodes(entry) > 0;
  }
  return !isCinemaEntryPlayable(entry) && entry.state !== "reserved";
}

export function parseWallQueryState(search: string | Record<string, string>): WallFilterState {
  const params = new URLSearchParams(search);
  const typeParam = (params.get("type") ?? "").trim() as WallTypeFilter;
  const stateParam = (params.get("state") ?? "").trim() as WallStateFilter;
  const sortParam = (params.get("sort") ?? "").trim() as WallSortMode;
  const rawGenre = params.get("genre") ?? "";
  const genre = /^[1-9]\d*$/.test(rawGenre) ? Number(rawGenre) : NaN;
  return {
    type: VALID_WALL_TYPES.has(typeParam) ? typeParam : "all",
    state: VALID_WALL_STATES.has(stateParam) ? stateParam : "all",
    sort: VALID_WALL_SORTS.has(sortParam) ? sortParam : "added",
    ...(Number.isSafeInteger(genre) ? { genre } : {}),
  };
}

export function buildWallQueryUrl(currentHref: string, next: WallFilterState): string {
  const url = new URL(currentHref, "http://localhost");
  if (next.type !== "all") {
    url.searchParams.set("type", next.type);
  } else {
    url.searchParams.delete("type");
  }
  if (next.state !== "all") {
    url.searchParams.set("state", next.state);
  } else {
    url.searchParams.delete("state");
  }
  if (next.sort !== "added") {
    url.searchParams.set("sort", next.sort);
  } else {
    url.searchParams.delete("sort");
  }
  if (typeof next.genre === "number" && Number.isSafeInteger(next.genre) && next.genre > 0) {
    url.searchParams.set("genre", String(next.genre));
  } else {
    url.searchParams.delete("genre");
  }
  const qs = url.searchParams.toString();
  return `${url.pathname}${qs ? `?${qs}` : ""}${url.hash}`;
}

function compareByAddedDesc(a: CinemaPosterEntry, b: CinemaPosterEntry): number {
  const hasA = Boolean(a.addedAt);
  const hasB = Boolean(b.addedAt);
  if (hasA !== hasB) return hasA ? -1 : 1;
  if (a.addedAt && b.addedAt && a.addedAt !== b.addedAt) {
    return b.addedAt.localeCompare(a.addedAt);
  }
  if (a.year !== b.year) return b.year - a.year;
  const relA = a.releaseDate ?? "";
  const relB = b.releaseDate ?? "";
  if (relA !== relB) return relB.localeCompare(relA);
  return a.title.localeCompare(b.title, "zh-CN");
}

export function filterAndSortLibraryPosters(
  entries: readonly CinemaPosterEntry[],
  filters: WallFilterState,
  recentlyAdded: readonly CinemaPosterEntry[] = [],
): CinemaPosterEntry[] {
  const source = filters.state === "recent" ? recentlyAdded : entries;
  const filtered = source.filter((entry) => {
    if (filters.type !== "all" && entry.type !== filters.type) {
      return false;
    }
    if (typeof filters.genre === "number" && !entry.genreIds?.includes(filters.genre)) return false;
    if (filters.state === "airing" && !entry.airing) {
      return false;
    }
    if (filters.state === "missing" && !isPosterEntryMissing(entry)) {
      return false;
    }
    if (filters.state === "complete" && entry.state !== "complete") {
      return false;
    }
    return true;
  });

  if (filters.state === "recent" && filters.sort === "added") return filtered;
  return filtered.sort((a, b) => {
    if (filters.sort === "watched") {
      const hasW_A = Boolean(a.lastPlayedAt);
      const hasW_B = Boolean(b.lastPlayedAt);
      if (hasW_A !== hasW_B) return hasW_A ? -1 : 1;
      if (a.lastPlayedAt && b.lastPlayedAt && a.lastPlayedAt !== b.lastPlayedAt) {
        return b.lastPlayedAt.localeCompare(a.lastPlayedAt);
      }
      return compareByAddedDesc(a, b);
    }
    if (filters.sort === "year") {
      if (a.year !== b.year) return b.year - a.year;
      const relA = a.releaseDate ?? "";
      const relB = b.releaseDate ?? "";
      if (relA !== relB) return relB.localeCompare(relA);
      return a.title.localeCompare(b.title, "zh-CN");
    }
    if (filters.sort === "title") {
      const cmp = a.title.localeCompare(b.title, "zh-CN");
      if (cmp !== 0) return cmp;
      return b.year - a.year;
    }
    return compareByAddedDesc(a, b);
  });
}

export function posterSummary(entry: CinemaPosterEntry): string {
  if (entry.type === "movie") {
    if (entry.state === "reserved") return "已预定";
    if (!isCinemaEntryPlayable(entry)) return "待入库";
    return [entry.year || null, entry.runtimeMinutes ? `${entry.runtimeMinutes} 分钟` : "电影"].filter(Boolean).join(" · ");
  }
  const missing = missingEpisodes(entry);
  const status = entry.airing ? "追更中" : entry.state === "complete" ? "已收齐" : "";
  const count = missing > 0 ? `缺 ${missing} 集`
    : entry.obtainedEpisodes ? `${entry.obtainedEpisodes} 集` : "待更新";
  return [status, count].filter(Boolean).join(" · ");
}
