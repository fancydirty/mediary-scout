import { connection, NextResponse, type NextRequest } from "next/server";
import type {
  MediaType,
  TmdbEnrichedPerson,
  TmdbEnrichmentKind,
  TmdbEnrichmentRecord,
  TmdbPersonDetail,
  TmdbPersonKnownWork,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../../../lib/demo-mode";
import { managedFor, mediaDenial } from "../../../../../../lib/sync/v2-access";
import {
  fetchTmdbPersonDetails,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../../../lib/workflow-runtime";

const PERSON_CACHE_MAX_ENTRIES = 64;
const PERSON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PERSON_FETCH_TIMEOUT_MS = 2_500;
const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

interface CachedPersonEntry {
  detail: TmdbPersonDetail;
  expiresAt: number;
}

const personDetailCache = new Map<string, CachedPersonEntry>();

function readCachedPerson(key: string, nowMs: number): TmdbPersonDetail | null {
  const entry = personDetailCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    personDetailCache.delete(key);
    return null;
  }
  personDetailCache.delete(key);
  personDetailCache.set(key, entry);
  return entry.detail;
}

function writeCachedPerson(key: string, detail: TmdbPersonDetail, nowMs: number): void {
  personDetailCache.delete(key);
  personDetailCache.set(key, { detail, expiresAt: nowMs + PERSON_CACHE_TTL_MS });
  while (personDetailCache.size > PERSON_CACHE_MAX_ENTRIES) {
    const oldest = personDetailCache.keys().next().value;
    if (oldest === undefined) break;
    personDetailCache.delete(oldest);
  }
}

export function clearPersonDetailCacheForTests(): void {
  personDetailCache.clear();
}

export interface MediaPersonResponse {
  source: "cached" | "fetched" | "credit_only";
  person: {
    id: number;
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
  };
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function buildPersonPayload(
  credit: TmdbEnrichedPerson,
  detail: TmdbPersonDetail | null,
  source: MediaPersonResponse["source"],
): MediaPersonResponse {
  return {
    source,
    person: {
      id: credit.id,
      name: detail?.name || credit.name,
      originalName: detail?.originalName ?? null,
      role: credit.role,
      type: credit.type,
      profilePath: credit.profilePath ?? detail?.profilePath ?? null,
      biography: detail?.biography ?? null,
      birthday: detail?.birthday ?? null,
      placeOfBirth: detail?.placeOfBirth ?? null,
      knownForDepartment: detail?.knownForDepartment ?? null,
      knownFor: detail?.knownFor ?? [],
    },
  };
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string; personId: string }> },
) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE_HEADERS });
  }

  const repo = getWorkflowRepository();
  const denial = await mediaDenial(repo);
  if (denial) return denial;

  const managed = managedFor(repo);
  const signal = managed?.signal;
  const scope = managed?.mediaScope;
  const expectedScope = request.headers.get("X-Mediary-View");
  const changed = () =>
    NextResponse.json({ error: "partition_changed" }, { status: 403, headers: NO_STORE_HEADERS });
  if (expectedScope && expectedScope !== scope) return changed();

  const { tmdbId: rawTmdbId, personId: rawPersonId } = await context.params;
  const tmdbId = parsePositiveInt(rawTmdbId);
  const personId = parsePositiveInt(rawPersonId);
  if (!tmdbId || !personId) {
    return NextResponse.json({ error: "invalid_id" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const tRaw = request.nextUrl.searchParams.get("t");
  const typeHint: MediaType | undefined =
    tRaw === "movie" || tRaw === "tv" || tRaw === "anime" ? tRaw : undefined;
  const lookupKinds: TmdbEnrichmentKind[] = typeHint
    ? [typeHint === "movie" ? "movie" : "tv"]
    : ["tv", "movie"];

  let records: TmdbEnrichmentRecord[] = [];
  if (typeof repo.listTmdbEnrichments === "function") {
    try {
      records = await repo.listTmdbEnrichments(
        lookupKinds.map((tmdbKind) => ({ tmdbKind, tmdbId, seasonNumber: 0 })),
      );
    } catch {
      if (signal?.aborted || managed?.mediaScope !== scope) return changed();
      return NextResponse.json(
        { error: "repository_unavailable" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
  }

  if (signal?.aborted || managed?.mediaScope !== scope) return changed();

  // Security gate: ONLY allow fetching people who actually appear in this title's verified credits.
  let matchedKind: TmdbEnrichmentKind | null = null;
  let credit: TmdbEnrichedPerson | null = null;
  for (const record of records) {
    const found = record.titleData?.people?.find((item) => item.id === personId);
    if (found) {
      matchedKind = record.tmdbKind;
      credit = found;
      break;
    }
  }
  if (!credit || !matchedKind) {
    return NextResponse.json({ error: "person_not_found" }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const cacheKey = `${scope ?? "local"}\0zh-CN\0${matchedKind}\0${tmdbId}\0person:${personId}`;
  const nowMs = Date.now();
  const cached = readCachedPerson(cacheKey, nowMs);
  if (cached) {
    const lost = await mediaDenial(repo);
    if (lost || signal?.aborted || managed?.mediaScope !== scope) return lost ?? changed();
    return NextResponse.json<MediaPersonResponse>(
      buildPersonPayload(credit, cached, "cached"),
      { headers: NO_STORE_HEADERS },
    );
  }

  if (demo || process.env.MEDIA_TRACK_SEARCH_PROVIDER !== "tmdb") {
    return NextResponse.json<MediaPersonResponse>(
      buildPersonPayload(credit, null, "credit_only"),
      { headers: NO_STORE_HEADERS },
    );
  }

  let fetched: TmdbPersonDetail | null = null;
  try {
    const combinedSignal = signal ? AbortSignal.any([signal, request.signal]) : request.signal;
    fetched = await fetchTmdbPersonDetails(accountId, personId, {
      signal: combinedSignal,
      timeoutMs: PERSON_FETCH_TIMEOUT_MS,
    });
  } catch {
    fetched = null;
  }

  const lost = await mediaDenial(repo);
  if (lost || signal?.aborted || managed?.mediaScope !== scope) return lost ?? changed();

  if (fetched && fetched.id === personId) {
    writeCachedPerson(cacheKey, fetched, Date.now());
    return NextResponse.json<MediaPersonResponse>(
      buildPersonPayload(credit, fetched, "fetched"),
      { headers: NO_STORE_HEADERS },
    );
  }

  return NextResponse.json<MediaPersonResponse>(
    buildPersonPayload(credit, null, "credit_only"),
    { headers: NO_STORE_HEADERS },
  );
}
