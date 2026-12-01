import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../lib/demo-mode";
import { getSearchView } from "../../../lib/search-page";
import { getInProgressTitles, getLibraryWall } from "../../../lib/library-catalog";
import { getCurrentAccountId, resolveGlobalWorkspace } from "../../../lib/workflow-runtime";

export interface DualSearchLocalItem {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
  state: string;
  airing: boolean;
  seasonCount: number;
  obtainedEpisodes: number;
  totalAiredEpisodes: number;
}

export interface DualSearchExternalItem {
  id: string;
  tmdbId: number;
  title: string;
  year: number;
  mediaType: "movie" | "tv";
  posterPath: string | null;
  overview: string;
  seasonNumbers: number[];
  acquiring: boolean;
  actionState: "can_request" | "already_tracked" | "active_workflow" | "can_reserve" | "reserved";
  actionLabel: string;
  actionDisabled: boolean;
  inLibrary: boolean;
}

export interface DualSearchResponse {
  query: string;
  local: DualSearchLocalItem[];
  external: DualSearchExternalItem[];
  interpretedQuery: string | null;
  providerError: string | null;
}

/**
 * Dual-mode search API backing the top-bar `⌘K` palette:
 * - Instant local library matches (even when `q` is empty: returns recent picks)
 * - Live TMDB external candidates with direct one-click acquire state (zero LLM chat required)
 */
export async function GET(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const q = (request.nextUrl.searchParams.get("q") ?? "").trim();
  const rawW = request.nextUrl.searchParams.get("w")?.trim() || undefined;
  const workspace = await resolveGlobalWorkspace(rawW);
  // If an explicit `?w=` was requested but could not resolve to any connected drive
  // (e.g. account has zero drives), do NOT widen to cross-drive scope; omit `?w` for unified scope.
  const unresolvedExplicitDrive = Boolean(rawW) && workspace.connectedStorageId === null;
  const storageId = workspace.connectedStorageId ?? undefined;

  const [wall, inProgress] = unresolvedExplicitDrive
    ? [[], []]
    : await Promise.all([
        getLibraryWall(storageId),
        getInProgressTitles(storageId),
      ]);

  const lower = q.toLowerCase();
  const localMatches = wall
    .filter((entry) => !lower || entry.title.toLowerCase().includes(lower) || String(entry.year).includes(lower))
    .slice(0, lower ? 6 : 4)
    .map<DualSearchLocalItem>((entry) => ({
      tmdbId: entry.tmdbId,
      title: entry.title,
      year: entry.year,
      type: entry.type,
      posterPath: entry.posterPath,
      state: entry.state,
      airing: entry.airing,
      seasonCount: entry.seasonCount,
      obtainedEpisodes: entry.obtainedEpisodes,
      totalAiredEpisodes: entry.totalAiredEpisodes,
    }));

  if (!q || unresolvedExplicitDrive) {
    return NextResponse.json<DualSearchResponse>({
      query: q,
      local: localMatches,
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
  }

  const searchView = await getSearchView(q, storageId);
  const inProgressKeys = new Set(
    inProgress.map((t) => `${t.type === "movie" ? "movie" : "tv"}:${t.tmdbId}`),
  );
  const localKeys = new Set(
    wall.map((e) => `${e.type === "movie" ? "movie" : "tv"}:${e.tmdbId}`),
  );

  const external: DualSearchExternalItem[] =
    searchView.state === "ready"
      ? searchView.candidates
          .slice(0, 8)
          .map((c) => ({
            id: c.id,
            tmdbId: c.tmdbId,
            title: c.title,
            year: c.year,
            mediaType: c.mediaType,
            posterPath: c.posterPath,
            overview: c.overview,
            seasonNumbers: c.seasonNumbers,
            acquiring:
              inProgressKeys.has(`${c.mediaType}:${c.tmdbId}`) ||
              c.action.state === "active_workflow",
            actionState: c.action.state,
            actionLabel: c.action.label,
            actionDisabled: c.action.disabled,
            inLibrary: localKeys.has(`${c.mediaType}:${c.tmdbId}`),
          }))
      : [];

  return NextResponse.json<DualSearchResponse>({
    query: q,
    local: localMatches,
    external,
    interpretedQuery: searchView.state === "ready" ? searchView.interpretedQuery ?? null : null,
    providerError: searchView.state === "provider_error" ? searchView.providerError ?? "元数据服务暂时不可用" : null,
  });
}
