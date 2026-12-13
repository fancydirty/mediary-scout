import { loadCueWorkspace, loadCueWorkspacePrefix, legacyMemoryRecords, mergeWorkspaceNotes, type CueWorkspaceFileRecord } from "../cue/cue-workspace";
import { readRulesSection } from "../cue/workspace-memory";
import { createHash } from "node:crypto";
import { generateText, type LanguageModel } from "ai";
import {
  createAgentModel,
  llmConfigError,
  type NotificationEvent,
  type PlaybackProgress,
  type ReasoningProviderOptions,
  type TmdbAccess,
  type TrackedSeasonState,
  type UserMemoryRecord,
  type WorkflowRepository,
} from "@media-track/workflow";
import { z } from "zod";
import { isCinemaEntryPlayable, type CinemaPosterEntry } from "../cinema-library";
import type { CueBrainDocRecord } from "../cue/brain-files";
import { isDemoMode } from "../demo-mode";
import {
  getAccountScopedSettings,
  getTmdbAccesses,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import { indexBackdrops, readFeedEnrichment, tmdbArtworkPath } from "./artwork";
import type { CollectionItemLiveStatus } from "./collections";

export const CUE_FEED_EDITION_SETTING_KEY = "cue:feed:edition";
export const CUE_FEED_DISMISSED_SETTING_KEY = "cue:feed:dismissed";
const MAX_DISMISSED_KEYS = 200;
const TMDB_HOP_TIMEOUT_MS = 4500;
const STEP1_ANGLE_TIMEOUT_MS = 18_000;
const STEP2_SELECTION_TIMEOUT_MS = 25_000;
const EDITION_PROVIDER_NAME = "mediary-cue-edition";
const MAX_CANDIDATE_POOL_SIZE = 20;
const MAX_CANDIDATES_PER_SEED_IN_POOL = 3;

const activeEditionControllers = new Map<string, AbortController>();

export function cancelBackgroundEditionForLiveTurn(accountId: string): void {
  const key = accountId.trim();
  if (!key) return;
  const active = activeEditionControllers.get(key);
  if (active) {
    activeEditionControllers.delete(key);
    const reason = new Error("Background edition curation preempted by live chat turn");
    reason.name = "AbortError";
    active.abort(reason);
  }
}

export const CueEditionSourceSchema = z.enum(["llm", "fallback"]);
export type CueEditionSource = z.infer<typeof CueEditionSourceSchema>;

export const CueEditionUnitSchema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  title: z.string().trim().min(1).max(160),
  year: z.number().int().nullable(),
  posterPath: z.string().nullable(),
  backdropPath: z.string().nullable().optional(),
  voteAverage: z.number().nullable().optional(),
  anchorLabel: z.string().trim().min(1).max(48),
  reason: z.string().trim().min(1).max(260),
});

export const StoredCueEditionSchema = z.object({
  generatedAt: z.string(),
  issueDate: z.string().optional(),
  stateFingerprint: z.string(),
  source: CueEditionSourceSchema.optional(),
  units: z.array(CueEditionUnitSchema).max(8),
});

export type CueEditionUnit = z.infer<typeof CueEditionUnitSchema>;
export type StoredCueEdition = z.infer<typeof StoredCueEditionSchema>;

export interface CueEditionUnitWithStatus extends CueEditionUnit {
  liveStatus: CollectionItemLiveStatus;
}

export interface CueEditionView {
  generatedAt: string | null;
  issueDate?: string | undefined;
  stateFingerprint: string;
  source?: CueEditionSource | undefined;
  units: CueEditionUnitWithStatus[];
}

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function toShanghaiIssueDate(nowIso?: string | undefined): string {
  const parsedMs = nowIso ? Date.parse(nowIso) : Date.now();
  const date = Number.isFinite(parsedMs) ? new Date(parsedMs) : new Date();
  const parts = SHANGHAI_DATE_FORMATTER.formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function parseDismissedEditionKeys(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!/^(?:movie|tv):\d+$/.test(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out.slice(-MAX_DISMISSED_KEYS);
  } catch {
    return [];
  }
}

export function parseStoredCueEdition(raw: string | null | undefined): StoredCueEdition | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = StoredCueEditionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function computeCueEditionStateFingerprint(input: {
  trackedStates: readonly TrackedSeasonState[];
  notifications?: readonly Pick<NotificationEvent, "id" | "kind">[] | undefined;
  workspaceFiles?: readonly CueWorkspaceFileRecord[];
  brainDocs?: readonly Pick<CueBrainDocRecord, "id" | "updatedAt" | "content">[];
  memories?: readonly Pick<UserMemoryRecord, "key" | "updatedAt" | "content">[];
  nowIso?: string | undefined;
}): string {
  const issueDate = toShanghaiIssueDate(input.nowIso);

  const titleSetSig = [
    ...new Set(input.trackedStates.map((s) => `${s.title.type}:${s.title.tmdbId}`)),
  ]
    .sort()
    .join("|");

  const brainSig = (input.brainDocs ?? [])
    .filter((d) => d.id === "user" || d.id === "proactive")
    .map(
      (d) =>
        `${d.id}:${d.updatedAt ?? "default"}:${createHash("sha256")
          .update(d.content, "utf8")
          .digest("hex")
          .slice(0, 12)}`,
    )
    .sort()
    .join("|");

  const memSig = (input.memories ?? [])
    .map((m) => `${m.key}:${m.updatedAt}:${m.content.slice(0, 48)}`)
    .sort()
    .join("|");

  const workspaceSig = (input.workspaceFiles ?? [])
    .filter((f) => f.path === "SOUL.md" || f.path === "MEMORY.md" || f.kind === "memory")
    .map((f) => `${f.path}:${f.readToken}`)
    .sort()
    .join("|");
  return createHash("sha256")
    .update([issueDate, titleSetSig, brainSig, memSig, workspaceSig].join("\n"), "utf8")
    .digest("hex")
    .slice(0, 16);
}

interface TmdbListRawItem {
  id?: unknown;
  title?: unknown;
  name?: unknown;
  release_date?: unknown;
  first_air_date?: unknown;
  poster_path?: unknown;
  backdrop_path?: unknown;
  overview?: unknown;
  vote_average?: unknown;
  vote_count?: unknown;
  genre_ids?: unknown;
  adult?: unknown;
  origin_country?: unknown;
  original_language?: unknown;
}

export interface EditionCandidateItem {
  key: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  overview: string;
  voteAverage: number | null;
  genreIds: number[];
  defaultAnchorLabel: string;
  seedGroupKey: string;
  isUnplayedLibraryGem: boolean;
}

const AVOID_GENRE_RULES: ReadonlyArray<{ pattern: RegExp; movieGenres: number[]; tvGenres: number[] }> = [
  // Movie genre 27 = Horror. Never map TV 9648 (Mystery/悬疑) to horror — LLM judges TV tone semantically!
  { pattern: /^(?!.*(?:喜欢|爱看|除了)).*(?:恐怖|鬼片|惊吓|血腥)/, movieGenres: [27], tvGenres: [] },
  { pattern: /^(?!.*(?:喜欢|爱看|除了)).*(?:真人秀|综艺)/, movieGenres: [], tvGenres: [10764, 10767] },
];

const TASTE_MOVIE_GENRE_RULES: ReadonlyArray<{
  positive: RegExp;
  negated: RegExp;
  genreId: number;
  label: string;
}> = [
  { positive: /科幻|太空|赛博/, negated: /(?:不|别|少|厌|拒).{0,6}(?:科幻|太空|赛博)/, genreId: 878, label: "契合你的科幻偏好" },
  { positive: /悬疑|推理|迷雾/, negated: /(?:不|别|少|厌|拒).{0,6}(?:悬疑|推理|迷雾)/, genreId: 9648, label: "契合你的悬疑推理偏好" },
  { positive: /犯罪|黑帮|刑侦|警匪/, negated: /(?:不|别|少|厌|拒).{0,6}(?:犯罪|黑帮|刑侦|警匪)/, genreId: 80, label: "契合你的犯罪题材偏好" },
  { positive: /动画|番剧|二次元/, negated: /(?:不|别|少|厌|拒).{0,6}(?:动画|番剧|二次元)/, genreId: 16, label: "契合你的动画审美" },
  { positive: /纪录|纪实/, negated: /(?:不|别|少|厌|拒).{0,6}(?:纪录|纪实)/, genreId: 99, label: "契合你的纪实偏好" },
  { positive: /喜剧|轻松|解压/, negated: /(?:不|别|少|厌|拒).{0,6}(?:喜剧|轻松|解压)/, genreId: 35, label: "适合轻松解压夜晚" },
  { positive: /历史|传记|年代/, negated: /(?:不|别|少|厌|拒).{0,6}(?:历史|传记|年代)/, genreId: 36, label: "契合你的历史叙事偏好" },
];

export function deriveGenreFiltersFromMemories(files: CueWorkspaceFileRecord[]): {
  avoidMovieGenres: Set<number>;
  avoidTvGenres: Set<number>;
  avoidKeywords: string[];
  preferredMovieGenre: { id: number; label: string } | null;
} {
  const avoidMovieGenres = new Set<number>();
  const avoidTvGenres = new Set<number>();
  const avoidKeywords: string[] = [];
  let preferredMovieGenre: { id: number; label: string } | null;
  preferredMovieGenre = null;

  for (const mem of legacyMemoryRecords(files, "")) {
    if (mem.key.startsWith("avoid:")) {
      for (const rule of AVOID_GENRE_RULES) {
        if (rule.pattern.test(mem.content)) {
          for (const g of rule.movieGenres) avoidMovieGenres.add(g);
          for (const g of rule.tvGenres) avoidTvGenres.add(g);
        }
      }
      // Only hard-exclude exact title matches recorded by explicit user dismissal (`avoid:ed_*`),
      // leaving nuanced prose memories to the LLM curator's semantic judgment.
      if (mem.content.startsWith("少推《")) {
        const quoted = mem.content.match(/《([^》]{1,40})》/g);
        if (quoted) {
          for (const q of quoted) {
            const clean = q.slice(1, -1).trim();
            if (clean) avoidKeywords.push(clean.toLowerCase());
          }
        }
      }
    } else if (mem.key.startsWith("taste:") && !preferredMovieGenre) {
      for (const rule of TASTE_MOVIE_GENRE_RULES) {
        if (rule.positive.test(mem.content) && !rule.negated.test(mem.content)) {
          preferredMovieGenre = { id: rule.genreId, label: rule.label };
          break;
        }
      }
    }
  }

  return { avoidMovieGenres, avoidTvGenres, avoidKeywords, preferredMovieGenre };
}

async function fetchTmdbPathWithAccesses(
  pathAndQuery: string,
  accesses: readonly TmdbAccess[],
  fetchImpl: typeof fetch,
): Promise<{ results?: TmdbListRawItem[] } | null> {
  if (accesses.length === 0) return null;
  const normalizedPath = pathAndQuery.replace(/^\/+/, "");
  // Hard invariant: never call generic trending waterhose endpoints.
  if (normalizedPath.startsWith("trending/")) {
    return null;
  }

  for (const access of accesses) {
    const base = access.baseURL.replace(/\/+$/, "");
    const url = `${base}/${normalizedPath}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (access.readToken?.trim()) {
      headers.Authorization = `Bearer ${access.readToken.trim()}`;
    }
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(TMDB_HOP_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as unknown;
      if (json && typeof json === "object" && !Array.isArray(json)) {
        return json as { results?: TmdbListRawItem[] };
      }
    } catch {
      // Try next TMDB access channel in order
    }
  }
  return null;
}

export interface LibrarySeed {
  tmdbId: number;
  tmdbKind: "movie" | "tv";
  mediaKind: "movie" | "tv" | "anime";
  title: string;
  year: number | null;
}

function normalizeFranchiseStem(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(
      /(?:[\s:：·\-—_]+(?:part\s*\d+|season\s*\d+|第[一二三四五六七八九十\d]+[季部篇章]|剧场版|完结篇|最终章|[ivx]+|\d+))+$/gi,
      "",
    )
    .replace(/\s+\d+$/, "")
    .trim();
  return cleaned.length >= 2 ? cleaned : title.trim().toLowerCase();
}

export function selectEditionSeeds(
  trackedStates: readonly TrackedSeasonState[],
  progressRows: readonly PlaybackProgress[],
  maxSeeds = 4,
): LibrarySeed[] {
  if (maxSeeds <= 0) return [];
  const titleByKey = new Map<string, LibrarySeed>();
  const obtainedByKey = new Set<string>();

  for (const st of trackedStates) {
    const tmdbKind: "movie" | "tv" = st.title.type === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${st.title.tmdbId}`;
    if (!titleByKey.has(key)) {
      titleByKey.set(key, {
        tmdbId: st.title.tmdbId,
        tmdbKind,
        mediaKind: st.title.type,
        title: st.title.title,
        year: st.title.year ?? null,
      });
    }
    if (st.episodes.some((ep) => ep.obtained)) {
      obtainedByKey.add(key);
    }
  }

  const lastPlayedAtByKey = new Map<string, string>();
  for (const row of progressRows) {
    const tmdbKind: "movie" | "tv" = row.mediaType === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${row.tmdbId}`;
    const prev = lastPlayedAtByKey.get(key) ?? "";
    const cur = row.lastPlayedAt ?? "";
    if (!lastPlayedAtByKey.has(key) || cur > prev) {
      lastPlayedAtByKey.set(key, cur);
    }
  }

  const eligible: Array<{ seed: LibrarySeed; key: string; playedAt: string | null }> = [];
  for (const [key, seed] of titleByKey.entries()) {
    const playedAt = lastPlayedAtByKey.get(key) ?? null;
    if (playedAt !== null || obtainedByKey.has(key)) {
      eligible.push({ seed, key, playedAt });
    }
  }

  eligible.sort((a, b) => {
    const aHasPlay = a.playedAt !== null ? 1 : 0;
    const bHasPlay = b.playedAt !== null ? 1 : 0;
    if (aHasPlay !== bHasPlay) return bHasPlay - aHasPlay;
    if (a.playedAt && b.playedAt && a.playedAt !== b.playedAt) {
      return b.playedAt.localeCompare(a.playedAt);
    }
    return 0;
  });

  // Group by mediaKind ("movie" | "tv" | "anime") to spread seeds across formats,
  // ordered by whichever mediaKind has the freshest activity first.
  const kindOrder: Array<"movie" | "tv" | "anime"> = [];
  const buckets = new Map<"movie" | "tv" | "anime", LibrarySeed[]>();
  for (const item of eligible) {
    const kind = item.seed.mediaKind;
    let bucket = buckets.get(kind);
    if (!bucket) {
      bucket = [];
      buckets.set(kind, bucket);
      kindOrder.push(kind);
    }
    bucket.push(item.seed);
  }

  const chosen: LibrarySeed[] = [];
  const usedKeys = new Set<string>();
  const usedStems = new Set<string>();

  // Pass 1: round-robin across media types while avoiding duplicate franchise stems
  const cursors = new Map<"movie" | "tv" | "anime", number>(kindOrder.map((k) => [k, 0]));
  let progressed = true;
  while (chosen.length < maxSeeds && progressed) {
    progressed = false;
    for (const kind of kindOrder) {
      if (chosen.length >= maxSeeds) break;
      const bucket = buckets.get(kind) ?? [];
      let cursor = cursors.get(kind) ?? 0;
      while (cursor < bucket.length) {
        const cand = bucket[cursor]!;
        cursor += 1;
        const key = `${cand.tmdbKind}:${cand.tmdbId}`;
        const stem = normalizeFranchiseStem(cand.title);
        if (usedKeys.has(key) || usedStems.has(stem)) continue;
        usedKeys.add(key);
        usedStems.add(stem);
        chosen.push(cand);
        progressed = true;
        break;
      }
      cursors.set(kind, cursor);
    }
  }

  // Pass 2: backfill remaining slots if library mostly consists of one franchise
  if (chosen.length < maxSeeds) {
    for (const item of eligible) {
      if (chosen.length >= maxSeeds) break;
      if (usedKeys.has(item.key)) continue;
      usedKeys.add(item.key);
      chosen.push(item.seed);
    }
  }

  return chosen;
}

function buildLibraryViewingSummary(
  trackedStates: readonly TrackedSeasonState[],
  progressRows: readonly PlaybackProgress[],
  maxTitles = 30,
): string {
  interface SummaryEntry {
    key: string;
    tmdbId: number;
    mediaKind: "movie" | "tv" | "anime";
    title: string;
    year: number | null;
    lastPlayedAt: string | null;
    played: boolean;
    obtained: boolean;
  }

  const byKey = new Map<string, SummaryEntry>();
  for (const st of trackedStates) {
    const tmdbKind = st.title.type === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${st.title.tmdbId}`;
    const hasObtained = st.episodes.some((ep) => ep.obtained);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        tmdbId: st.title.tmdbId,
        mediaKind: st.title.type,
        title: st.title.title,
        year: st.title.year ?? null,
        lastPlayedAt: null,
        played: false,
        obtained: hasObtained,
      });
    } else if (hasObtained) {
      existing.obtained = true;
    }
  }

  for (const row of progressRows) {
    const tmdbKind = row.mediaType === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${row.tmdbId}`;
    const entry = byKey.get(key);
    if (entry) {
      if (
        row.lastPlayedAt &&
        (!entry.lastPlayedAt || row.lastPlayedAt > entry.lastPlayedAt)
      ) {
        entry.lastPlayedAt = row.lastPlayedAt;
      }
      if (row.played || row.positionTicks > 0) {
        entry.played = true;
      }
    }
  }

  const all = [...byKey.values()].sort((a, b) => {
    if (a.played !== b.played) return a.played ? -1 : 1;
    if (a.lastPlayedAt && b.lastPlayedAt && a.lastPlayedAt !== b.lastPlayedAt) {
      return b.lastPlayedAt.localeCompare(a.lastPlayedAt);
    }
    if (a.obtained !== b.obtained) return a.obtained ? -1 : 1;
    return (b.year ?? 0) - (a.year ?? 0);
  });

  if (all.length === 0) return "（片库暂空）";

  // Interleave across movie / tv / anime so up to 30 titles represent all media types fairly
  const byKind: Record<"movie" | "tv" | "anime", SummaryEntry[]> = {
    movie: [],
    tv: [],
    anime: [],
  };
  for (const item of all) {
    byKind[item.mediaKind].push(item);
  }
  const activeKinds = (["movie", "tv", "anime"] as const).filter(
    (k) => byKind[k].length > 0,
  );
  const selected: SummaryEntry[] = [];
  let idx = 0;
  while (selected.length < maxTitles) {
    let addedInRound = false;
    for (const k of activeKinds) {
      if (selected.length >= maxTitles) break;
      const item = byKind[k][idx];
      if (item) {
        selected.push(item);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    idx += 1;
  }

  return selected
    .map((e) => {
      const kindLabel =
        e.mediaKind === "movie" ? "电影" : e.mediaKind === "anime" ? "动画" : "剧集";
      const statusLabel = e.played ? "近期观看" : e.obtained ? "片库已收" : "追更中";
      return `- [tmdbId=${e.tmdbId}, ${kindLabel}] 《${e.title}》(${e.year ?? "未知年份"}) · ${statusLabel}`;
    })
    .join("\n");
}

export interface CuratorialAngle {
  angleLabel: string;
  mediaKind: "movie" | "tv" | "anime";
  seedTmdbId: number | null;
  withGenres: number[];
  withoutGenres: number[];
  originalLanguage: string | null;
  minYear: number | null;
  maxYear: number | null;
  sortBy:
    | "vote_average.desc"
    | "popularity.desc"
    | "primary_release_date.desc"
    | "first_air_date.desc";
}

function normalizeMovieGenreId(id: number): number {
  if (id === 10765) return 878;
  if (id === 10759) return 28;
  if (id === 10768) return 10752;
  return id;
}

function normalizeTvGenreId(id: number): number {
  if (id === 878 || id === 14) return 10765;
  if (id === 28 || id === 12) return 10759;
  if (id === 10752) return 10768;
  return id;
}

function parseCuratorialAngles(rawText: string): CuratorialAngle[] {
  const obj = extractJsonObject(rawText);
  if (!obj || !Array.isArray(obj.angles)) return [];
  const out: CuratorialAngle[] = [];

  for (const raw of obj.angles) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const mediaKind =
      r.mediaKind === "movie" || r.mediaKind === "tv" || r.mediaKind === "anime"
        ? r.mediaKind
        : null;
    if (!mediaKind) continue;

    const rawLabel = typeof r.angleLabel === "string" ? r.angleLabel.trim() : "";
    const angleLabel = (rawLabel || "精选策展切面").slice(0, 24);
    const seedTmdbId =
      typeof r.seedTmdbId === "number" && Number.isInteger(r.seedTmdbId) && r.seedTmdbId > 0
        ? r.seedTmdbId
        : null;

    const withGenres = Array.isArray(r.withGenres)
      ? [
          ...new Set(
            r.withGenres
              .filter((g): g is number => typeof g === "number" && Number.isInteger(g) && g > 0)
              .map((g) =>
                mediaKind === "movie" ? normalizeMovieGenreId(g) : normalizeTvGenreId(g),
              ),
          ),
        ]
      : [];

    const withoutGenres = Array.isArray(r.withoutGenres)
      ? [
          ...new Set(
            r.withoutGenres
              .filter((g): g is number => typeof g === "number" && Number.isInteger(g) && g > 0)
              .map((g) =>
                mediaKind === "movie" ? normalizeMovieGenreId(g) : normalizeTvGenreId(g),
              ),
          ),
        ]
      : [];

    const originalLanguage =
      typeof r.originalLanguage === "string" && /^[a-z]{2}$/i.test(r.originalLanguage.trim())
        ? r.originalLanguage.trim().toLowerCase()
        : null;

    const minYear =
      typeof r.minYear === "number" &&
      Number.isInteger(r.minYear) &&
      r.minYear >= 1920 &&
      r.minYear <= 2030
        ? r.minYear
        : null;
    const maxYear =
      typeof r.maxYear === "number" &&
      Number.isInteger(r.maxYear) &&
      r.maxYear >= 1920 &&
      r.maxYear <= 2030 &&
      (minYear === null || r.maxYear >= minYear)
        ? r.maxYear
        : null;

    const sortBy =
      r.sortBy === "popularity.desc" ||
      r.sortBy === "primary_release_date.desc" ||
      r.sortBy === "first_air_date.desc" ||
      r.sortBy === "vote_average.desc"
        ? r.sortBy
        : "vote_average.desc";

    out.push({
      angleLabel,
      mediaKind,
      seedTmdbId,
      withGenres,
      withoutGenres,
      originalLanguage,
      minYear,
      maxYear,
      sortBy,
    });
    if (out.length >= 4) break;
  }

  return out;
}

async function planCuratorialAnglesWithLlm(input: {
  model: LanguageModel;
  soulDoc: string;
  userDoc: string;
  proactiveDoc: string;
  memories: ReadonlyArray<Pick<UserMemoryRecord, "key" | "content"> & { path?: string; title?: string }>;
  librarySummary: string;
  providerOptions?: ReasoningProviderOptions | undefined;
  signal?: AbortSignal | undefined;
}): Promise<CuratorialAngle[]> {
  const memoryLines =
    input.memories.length > 0
      ? input.memories
          .slice(0, 30)
          .map((m) => `- [${m.title ? `${m.title} · ${m.key.split(":")[0]}` : m.key}] ${m.content}`)
          .join("\n")
      : "（暂无已记录记忆）";

  const timeoutSig = AbortSignal.timeout(STEP1_ANGLE_TIMEOUT_MS);
  const res = await generateText({
    model: input.model,
    abortSignal: input.signal ? AbortSignal.any([timeoutSig, input.signal]) : timeoutSig,
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    system: [
      "你是懂主人口味的私人看片搭子「影伴 Cue」，在给今天的片单想几个选片方向。",
      "参考主人的记忆、口味和片库，想 3 到 4 个不重样的方向：既有主人平常爱看的，也有值得试试的。兼顾 movie / tv / anime，跳过主人在 `<memories>` 里明确不想看的类别。",
      "TMDB 类型 ID 速查：",
      "- Movie (`mediaKind: \"movie\"`): 878 科幻, 9648 悬疑, 80 犯罪, 53 惊悚, 18 剧情, 35 喜剧, 16 动画, 99 纪录, 36 历史, 14 奇幻, 28 动作, 12 冒险, 10749 爱情, 10752 战争, 27 恐怖",
      "- TV / Anime (`mediaKind: \"tv\" | \"anime\"`): 10765 科幻奇幻, 9648 悬疑, 80 犯罪, 18 剧情, 35 喜剧, 16 动画, 99 纪录, 10759 动作冒险, 10768 战争政治",
      "规则：",
      "1. `angleLabel` 为 6–16 字，像跟朋友聊片时说的短标签（如「越看越上头的法庭心理战」「下班放松看的轻快喜剧」「一口气刷完的封闭悬疑」「旅途余韵很长的公路番」）。不用影评术语，不要套「强在……：」开头，也不要写「关联自…」。",
      "2. `mediaKind` 取值仅限 `\"movie\"`、`\"tv\"` 或 `\"anime\"`（选 `\"anime\"` 时系统自动限定日本动画 `with_genres=16&with_original_language=ja`）。",
      "3. 主人在 `<memories>` 中明确排斥的类型必须写入 `withoutGenres`。",
      "4. `seedTmdbId` 可选填 `<library_summary>` 中某部代表作的整数 `tmdbId`（无需关联单部作品时填 `null`）。",
      '只输出严格 JSON：{"angles":[{"angleLabel":"越看越上头的法庭心理战","mediaKind":"movie","seedTmdbId":null,"withGenres":[18,53],"withoutGenres":[27],"originalLanguage":"en","minYear":2010,"maxYear":2026,"sortBy":"vote_average.desc"}]}',
    ].join("\n"),
    prompt: [
      `<soul_principles>\n${input.soulDoc.slice(0, 800)}\n</soul_principles>`,
      `<user_profile>\n${input.userDoc.slice(0, 1200)}\n</user_profile>`,
      `<proactive_boundaries>\n${input.proactiveDoc.slice(0, 800)}\n</proactive_boundaries>`,
      `<memories>\n${memoryLines}\n</memories>`,
      `<library_summary>\n${input.librarySummary}\n</library_summary>`,
    ].join("\n\n"),
  });

  return parseCuratorialAngles(res.text);
}

function buildFallbackDiscoverAngles(input: {
  avoidMovieGenres: ReadonlySet<number>;
  avoidTvGenres: ReadonlySet<number>;
  preferredMovieGenre: { id: number; label: string } | null;
}): CuratorialAngle[] {
  const angles: CuratorialAngle[] = [
    {
      angleLabel: input.preferredMovieGenre?.label ?? "口碑精选 · 高分电影",
      mediaKind: "movie",
      seedTmdbId: null,
      withGenres:
        input.preferredMovieGenre && !input.avoidMovieGenres.has(input.preferredMovieGenre.id)
          ? [input.preferredMovieGenre.id]
          : [],
      withoutGenres: [...input.avoidMovieGenres],
      originalLanguage: null,
      minYear: null,
      maxYear: null,
      sortBy: "vote_average.desc",
    },
    {
      angleLabel: "口碑精选 · 高分剧集",
      mediaKind: "tv",
      seedTmdbId: null,
      withGenres: [],
      withoutGenres: [...new Set([...input.avoidTvGenres, 16])],
      originalLanguage: null,
      minYear: null,
      maxYear: null,
      sortBy: "vote_average.desc",
    },
  ];

  if (!input.avoidMovieGenres.has(16) && !input.avoidTvGenres.has(16)) {
    angles.push({
      angleLabel: "口碑精选 · 高分动画",
      mediaKind: "anime",
      seedTmdbId: null,
      withGenres: [16],
      withoutGenres: [...input.avoidTvGenres],
      originalLanguage: "ja",
      minYear: null,
      maxYear: null,
      sortBy: "vote_average.desc",
    });
  }

  return angles;
}

function buildAngleDiscoverQuery(
  angle: CuratorialAngle,
  avoidMovieGenres: ReadonlySet<number>,
  avoidTvGenres: ReadonlySet<number>,
): { pathAndQuery: string; tmdbKind: "movie" | "tv"; channelMediaKind: "movie" | "tv" | "anime" } {
  if (angle.mediaKind === "movie") {
    const sortBy =
      angle.sortBy === "popularity.desc" || angle.sortBy === "primary_release_date.desc"
        ? angle.sortBy
        : "vote_average.desc";
    const params = new URLSearchParams({
      language: "zh-CN",
      sort_by: sortBy,
      "vote_count.gte": "150",
      "vote_average.gte": "7.2",
      include_adult: "false",
      page: "1",
    });
    const allowedWith = angle.withGenres.filter((g) => !avoidMovieGenres.has(g));
    if (allowedWith.length > 0) {
      params.set(
        "with_genres",
        allowedWith.length <= 2 ? allowedWith.join(",") : allowedWith.join("|"),
      );
    }
    const withoutSet = new Set<number>([...avoidMovieGenres, ...angle.withoutGenres]);
    if (withoutSet.size > 0) {
      params.set("without_genres", [...withoutSet].join(","));
    }
    if (angle.originalLanguage) {
      params.set("with_original_language", angle.originalLanguage);
    }
    if (angle.minYear) {
      params.set("primary_release_date.gte", `${angle.minYear}-01-01`);
    }
    if (angle.maxYear) {
      params.set("primary_release_date.lte", `${angle.maxYear}-12-31`);
    }
    return {
      pathAndQuery: `discover/movie?${params.toString()}`,
      tmdbKind: "movie",
      channelMediaKind: "movie",
    };
  }

  const sortBy =
    angle.sortBy === "popularity.desc" || angle.sortBy === "first_air_date.desc"
      ? angle.sortBy
      : "vote_average.desc";
  const params = new URLSearchParams({
    language: "zh-CN",
    sort_by: sortBy,
    "vote_count.gte": "80",
    "vote_average.gte": angle.mediaKind === "anime" ? "7.5" : "7.4",
    include_adult: "false",
    page: "1",
  });

  if (angle.mediaKind === "anime") {
    const extraGenres = angle.withGenres.filter(
      (g) => g !== 16 && !avoidTvGenres.has(g),
    );
    const animeGenres = [16, ...extraGenres.slice(0, 1)];
    params.set("with_genres", animeGenres.join(","));
    params.set("with_original_language", "ja");
    const withoutSet = new Set<number>(
      [...avoidTvGenres, ...angle.withoutGenres].filter((g) => g !== 16),
    );
    if (withoutSet.size > 0) {
      params.set("without_genres", [...withoutSet].join(","));
    }
  } else {
    const allowedWith = angle.withGenres.filter((g) => !avoidTvGenres.has(g));
    if (allowedWith.length > 0) {
      params.set(
        "with_genres",
        allowedWith.length <= 2 ? allowedWith.join(",") : allowedWith.join("|"),
      );
    }
    const withoutSet = new Set<number>([...avoidTvGenres, ...angle.withoutGenres]);
    if (withoutSet.size > 0) {
      params.set("without_genres", [...withoutSet].join(","));
    }
    if (angle.originalLanguage) {
      params.set("with_original_language", angle.originalLanguage);
    }
  }

  if (angle.minYear) {
    params.set("first_air_date.gte", `${angle.minYear}-01-01`);
  }
  if (angle.maxYear) {
    params.set("first_air_date.lte", `${angle.maxYear}-12-31`);
  }

  return {
    pathAndQuery: `discover/tv?${params.toString()}`,
    tmdbKind: "tv",
    channelMediaKind: angle.mediaKind,
  };
}

function parseRawTmdbCandidate(
  raw: TmdbListRawItem,
  tmdbKind: "movie" | "tv",
  defaultAnchorLabel: string,
  seedGroupKey: string,
  channelMediaKind?: "movie" | "tv" | "anime" | undefined,
): EditionCandidateItem | null {
  if (raw.adult === true) return null;
  const tmdbId = typeof raw.id === "number" && Number.isInteger(raw.id) && raw.id > 0 ? raw.id : null;
  if (!tmdbId) return null;
  const rawTitle =
    tmdbKind === "movie"
      ? typeof raw.title === "string"
        ? raw.title.trim()
        : ""
      : typeof raw.name === "string"
        ? raw.name.trim()
        : "";
  if (!rawTitle) return null;

  const dateStr =
    tmdbKind === "movie"
      ? typeof raw.release_date === "string"
        ? raw.release_date
        : ""
      : typeof raw.first_air_date === "string"
        ? raw.first_air_date
        : "";
  const yearMatch = /^(\d{4})/.exec(dateStr.trim());
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const posterPath =
    typeof raw.poster_path === "string" && raw.poster_path.startsWith("/")
      ? raw.poster_path
      : null;
  const overview = typeof raw.overview === "string" ? raw.overview.trim() : "";
  const voteAverage =
    typeof raw.vote_average === "number" && Number.isFinite(raw.vote_average) && raw.vote_average > 0
      ? Math.round(raw.vote_average * 10) / 10
      : null;
  const genreIds = Array.isArray(raw.genre_ids)
    ? raw.genre_ids.filter((g): g is number => typeof g === "number" && Number.isInteger(g))
    : [];

  const isAnime =
    tmdbKind === "tv" &&
    (channelMediaKind === "anime" ||
      (genreIds.includes(16) &&
        ((Array.isArray(raw.origin_country) && raw.origin_country.includes("JP")) ||
          raw.original_language === "ja")));

  return {
    key: `${tmdbKind}:${tmdbId}`,
    tmdbId,
    mediaType: isAnime ? "anime" : tmdbKind,
    title: rawTitle,
    year,
    posterPath,
    backdropPath: tmdbArtworkPath(raw.backdrop_path),
    overview,
    voteAverage,
    genreIds,
    defaultAnchorLabel,
    seedGroupKey,
    isUnplayedLibraryGem: false,
  };
}

/**
 * Deterministic Hard Diversity Gate (Grill 5):
 * Enforces strictly `<= 1` unit per `seed:<kind>:<tmdbId>` anchor (and per `关联自《...》` label)
 * and `<= 1` `isUnplayedLibraryGem` across both LLM editorial picks and fallback picks.
 */
export function enforceEditionDiversityQuota<
  T extends {
    seedGroupKey: string;
    isUnplayedLibraryGem: boolean;
    anchorLabel: string;
  },
>(items: readonly T[], maxUnits: number): T[] {
  const out: T[] = [];
  const usedSeedGroups = new Set<string>();
  const usedSeedAnchorTitles = new Set<string>();
  let usedLibraryGem = false;

  for (const item of items) {
    if (out.length >= maxUnits) break;
    if (item.isUnplayedLibraryGem || item.seedGroupKey === "library_gem") {
      if (usedLibraryGem) continue;
    }
    if (item.seedGroupKey.startsWith("seed:")) {
      if (usedSeedGroups.has(item.seedGroupKey)) continue;
    }
    const seedTitleMatch = /^关联自《([^》]+)》/.exec(item.anchorLabel.trim());
    const seedAnchorTitle = seedTitleMatch ? seedTitleMatch[1]!.trim().toLowerCase() : null;
    if (seedAnchorTitle && usedSeedAnchorTitles.has(seedAnchorTitle)) {
      continue;
    }

    if (item.isUnplayedLibraryGem || item.seedGroupKey === "library_gem") {
      usedLibraryGem = true;
    }
    if (item.seedGroupKey.startsWith("seed:")) {
      usedSeedGroups.add(item.seedGroupKey);
    }
    if (seedAnchorTitle) {
      usedSeedAnchorTitles.add(seedAnchorTitle);
    }
    out.push(item);
  }

  return out;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(body.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildFallbackReason(cand: EditionCandidateItem): string {
  if (cand.isUnplayedLibraryGem) {
    return cand.overview
      ? `已在你的片库就绪但尚未点开。${cand.overview.slice(0, 72)}${cand.overview.length > 72 ? "…" : ""}`
      : "已在你的片库就绪但尚未观看，今晚点开即可直接播放。";
  }
  if (cand.overview) {
    const clean = cand.overview.replace(/\s+/g, " ").trim();
    return clean.length > 86 ? `${clean.slice(0, 86)}…` : clean;
  }
  return cand.voteAverage
    ? `TMDB 评分 ${cand.voteAverage.toFixed(1)}。没找到简介，可以先点开详情看看。`
    : "这部暂时没有简介，想看看合不合口味，可以点开详情。";
}

export interface GenerateCueEditionOptions {
  repo: WorkflowRepository;
  accountId: string;
  trackedStates?: readonly TrackedSeasonState[] | undefined;
  progressRows?: readonly PlaybackProgress[] | undefined;
  libraryEntries?: readonly CinemaPosterEntry[] | undefined;
  notifications?: readonly NotificationEvent[] | undefined;
  excludeKeys?: ReadonlySet<string> | undefined;
  accesses?: readonly TmdbAccess[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  model?: LanguageModel | null | undefined;
  skipLlm?: boolean | undefined;
  nowIso?: string | undefined;
  signal?: AbortSignal | undefined;
}

export async function generateCueEdition(
  options: GenerateCueEditionOptions,
): Promise<StoredCueEdition> {
  const { repo, accountId } = options;
  const nowIso = options.nowIso ?? new Date().toISOString();
  const issueDate = toShanghaiIssueDate(nowIso);
  const fetchImpl = options.fetchImpl ?? fetch;
  const excludeKeys = options.excludeKeys ?? new Set<string>();

  const [
    trackedStates,
    progressRows,
    workspaceFiles,
    rawDismissed,
    accesses,
  ] = await Promise.all([
    options.trackedStates
      ? Promise.resolve(options.trackedStates)
      : repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    options.progressRows
      ? Promise.resolve(options.progressRows)
      : repo.listPlaybackProgress
        ? repo.listPlaybackProgress(accountId).catch(() => [])
        : Promise.resolve([] as PlaybackProgress[]),
    loadCueWorkspace(repo, accountId),
    repo.getAccountSetting(accountId, CUE_FEED_DISMISSED_SETTING_KEY).catch(() => null),
    options.accesses
      ? Promise.resolve(options.accesses)
      : getTmdbAccesses(getAccountScopedSettings(accountId, repo)).catch(() => [] as TmdbAccess[]),
  ]);

  const stateFingerprint = computeCueEditionStateFingerprint({
    trackedStates,
    notifications: options.notifications,
    workspaceFiles,
    nowIso,
  });

  const dismissedSet = new Set(parseDismissedEditionKeys(rawDismissed));
  const { avoidMovieGenres, avoidTvGenres, avoidKeywords, preferredMovieGenre } =
    deriveGenreFiltersFromMemories(workspaceFiles);

  const playableLibraryKeys = new Set<string>();
  const playedKeys = new Set<string>();
  for (const row of progressRows) {
    if (row.played || row.positionTicks > 0) {
      playedKeys.add(mediaNamespaceKey(row.mediaType, row.tmdbId));
    }
  }

  for (const st of trackedStates) {
    if (st.episodes.some((ep) => ep.obtained)) {
      playableLibraryKeys.add(mediaNamespaceKey(st.title.type, st.title.tmdbId));
    }
  }
  if (options.libraryEntries) {
    for (const entry of options.libraryEntries) {
      if (isCinemaEntryPlayable(entry)) {
        playableLibraryKeys.add(mediaNamespaceKey(entry.type, entry.tmdbId));
      }
    }
  }

  const candidatePool: EditionCandidateItem[] = [];
  const seenCandidateKeys = new Set<string>();

  const isAllowedCandidate = (cand: EditionCandidateItem): boolean => {
    if (seenCandidateKeys.has(cand.key)) return false;
    if (dismissedSet.has(cand.key) || excludeKeys.has(cand.key)) return false;
    if (!cand.isUnplayedLibraryGem && playableLibraryKeys.has(cand.key)) return false;
    const genreBlacklist = cand.mediaType === "movie" ? avoidMovieGenres : avoidTvGenres;
    if (cand.genreIds.some((gid) => genreBlacklist.has(gid))) return false;
    if (avoidKeywords.length > 0) {
      const hay = `${cand.title} ${cand.overview}`.toLowerCase();
      if (avoidKeywords.some((kw) => hay.includes(kw))) return false;
    }
    return true;
  };

  // Up to 1 unplayed playable gem already sitting in the user's library ("片库现片 · 尚未观看")
  if (options.libraryEntries) {
    for (const entry of options.libraryEntries) {
      if (!isCinemaEntryPlayable(entry)) continue;
      const key = mediaNamespaceKey(entry.type, entry.tmdbId);
      if (playedKeys.has(key) || dismissedSet.has(key) || excludeKeys.has(key)) continue;
      const gem: EditionCandidateItem = {
        key,
        tmdbId: entry.tmdbId,
        mediaType: entry.type,
        title: entry.title,
        year: entry.year || null,
        posterPath: entry.posterPath,
        backdropPath: tmdbArtworkPath(entry.backdropPath),
        overview: entry.overview ?? "",
        voteAverage: null,
        genreIds: [],
        defaultAnchorLabel: "片库现片 · 尚未观看",
        seedGroupKey: "library_gem",
        isUnplayedLibraryGem: true,
      };
      if (isAllowedCandidate(gem)) {
        seenCandidateKeys.add(gem.key);
        candidatePool.push(gem);
        break;
      }
    }
  }

  // Resolve LLM model before Step 1 when TMDB recall or candidates can run
  let model: LanguageModel | null = options.model ?? null;
  let providerOptions: ReasoningProviderOptions | undefined;
  if (
    model === null &&
    options.model === undefined &&
    !options.skipLlm &&
    !isDemoMode() &&
    (accesses.length > 0 || candidatePool.length > 0)
  ) {
    try {
      const llmCfg = await resolveAgentModelConfig(getAccountScopedSettings(accountId, repo));
      if (!llmConfigError(llmCfg)) {
        model = createAgentModel({
          ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
          ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
          ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
          providerName: EDITION_PROVIDER_NAME,
          ssrfPolicy: llmCfg.ssrfPolicy ?? { blockPrivateAndLoopback: false, requireHttps: false },
        });
        const endpoint = URL.parse(llmCfg.baseURL ?? "");
        // Native MiMo reasoning can outlast the two short editorial deadlines.
        // Only these requests use the quick path; chat, acquisition and relays keep their defaults.
        if (
          llmCfg.modelId === "mimo-v2.6-pro" &&
          endpoint?.protocol === "https:" &&
          endpoint.hostname.endsWith(".xiaomimimo.com")
        ) {
          providerOptions = { [EDITION_PROVIDER_NAME]: { thinking: { type: "disabled" } } };
        }
      }
    } catch {
      model = null;
    }
  }

  const memories = legacyMemoryRecords(workspaceFiles, accountId);
  const soulDoc = workspaceFiles.find((f) => f.path === "SOUL.md")?.content ?? "";
  const userDoc = workspaceFiles.find((f) => f.path === "MEMORY.md")?.content ?? "";
  const proactiveDoc = readRulesSection(userDoc);
  const librarySummary = buildLibraryViewingSummary(trackedStates, progressRows, 30);

  // Step 1 · LLM Curatorial Angle Planning (with deterministic diverse fallback)
  let plannedAngles: CuratorialAngle[] = [];
  if (model && accesses.length > 0 && !options.signal?.aborted) {
    try {
      plannedAngles = await planCuratorialAnglesWithLlm({
        model,
        soulDoc,
        userDoc,
        proactiveDoc,
        memories,
        librarySummary,
        providerOptions,
        signal: options.signal,
      });
    } catch {
      plannedAngles = [];
    }
  }

  const activeAngles =
    plannedAngles.length > 0
      ? plannedAngles
      : buildFallbackDiscoverAngles({
          avoidMovieGenres,
          avoidTvGenres,
          preferredMovieGenre,
        });

  // Step 2 · Multi-Channel TMDB Recall across up to 4 diverse library seeds + Step 1 discover channels
  const seeds = selectEditionSeeds(trackedStates, progressRows, 4);
  if (plannedAngles.length > 0 && seeds.length < 5) {
    const existingSeedKeys = new Set(seeds.map((s) => `${s.tmdbKind}:${s.tmdbId}`));
    for (const angle of plannedAngles) {
      if (!angle.seedTmdbId || seeds.length >= 5) break;
      const tmdbKind: "movie" | "tv" = angle.mediaKind === "movie" ? "movie" : "tv";
      const seedKey = `${tmdbKind}:${angle.seedTmdbId}`;
      if (existingSeedKeys.has(seedKey)) continue;
      const matchedState = trackedStates.find(
        (st) =>
          (st.title.type === "movie" ? "movie" : "tv") === tmdbKind &&
          st.title.tmdbId === angle.seedTmdbId,
      );
      if (matchedState) {
        existingSeedKeys.add(seedKey);
        seeds.push({
          tmdbId: matchedState.title.tmdbId,
          tmdbKind,
          mediaKind: matchedState.title.type,
          title: matchedState.title.title,
          year: matchedState.title.year ?? null,
        });
      }
    }
  }

  if (accesses.length > 0) {
    const tmdbCalls: Array<
      Promise<{
        tmdbKind: "movie" | "tv";
        channelMediaKind: "movie" | "tv" | "anime";
        anchorLabel: string;
        seedGroupKey: string;
        items: TmdbListRawItem[];
      }>
    > = [
      ...seeds.map(async (seed) => {
        const json = await fetchTmdbPathWithAccesses(
          `${seed.tmdbKind}/${seed.tmdbId}/recommendations?language=zh-CN&page=1`,
          accesses,
          fetchImpl,
        );
        return {
          tmdbKind: seed.tmdbKind,
          channelMediaKind: seed.mediaKind,
          anchorLabel: `关联自《${seed.title}》`,
          seedGroupKey: `seed:${seed.tmdbKind}:${seed.tmdbId}`,
          items: Array.isArray(json?.results) ? json.results.slice(0, 8) : [],
        };
      }),
      ...activeAngles.map(async (angle, idx) => {
        const query = buildAngleDiscoverQuery(angle, avoidMovieGenres, avoidTvGenres);
        const json = await fetchTmdbPathWithAccesses(
          query.pathAndQuery,
          accesses,
          fetchImpl,
        );
        return {
          tmdbKind: query.tmdbKind,
          channelMediaKind: query.channelMediaKind,
          anchorLabel: angle.angleLabel,
          seedGroupKey: `discover:${idx}`,
          items: Array.isArray(json?.results) ? json.results.slice(0, 8) : [],
        };
      }),
    ];

    const rawBuckets = await Promise.all(tmdbCalls);

    const filteredBuckets: EditionCandidateItem[][] = rawBuckets.map((bucket) => {
      const valid: EditionCandidateItem[] = [];
      for (const rawItem of bucket.items) {
        const cand = parseRawTmdbCandidate(
          rawItem,
          bucket.tmdbKind,
          bucket.anchorLabel,
          bucket.seedGroupKey,
          bucket.channelMediaKind,
        );
        if (cand && isAllowedCandidate(cand)) {
          valid.push(cand);
        }
      }
      return valid;
    });

    // Interleave round-robin with per-bucket cursors and per-seed pool cap
    const bucketCursors = filteredBuckets.map(() => 0);
    const poolSeedCounts = new Map<string, number>();
    let addedInPass = true;

    while (candidatePool.length < MAX_CANDIDATE_POOL_SIZE && addedInPass) {
      addedInPass = false;
      for (let bIdx = 0; bIdx < filteredBuckets.length; bIdx += 1) {
        if (candidatePool.length >= MAX_CANDIDATE_POOL_SIZE) break;
        const bucket = filteredBuckets[bIdx]!;
        let cur = bucketCursors[bIdx] ?? 0;
        while (cur < bucket.length) {
          const cand = bucket[cur]!;
          cur += 1;
          if (seenCandidateKeys.has(cand.key)) continue;
          if (cand.seedGroupKey.startsWith("seed:")) {
            const count = poolSeedCounts.get(cand.seedGroupKey) ?? 0;
            if (count >= MAX_CANDIDATES_PER_SEED_IN_POOL) {
              cur = bucket.length;
              break;
            }
            poolSeedCounts.set(cand.seedGroupKey, count + 1);
          }
          seenCandidateKeys.add(cand.key);
          candidatePool.push(cand);
          addedInPass = true;
          break;
        }
        bucketCursors[bIdx] = cur;
      }
    }
  }

  if (candidatePool.length === 0) {
    return {
      generatedAt: nowIso,
      issueDate,
      stateFingerprint,
      source: "fallback",
      units: [],
    };
  }

  const byKey = new Map(candidatePool.map((c) => [c.key, c]));
  let units: CueEditionUnit[] | null = null;
  let source: CueEditionSource = "fallback";

  // Step 2b · LLM Editorial Selection & Zero-Spoiler Copy
  if (model && candidatePool.length > 0 && !options.signal?.aborted) {
    try {
      const memoryLines =
        memories.length > 0
          ? memories.slice(0, 25).map((m) => `- [${m.key}] ${m.content}`).join("\n")
          : "（暂无已记录记忆）";

      const angleLines = activeAngles.map(
        (a, i) =>
          `${i + 1}. ${a.angleLabel} (${
            a.mediaKind === "movie" ? "电影" : a.mediaKind === "anime" ? "动画" : "剧集"
          })`,
      );

      const candidateLines = candidatePool.map(
        (c, i) =>
          `${i + 1}. key="${c.key}" | group="${c.seedGroupKey}" | 《${c.title}》(${
            c.year ?? "未知年份"
          }, ${
            c.mediaType === "movie" ? "电影" : c.mediaType === "anime" ? "动画" : "剧集"
          }${c.voteAverage ? `, 评分 ${c.voteAverage}` : ""}) | 来源=${
            c.defaultAnchorLabel
          } | 简介=${c.overview.slice(0, 120)}`,
      );

      const step2Timeout = AbortSignal.timeout(STEP2_SELECTION_TIMEOUT_MS);
      const res = await generateText({
        model,
        abortSignal: options.signal ? AbortSignal.any([step2Timeout, options.signal]) : step2Timeout,
        ...(providerOptions ? { providerOptions } : {}),
        system: [
          "你是主人熟悉的私人看片搭子「影伴 Cue」，正在为动态页「本期为你挑的」挑出今天最值得看的 4 到 6 部片子。像懂片子的熟人面对面聊天一样说人话，不要端着影评人或策展人的架子。",
          "严格遵守以下规则：",
          "1. 只能从 <candidates> 中挑选 4 到 6 部（若候选不足 4 部则按实际可选数量挑选），兼顾不同选片方向和电影、剧集、动画，严禁编造不在列表中的 key。",
          "2. 硬性多样性配额：同一 `seed:*` group 最多只能挑选 1 部（严禁同一部关联锚点重复出现），`library_gem` 最多挑选 1 部。",
          "3. 严守零剧透红线：绝不剧透关键反转、凶手身份、结局走向或核心悬念机制；严禁堆砌「影史神作」「必看经典」「封神之作」等空洞套话；严禁直接照搬截断剧情简介。",
          "4. `anchorLabel` 为 6–18 字的具体短标签（如「看完《奥本海默》会喜欢」「一口气刷完的孤岛悬疑」「片库现片 · 今晚就能点开」「下班放松不费脑」）。",
          "5. `reason` 为 32–90 字的中文推荐，直接对主人说。挑一处说具体：这部片的设定哪里有意思、看起来是什么感觉、什么状态适合点开，或它为什么对主人的口味。有依据时可以提一部主人喜欢的作品，不用每条都说全。",
          "事实按候选资料和主人明确说过的话写，没给集数或片长就别猜。片库里有某部片，不代表主人看过或喜欢。",
          "严禁多张卡片套用同一起手式！严禁使用「强在……：」「胜在……：」「主打……：」「亮点在于……」这类冒号填空句式，也不要堆砌影评套话。每部片从最贴合它本身的不同地方自然起笔。",
          '只输出严格 JSON：{"picks":[{"key":"movie:123","anchorLabel":"...","reason":"..."}]}',
        ].join("\n"),
        prompt: [
          `<soul_principles>\n${soulDoc.slice(0, 800)}\n</soul_principles>`,
          `<user_profile>\n${userDoc.slice(0, 1200)}\n</user_profile>`,
          `<proactive_boundaries>\n${proactiveDoc.slice(0, 800)}\n</proactive_boundaries>`,
          `<memories>\n${memoryLines}\n</memories>`,
          `<curatorial_angles>\n${angleLines.join("\n")}\n</curatorial_angles>`,
          `<candidates>\n${candidateLines.join("\n")}\n</candidates>`,
        ].join("\n\n"),
      });

      const parsed = extractJsonObject(res.text);
      if (Array.isArray(parsed?.picks) && parsed.picks.length > 0) {
        const rawValidated: Array<{
          unit: CueEditionUnit;
          seedGroupKey: string;
          isUnplayedLibraryGem: boolean;
          anchorLabel: string;
        }> = [];
        const usedKeys = new Set<string>();

        for (const rawPick of parsed.picks) {
          if (!rawPick || typeof rawPick !== "object") continue;
          const rec = rawPick as { key?: unknown; anchorLabel?: unknown; reason?: unknown };
          const rawKey = typeof rec.key === "string" ? rec.key.trim() : "";
          const normalizedKey = rawKey.startsWith("anime:")
            ? `tv:${rawKey.slice("anime:".length)}`
            : rawKey;
          const cand = byKey.get(rawKey) ?? byKey.get(normalizedKey);
          if (!cand || usedKeys.has(cand.key)) continue;
          const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 240) : "";
          const anchor =
            typeof rec.anchorLabel === "string" && rec.anchorLabel.trim()
              ? rec.anchorLabel.trim().slice(0, 44)
              : cand.defaultAnchorLabel;
          if (reason.length < 8) continue;
          usedKeys.add(cand.key);
          rawValidated.push({
            unit: {
              tmdbId: cand.tmdbId,
              mediaType: cand.mediaType,
              title: cand.title,
              year: cand.year,
              posterPath: cand.posterPath,
              backdropPath: cand.backdropPath,
              voteAverage: cand.voteAverage,
              anchorLabel: anchor,
              reason,
            },
            seedGroupKey: cand.seedGroupKey,
            isUnplayedLibraryGem: cand.isUnplayedLibraryGem,
            anchorLabel: anchor,
          });
        }

        const quotaChecked = enforceEditionDiversityQuota(rawValidated, 6);
        if (quotaChecked.length > 0) {
          units = quotaChecked.map((x) => x.unit);
          source = "llm";
        }
      }
    } catch {
      // Honest fallback below without cache-locking degraded output
    }
  }

  if (!units) {
    const quotaPool = enforceEditionDiversityQuota(
      candidatePool.map((cand) => ({
        cand,
        seedGroupKey: cand.seedGroupKey,
        isUnplayedLibraryGem: cand.isUnplayedLibraryGem,
        anchorLabel: cand.defaultAnchorLabel,
      })),
      5,
    );
    units = quotaPool.map(({ cand }) => ({
      tmdbId: cand.tmdbId,
      mediaType: cand.mediaType,
      title: cand.title,
      year: cand.year,
      posterPath: cand.posterPath,
      backdropPath: cand.backdropPath,
      voteAverage: cand.voteAverage,
      anchorLabel: cand.defaultAnchorLabel,
      reason: buildFallbackReason(cand),
    }));
    source = "fallback";
  }

  const cache = await readFeedEnrichment(repo, units.filter(unit => !unit.backdropPath)).catch(() => []);
  const backdrops = indexBackdrops(trackedStates, cache);
  return {
    generatedAt: nowIso,
    issueDate,
    stateFingerprint,
    source,
    units: units.map(unit => ({ ...unit, backdropPath: unit.backdropPath ?? backdrops.get(mediaNamespaceKey(unit.mediaType, unit.tmdbId)) ?? null })),
  };
}

/**
 * Frozen cross-slice background hook (§0.2 / §3.5):
 * Checks if daily Shanghai issueDate / coarse library title-set / brain / skill / memory
 * fingerprint changed (or cached edition is degraded `"fallback"`);
 * returns immediately with 0 network/LLM work when clean, and ONLY persists `"llm"` editions.
 */
export async function regenerateCueEditionIfDirty(
  repo: WorkflowRepository,
  accountId: string,
  options?: Omit<GenerateCueEditionOptions, "repo" | "accountId">,
): Promise<void> {
  if (!accountId || accountId === "acct_unauthenticated" || isDemoMode()) {
    return;
  }

  const [trackedStates, workspaceFiles, rawCached] = await Promise.all([
    options?.trackedStates
      ? Promise.resolve(options.trackedStates)
      : repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    loadCueWorkspacePrefix(repo, accountId),
    repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null),
  ]);

  const currentFingerprint = computeCueEditionStateFingerprint({
    trackedStates,
    notifications: options?.notifications,
    workspaceFiles,
    nowIso: options?.nowIso,
  });

  const cached = parseStoredCueEdition(rawCached);
  if (
    cached &&
    cached.source !== "fallback" &&
    cached.stateFingerprint === currentFingerprint &&
    cached.units.length > 0
  ) {
    return;
  }

  cancelBackgroundEditionForLiveTurn(accountId);
  const ctrl = new AbortController();
  activeEditionControllers.set(accountId, ctrl);
  try {
    const generated = await generateCueEdition({
      repo,
      accountId,
      trackedStates,
      signal: ctrl.signal,
      ...options,
    });

    if (!ctrl.signal.aborted && generated.units.length > 0 && generated.source === "llm") {
      await repo.setAccountSetting(
        accountId,
        CUE_FEED_EDITION_SETTING_KEY,
        JSON.stringify(generated),
      );
    }
  } finally {
    if (activeEditionControllers.get(accountId) === ctrl) {
      activeEditionControllers.delete(accountId);
    }
  }
}

export async function loadOrGenerateCueEdition(options: {
  repo: WorkflowRepository;
  accountId: string;
  trackedStates?: readonly TrackedSeasonState[] | undefined;
  progressRows?: readonly PlaybackProgress[] | undefined;
  libraryEntries?: readonly CinemaPosterEntry[] | undefined;
  notifications?: readonly NotificationEvent[] | undefined;
  forceRefresh?: boolean | undefined;
  currentKeys?: readonly string[] | undefined;
  excludeKeys?: ReadonlySet<string> | undefined;
  accesses?: readonly TmdbAccess[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  model?: LanguageModel | null | undefined;
  nowIso?: string | undefined;
}): Promise<StoredCueEdition> {
  const { repo, accountId } = options;
  const demo = isDemoMode();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return {
      generatedAt: new Date().toISOString(),
      stateFingerprint: "",
      source: "fallback",
      units: [],
    };
  }

  const rawCached = !demo
    ? await repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null)
    : null;
  const cached = parseStoredCueEdition(rawCached);
  const todayIssueDate = toShanghaiIssueDate(options.nowIso);
  const hasFreshTodayLlmCached = Boolean(
    cached &&
      cached.units.length > 0 &&
      cached.source === "llm" &&
      cached.issueDate === todayIssueDate,
  );

  // Instant 0ms path on `/feed` SSR & GET when today's valid 2-step LLM edition is already cached
  if (hasFreshTodayLlmCached && cached && !options.forceRefresh) {
    return cached;
  }

  const previousKeys = new Set<string>();
  if (options.excludeKeys) {
    for (const k of options.excludeKeys) previousKeys.add(k);
  }
  if (options.forceRefresh) {
    if (cached) {
      for (const u of cached.units) {
        previousKeys.add(mediaNamespaceKey(u.mediaType, u.tmdbId));
      }
    }
    if (options.currentKeys) {
      for (const rawKey of options.currentKeys) {
        const trimmed = rawKey.trim();
        if (/^(?:movie|tv):\d+$/.test(trimmed)) {
          previousKeys.add(trimmed);
        }
      }
    }
  }

  let bgCtrl: AbortController | null = null;
  if (!demo && !options.forceRefresh) {
    cancelBackgroundEditionForLiveTurn(accountId);
    bgCtrl = new AbortController();
    activeEditionControllers.set(accountId, bgCtrl);
  }
  let generated: StoredCueEdition;
  try {
    generated = await generateCueEdition({
      repo,
      accountId,
      trackedStates: options.trackedStates,
      progressRows: options.progressRows,
      libraryEntries: options.libraryEntries,
      notifications: options.notifications,
      excludeKeys: previousKeys,
      accesses: options.accesses,
      fetchImpl: options.fetchImpl,
      model: options.model,
      skipLlm: demo,
      nowIso: options.nowIso,
      signal: bgCtrl?.signal,
    });
  } finally {
    if (bgCtrl && activeEditionControllers.get(accountId) === bgCtrl) {
      activeEditionControllers.delete(accountId);
    }
  }

  if (
    generated.units.length === 0 &&
    !options.forceRefresh &&
    cached &&
    cached.units.length > 0 &&
    cached.source === "llm"
  ) {
    return cached;
  }

  // Never persist degraded `"fallback"` output into `CUE_FEED_EDITION_SETTING_KEY`!
  if (!demo && generated.units.length > 0 && generated.source === "llm") {
    await repo
      .setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, JSON.stringify(generated))
      .catch(() => undefined);
  }

  return generated;
}

export function isEditionRefreshExhausted(input: {
  nextUnits: readonly Pick<CueEditionUnit, "mediaType" | "tmdbId">[];
  priorUnits?: readonly Pick<CueEditionUnit, "mediaType" | "tmdbId">[] | undefined;
  currentKeys?: readonly string[] | undefined;
}): boolean {
  if (input.nextUnits.length === 0) return true;
  const nextKeys = input.nextUnits.map((u) => mediaNamespaceKey(u.mediaType, u.tmdbId));
  const currentSet = new Set<string>();
  if (input.currentKeys) {
    for (const raw of input.currentKeys) {
      const trimmed = raw.trim();
      if (/^(?:movie|tv):\d+$/.test(trimmed)) {
        currentSet.add(trimmed);
      }
    }
  }
  if (currentSet.size > 0) {
    return nextKeys.every((k) => currentSet.has(k));
  }
  const priorSet = new Set<string>(
    (input.priorUnits ?? []).map((u) => mediaNamespaceKey(u.mediaType, u.tmdbId)),
  );
  if (priorSet.size > 0) {
    return nextKeys.every((k) => priorSet.has(k));
  }
  return false;
}

export function resolveEditionLiveStatus(
  edition: StoredCueEdition | null,
  libraryEntries: readonly Pick<
    CinemaPosterEntry,
    "tmdbId" | "type" | "state" | "airing" | "obtainedEpisodes" | "posterPath" | "year"
  >[],
  activeRunTmdbKeys: ReadonlySet<string> = new Set(),
): CueEditionView {
  if (!edition) {
    return { generatedAt: null, stateFingerprint: "", units: [] };
  }
  const entryByKey = new Map<
    string,
    Pick<
      CinemaPosterEntry,
      "tmdbId" | "type" | "state" | "airing" | "obtainedEpisodes" | "posterPath" | "year"
    >
  >();
  for (const entry of libraryEntries) {
    entryByKey.set(mediaNamespaceKey(entry.type, entry.tmdbId), entry);
  }

  const units: CueEditionUnitWithStatus[] = edition.units.map((u) => {
    const key = mediaNamespaceKey(u.mediaType, u.tmdbId);
    const entry = entryByKey.get(key);
    let liveStatus: CollectionItemLiveStatus;
    if (entry && isCinemaEntryPlayable(entry)) {
      liveStatus = "playable";
    } else if (
      activeRunTmdbKeys.has(key) ||
      (entry && (entry.airing || entry.state === "reserved"))
    ) {
      liveStatus = "acquiring";
    } else {
      liveStatus = "unowned";
    }
    return {
      ...u,
      posterPath: u.posterPath ?? entry?.posterPath ?? null,
      year: u.year ?? entry?.year ?? null,
      liveStatus,
    };
  });

  return {
    generatedAt: edition.generatedAt,
    ...(edition.issueDate ? { issueDate: edition.issueDate } : {}),
    stateFingerprint: edition.stateFingerprint,
    ...(edition.source ? { source: edition.source } : {}),
    units,
  };
}

export async function recordCueEditionFeedback(input: {
  repo: WorkflowRepository;
  accountId: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  sentiment: "like" | "dislike";
  nowIso?: string | undefined;
}): Promise<{
  sentiment: "like" | "dislike";
  mediaKey: string;
  memoryKey: string;
}> {
  const { repo, accountId, tmdbId, mediaType, sentiment } = input;
  const cleanTitle = input.title.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const nsPrefix = mediaType === "movie" ? "movie" : "tv";
  const mediaKey = `${nsPrefix}:${tmdbId}`;
  const shortKind = mediaType === "movie" ? "m" : "t";

  if (sentiment === "like") {
    const memoryKey = `taste:ed_${shortKind}_${tmdbId}`;
    const saved = await mergeWorkspaceNotes(repo, accountId, [{ key: memoryKey, content: `对《${cleanTitle}》这类作品感兴趣` }]);
    if (!saved.ok) throw new Error(saved.reason);
    return { sentiment: "like", mediaKey, memoryKey };
  }

  // Dislike: record in `cue:feed:dismissed`, remove from current cached edition, and note in `avoid:` memory
  const rawDismissed = await repo
    .getAccountSetting(accountId, CUE_FEED_DISMISSED_SETTING_KEY)
    .catch(() => null);
  const existingDismissed = parseDismissedEditionKeys(rawDismissed);
  if (!existingDismissed.includes(mediaKey)) {
    existingDismissed.push(mediaKey);
  }
  const boundedDismissed = existingDismissed.slice(-MAX_DISMISSED_KEYS);
  await repo.setAccountSetting(
    accountId,
    CUE_FEED_DISMISSED_SETTING_KEY,
    JSON.stringify(boundedDismissed),
  );

  const rawCached = await repo
    .getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY)
    .catch(() => null);
  const cached = parseStoredCueEdition(rawCached);
  if (cached) {
    const filteredUnits = cached.units.filter(
      (u) => mediaNamespaceKey(u.mediaType, u.tmdbId) !== mediaKey,
    );
    if (filteredUnits.length !== cached.units.length) {
      await repo.setAccountSetting(
        accountId,
        CUE_FEED_EDITION_SETTING_KEY,
        JSON.stringify({ ...cached, units: filteredUnits }),
      );
    }
  }

  const memoryKey = `avoid:ed_${shortKind}_${tmdbId}`;
  const saved = await mergeWorkspaceNotes(repo, accountId, [{ key: memoryKey, content: `少推《${cleanTitle}》这类作品` }]);
  if (!saved.ok && saved.reason !== "locked" && saved.reason !== "too_long" && saved.reason !== "index_full") {
    throw new Error(saved.reason);
  }

  return { sentiment: "dislike", mediaKey, memoryKey };
}
