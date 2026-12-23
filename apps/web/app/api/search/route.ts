import { managedFor, mediaDenial } from "../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../lib/demo-mode";
import { getSearchView } from "../../../lib/search-page";
import { titleLogicalKey, toMediaNamespace } from "@media-track/workflow/sync";
import { readViewerActivity } from "../../../lib/sync/viewer-activity";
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
  queueLabel?: string;
}

export type SearchItemStatus = Pick<DualSearchExternalItem, "id" | "inLibrary" | "libraryType" | "acquisitionStatus" | "queueLabel"> & {
  seasonNumbers?: number[];
};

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

  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;
  const signal = managedFor(repo)?.signal;
  const q = (request.nextUrl.searchParams.get("q") ?? "").trim();
  const rawW = request.nextUrl.searchParams.get("w")?.trim() || undefined;
  const statusKeys = new Set(request.nextUrl.searchParams.getAll("status"));
  if (statusKeys.size > 32 || [...statusKeys].some(key => !/^(movie|tv):[1-9]\d{0,14}$/.test(key))) {
    return NextResponse.json({ error: "invalid_status_keys" }, { status: 400 });
  }
  if (!q && !statusKeys.size) {
    return NextResponse.json<DualSearchResponse>({
      query: q,
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
  }

  const workspace = await resolveGlobalWorkspace(rawW);
  // An unknown explicit drive must not fall back to another account-wide or primary result.
  const unresolvedExplicitDrive = Boolean(rawW) && workspace.connectedStorageId !== rawW;
  if (unresolvedExplicitDrive) {
    if (statusKeys.size) return NextResponse.json({ error: "unknown_drive" }, { status: 404 });
    return NextResponse.json<DualSearchResponse>({
      query: q,
      external: [],
      interpretedQuery: null,
      providerError: null,
    });
  }

  const storageId = workspace.connectedStorageId ?? undefined;
  await ensureDemoSeeded(repo);
  const [searchView, states, inProgress, viewer] = await Promise.all([
    statusKeys.size ? null : getSearchView(q, storageId),
    repo.listTrackedSeasonStates({ accountId, connectedStorageId: storageId ?? null }),
    getInProgressTitles(storageId, { fetchPosters: false }),
    readViewerActivity(repo, accountId, storageId, true),
  ]);
  if (signal?.aborted) {
    return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }

  const active = new Map(inProgress.map(t => [titleLogicalKey(toMediaNamespace(t.type), t.tmdbId), t.status]));
  const labels = new Map<string, string>();
  for (const run of viewer?.active ?? []) {
    if (run.kind === "replace_request") continue;
    const key = titleLogicalKey(toMediaNamespace(run.type), run.tmdbId);
    if (active.get(key) === "running") continue;
    active.set(key, run.status);
    if (run.queueLabel) labels.set(key, run.queueLabel);
    else labels.delete(key);
  }
  const progress = (id: string) => {
    const acquisitionStatus = active.get(id);
    const queueLabel = labels.get(id);
    return { ...(acquisitionStatus && { acquisitionStatus }), ...(queueLabel && { queueLabel }) };
  };
  if (!searchView) {
    // A queue update only needs local state. Keep the selected row and provider rankings intact.
    const statuses = new Map<string, SearchItemStatus>();
    for (const id of statusKeys) {
      statuses.set(id, { id, inLibrary: false, ...progress(id) });
    }
    for (const { title, season } of states) {
      const row = statuses.get(titleLogicalKey(toMediaNamespace(title.type), title.tmdbId));
      if (!row) continue;
      row.inLibrary = true;
      row.libraryType = title.type;
      if (title.type === "movie") continue;
      row.seasonNumbers ??= [];
      if (!row.seasonNumbers.includes(season.seasonNumber)) row.seasonNumbers.push(season.seasonNumber);
    }
    for (const row of statuses.values()) row.seasonNumbers?.sort((a, b) => a - b);
    return NextResponse.json([...statuses.values()]);
  }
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
      acquiring: Boolean(status), ...progress(key),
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
      ...progress(key),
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
