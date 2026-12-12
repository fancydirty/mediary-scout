import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../lib/demo-mode";
import { getSearchView } from "../../../lib/search-page";
import { titleLogicalKey, toMediaNamespace } from "@media-track/workflow/sync";
import { getInProgressTitles } from "../../../lib/library-catalog";
import { ensureDemoSeeded, getCurrentAccountId, getWorkflowRepository, resolveGlobalWorkspace } from "../../../lib/workflow-runtime";

export interface DualSearchExternalItem {
  id: string;
  tmdbId: number;
  title: string;
  year: number;
  mediaType: "movie" | "tv";
  posterPath: string | null;
  backdropPath?: string | null;
  overview: string;
  seasonNumbers: number[];
  acquiring: boolean;
  actionState: "can_request" | "already_tracked" | "active_workflow" | "can_reserve" | "reserved";
  actionLabel: string;
  actionDisabled: boolean;
  inLibrary: boolean;
  libraryType?: "movie" | "tv" | "anime";
  acquisitionStatus?: "queued" | "running";
}

export interface DualSearchResponse {
  query: string;
  external: DualSearchExternalItem[];
  interpretedQuery: string | null;
  providerError: string | null;
}

/**
 * Direct search API backing the top-bar `⌘K` palette:
 * search the selected library even when TMDB is down or has regrouped a series.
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
  if (!q) {
    return NextResponse.json<DualSearchResponse>({
      query: q,
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
  }

  const workspace = await resolveGlobalWorkspace(rawW);
  // If an explicit `?w=` was requested but could not resolve to any connected drive
  // (e.g. account has zero drives), do NOT widen to cross-drive scope; omit `?w` for unified scope.
  const unresolvedExplicitDrive = Boolean(rawW) && workspace.connectedStorageId === null;
  if (unresolvedExplicitDrive) {
    return NextResponse.json<DualSearchResponse>({
      query: q,
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
  }

  const storageId = workspace.connectedStorageId ?? undefined;
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const [searchView, states, inProgress] = await Promise.all([
    getSearchView(q, storageId),
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: storageId ?? null }),
    getInProgressTitles(storageId, { fetchPosters: false }),
  ]);

  const active = new Map(inProgress.map(t => [titleLogicalKey(toMediaNamespace(t.type), t.tmdbId), t.status]));
  const candidates = new Map(searchView.candidates.map(c => [titleLogicalKey(c.mediaType, c.tmdbId), c]));
  const local = new Map<string, DualSearchExternalItem>();
  const term = q.normalize("NFKC").toLowerCase();
  for (const { title, season } of states) {
    const mediaType = toMediaNamespace(title.type);
    const key = titleLogicalKey(mediaType, title.tmdbId);
    const match = candidates.get(key);
    if (!match && ![title.title, title.originalTitle, ...(title.aliases ?? [])].some(
      name => name?.normalize("NFKC").toLowerCase().includes(term),
    )) continue;
    const status = active.get(key);
    const item: DualSearchExternalItem = local.get(key) ?? {
      id: key, mediaType, tmdbId: title.tmdbId, title: title.title, year: title.year, libraryType: title.type,
      posterPath: title.posterPath ?? match?.posterPath ?? null, backdropPath: title.backdropPath ?? match?.backdropPath ?? null,
      overview: title.overview ?? match?.overview ?? "", seasonNumbers: [],
      acquiring: Boolean(status), ...(status ? { acquisitionStatus: status } : {}),
      actionState: "already_tracked", actionLabel: "打开详情", actionDisabled: true, inLibrary: true,
    };
    if (mediaType === "tv" && !item.seasonNumbers.includes(season.seasonNumber)) item.seasonNumbers.push(season.seasonNumber);
    local.set(key, item);
  }
  const owned = [...local.values()];
  for (const item of owned) item.seasonNumbers.sort((a, b) => a - b);
  owned.sort((a, b) => Number(b.title === q) - Number(a.title === q) || b.year - a.year || a.title.localeCompare(b.title, "zh"));
  const external = owned.slice(0, 24);
  let extra = 0;
  for (const [key, c] of candidates) {
    if (local.has(key)) continue;
    const status = active.get(key);
    external.push({
      id: key, tmdbId: c.tmdbId, title: c.title, year: c.year, mediaType: c.mediaType,
      posterPath: c.posterPath, backdropPath: c.backdropPath, overview: c.overview, seasonNumbers: c.seasonNumbers,
      acquiring: Boolean(status) || c.action.state === "active_workflow",
      ...(status ? { acquisitionStatus: status } : {}),
      actionState: c.action.state, actionLabel: c.action.label, actionDisabled: c.action.disabled, inLibrary: false,
    });
    if (++extra === 8) break;
  }

  return NextResponse.json<DualSearchResponse>({
    query: q,
    external,
    interpretedQuery: searchView.state === "ready" ? searchView.interpretedQuery ?? null : null,
    providerError: searchView.state === "provider_error" ? searchView.providerError ?? "元数据服务暂时不可用" : null,
  });
}
