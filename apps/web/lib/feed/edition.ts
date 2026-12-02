import { createHash } from "node:crypto";
import { generateText, type LanguageModel } from "ai";
import {
  createAgentModel,
  llmConfigError,
  type NotificationEvent,
  type PlaybackProgress,
  type TmdbAccess,
  type TrackedSeasonState,
  type UserMemoryRecord,
  type WorkflowRepository,
} from "@media-track/workflow";
import { z } from "zod";
import { isCinemaEntryPlayable, type CinemaPosterEntry } from "../cinema-library";
import { loadCueBrainDocs, type CueBrainDocRecord } from "../cue/brain-files";
import { loadCueSkills, type CueSkillRecord } from "../cue/cue-skills";
import { isDemoMode } from "../demo-mode";
import {
  getAccountScopedSettings,
  getTmdbAccesses,
  notificationWindowSince,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import type { CollectionItemLiveStatus } from "./collections";

export const CUE_FEED_EDITION_SETTING_KEY = "cue:feed:edition";
export const CUE_FEED_DISMISSED_SETTING_KEY = "cue:feed:dismissed";
const MAX_DISMISSED_KEYS = 200;
const TMDB_HOP_TIMEOUT_MS = 4500;

export const CueEditionUnitSchema = z.object({
  tmdbId: z.number().int().positive(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  title: z.string().trim().min(1).max(160),
  year: z.number().int().nullable(),
  posterPath: z.string().nullable(),
  voteAverage: z.number().nullable().optional(),
  anchorLabel: z.string().trim().min(1).max(48),
  reason: z.string().trim().min(1).max(260),
});

export const StoredCueEditionSchema = z.object({
  generatedAt: z.string(),
  stateFingerprint: z.string(),
  units: z.array(CueEditionUnitSchema).max(8),
});

export type CueEditionUnit = z.infer<typeof CueEditionUnitSchema>;
export type StoredCueEdition = z.infer<typeof StoredCueEditionSchema>;

export interface CueEditionUnitWithStatus extends CueEditionUnit {
  liveStatus: CollectionItemLiveStatus;
}

export interface CueEditionView {
  generatedAt: string | null;
  stateFingerprint: string;
  units: CueEditionUnitWithStatus[];
}

function mediaNamespaceKey(mediaType: string, tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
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
  notifications: readonly Pick<NotificationEvent, "id" | "kind">[];
  brainDocs: readonly Pick<CueBrainDocRecord, "id" | "updatedAt" | "content">[];
  skills: readonly Pick<CueSkillRecord, "slug" | "updatedAt" | "content">[];
  memories: readonly Pick<UserMemoryRecord, "key" | "updatedAt" | "content">[];
}): string {
  const trackedSig = input.trackedStates
    .map((s) => {
      let obtained = 0;
      for (const ep of s.episodes) {
        if (ep.obtained) obtained += 1;
      }
      return `${s.title.type}:${s.title.tmdbId}:s${s.season.seasonNumber}:${obtained}`;
    })
    .sort()
    .join("|");

  const latestNoticeId =
    input.notifications.find((n) => n.kind !== "already_current")?.id ?? "";

  const brainSig = input.brainDocs
    .filter((d) => d.id === "user" || d.id === "proactive")
    .map((d) => `${d.id}:${d.updatedAt ?? "default"}:${d.content.length}`)
    .sort()
    .join("|");

  const skillSig = input.skills
    .filter((s) => s.slug === "taste-curation")
    .map((s) => `${s.slug}:${s.updatedAt ?? "default"}:${s.content.length}`)
    .join("|");

  const memSig = input.memories
    .map((m) => `${m.key}:${m.updatedAt}:${m.content.slice(0, 32)}`)
    .sort()
    .join("|");

  return createHash("sha256")
    .update([trackedSig, latestNoticeId, brainSig, skillSig, memSig].join("\n"), "utf8")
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
  overview: string;
  voteAverage: number | null;
  genreIds: number[];
  defaultAnchorLabel: string;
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

function deriveGenreFiltersFromMemories(memories: readonly UserMemoryRecord[]): {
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

  for (const mem of memories) {
    if (mem.key.startsWith("avoid:")) {
      for (const rule of AVOID_GENRE_RULES) {
        if (rule.pattern.test(mem.content)) {
          for (const g of rule.movieGenres) avoidMovieGenres.add(g);
          for (const g of rule.tvGenres) avoidTvGenres.add(g);
        }
      }
      // Only hard-exclude exact title matches recorded by explicit user dismissal (`avoid:ed_*`),
      // leaving nuanced prose memories to the LLM curator's semantic judgment.
      if (mem.key.startsWith("avoid:ed_")) {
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

interface LibrarySeed {
  tmdbId: number;
  tmdbKind: "movie" | "tv";
  title: string;
}

export function selectEditionSeeds(
  trackedStates: readonly TrackedSeasonState[],
  progressRows: readonly PlaybackProgress[],
  maxSeeds = 3,
): LibrarySeed[] {
  const titleByKey = new Map<string, LibrarySeed>();
  const obtainedSeeds: LibrarySeed[] = [];
  const seenObtained = new Set<string>();

  for (const st of trackedStates) {
    const tmdbKind: "movie" | "tv" = st.title.type === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${st.title.tmdbId}`;
    const seed: LibrarySeed = {
      tmdbId: st.title.tmdbId,
      tmdbKind,
      title: st.title.title,
    };
    if (!titleByKey.has(key)) {
      titleByKey.set(key, seed);
    }
    if (!seenObtained.has(key) && st.episodes.some((ep) => ep.obtained)) {
      seenObtained.add(key);
      obtainedSeeds.push(seed);
    }
  }

  const sortedProgress = [...progressRows].sort((a, b) =>
    (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? ""),
  );

  const chosen: LibrarySeed[] = [];
  const usedKeys = new Set<string>();

  for (const row of sortedProgress) {
    if (chosen.length >= maxSeeds) break;
    const tmdbKind: "movie" | "tv" = row.mediaType === "movie" ? "movie" : "tv";
    const key = `${tmdbKind}:${row.tmdbId}`;
    if (usedKeys.has(key)) continue;
    const match = titleByKey.get(key);
    if (match) {
      usedKeys.add(key);
      chosen.push(match);
    }
  }

  for (const seed of obtainedSeeds) {
    if (chosen.length >= maxSeeds) break;
    const key = `${seed.tmdbKind}:${seed.tmdbId}`;
    if (usedKeys.has(key)) continue;
    usedKeys.add(key);
    chosen.push(seed);
  }

  return chosen;
}

function parseRawTmdbCandidate(
  raw: TmdbListRawItem,
  tmdbKind: "movie" | "tv",
  defaultAnchorLabel: string,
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
    genreIds.includes(16) &&
    ((Array.isArray(raw.origin_country) && raw.origin_country.includes("JP")) ||
      raw.original_language === "ja");

  return {
    key: `${tmdbKind}:${tmdbId}`,
    tmdbId,
    mediaType: isAnime ? "anime" : tmdbKind,
    title: rawTitle,
    year,
    posterPath,
    overview,
    voteAverage,
    genreIds,
    defaultAnchorLabel,
    isUnplayedLibraryGem: false,
  };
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
    ? `口碑评分 ${cand.voteAverage.toFixed(1)}，叙事质感扎实，值得收入片单细看。`
    : "气质贴合你的片库脉络，适合挑一个安静时段细看。";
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
}

export async function generateCueEdition(
  options: GenerateCueEditionOptions,
): Promise<StoredCueEdition> {
  const { repo, accountId } = options;
  const nowIso = options.nowIso ?? new Date().toISOString();
  const fetchImpl = options.fetchImpl ?? fetch;
  const excludeKeys = options.excludeKeys ?? new Set<string>();

  const [
    trackedStates,
    progressRows,
    notifications,
    brainDocs,
    skills,
    memories,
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
    options.notifications
      ? Promise.resolve(options.notifications)
      : repo
          .listNotifications({
            limit: 30,
            accountId,
            connectedStorageId: null,
            since: notificationWindowSince(),
          })
          .catch(() => []),
    loadCueBrainDocs(repo, accountId),
    loadCueSkills(repo, accountId),
    repo.listUserMemories ? repo.listUserMemories(accountId).catch(() => []) : Promise.resolve([]),
    repo.getAccountSetting(accountId, CUE_FEED_DISMISSED_SETTING_KEY).catch(() => null),
    options.accesses
      ? Promise.resolve(options.accesses)
      : getTmdbAccesses(getAccountScopedSettings(accountId)).catch(() => [] as TmdbAccess[]),
  ]);

  const stateFingerprint = computeCueEditionStateFingerprint({
    trackedStates,
    notifications,
    brainDocs,
    skills,
    memories,
  });

  const dismissedSet = new Set(parseDismissedEditionKeys(rawDismissed));
  const { avoidMovieGenres, avoidTvGenres, avoidKeywords, preferredMovieGenre } =
    deriveGenreFiltersFromMemories(memories);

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

  // Optional 1 unplayed playable gem already sitting in the user's library ("今晚现片 · 尚未观看")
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
        overview: entry.overview ?? "",
        voteAverage: null,
        genreIds: [],
        defaultAnchorLabel: "片库现片 · 尚未观看",
        isUnplayedLibraryGem: true,
      };
      if (isAllowedCandidate(gem)) {
        seenCandidateKeys.add(gem.key);
        candidatePool.push(gem);
        break;
      }
    }
  }

  const seeds = selectEditionSeeds(trackedStates, progressRows, 3);

  const discoverMovieParams = new URLSearchParams({
    language: "zh-CN",
    sort_by: "vote_average.desc",
    "vote_count.gte": "200",
    "vote_average.gte": "7.4",
    include_adult: "false",
    page: "1",
  });
  if (preferredMovieGenre && !avoidMovieGenres.has(preferredMovieGenre.id)) {
    discoverMovieParams.set("with_genres", String(preferredMovieGenre.id));
  }
  if (avoidMovieGenres.size > 0) {
    discoverMovieParams.set("without_genres", [...avoidMovieGenres].join(","));
  }

  const discoverTvParams = new URLSearchParams({
    language: "zh-CN",
    sort_by: "vote_average.desc",
    "vote_count.gte": "200",
    "vote_average.gte": "7.6",
    include_adult: "false",
    page: "1",
  });
  if (avoidTvGenres.size > 0) {
    discoverTvParams.set("without_genres", [...avoidTvGenres].join(","));
  }

  const tmdbCalls: Array<
    Promise<{
      tmdbKind: "movie" | "tv";
      anchorLabel: string;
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
        anchorLabel: `关联自《${seed.title}》`,
        items: Array.isArray(json?.results) ? json.results.slice(0, 8) : [],
      };
    }),
    (async () => {
      const json = await fetchTmdbPathWithAccesses(
        `discover/movie?${discoverMovieParams.toString()}`,
        accesses,
        fetchImpl,
      );
      return {
        tmdbKind: "movie" as const,
        anchorLabel: preferredMovieGenre?.label ?? "口碑精选 · 高分电影",
        items: Array.isArray(json?.results) ? json.results.slice(0, 8) : [],
      };
    })(),
  ];

  if (seeds.length < 2) {
    tmdbCalls.push(
      (async () => {
        const json = await fetchTmdbPathWithAccesses(
          `discover/tv?${discoverTvParams.toString()}`,
          accesses,
          fetchImpl,
        );
        return {
          tmdbKind: "tv" as const,
          anchorLabel: "口碑精选 · 高分剧集",
          items: Array.isArray(json?.results) ? json.results.slice(0, 6) : [],
        };
      })(),
    );
  }

  const rawBuckets = await Promise.all(tmdbCalls);

  // Pre-filter each bucket first, then interleave round-robin so seed recommendations
  // rank ahead of discover and no single seed monopolizes the candidate pool.
  const filteredBuckets: EditionCandidateItem[][] = rawBuckets.map((bucket) => {
    const valid: EditionCandidateItem[] = [];
    for (const rawItem of bucket.items) {
      const cand = parseRawTmdbCandidate(rawItem, bucket.tmdbKind, bucket.anchorLabel);
      if (cand && isAllowedCandidate(cand)) {
        valid.push(cand);
      }
    }
    return valid;
  });

  const maxBucketLen = filteredBuckets.reduce((m, b) => Math.max(m, b.length), 0);
  for (let idx = 0; idx < maxBucketLen && candidatePool.length < 16; idx += 1) {
    for (const bucket of filteredBuckets) {
      if (candidatePool.length >= 16) break;
      const cand = bucket[idx];
      if (!cand || seenCandidateKeys.has(cand.key)) continue;
      seenCandidateKeys.add(cand.key);
      candidatePool.push(cand);
    }
  }

  if (candidatePool.length === 0) {
    return {
      generatedAt: nowIso,
      stateFingerprint,
      units: [],
    };
  }

  // Resolve LLM model unless explicitly skipped or injected
  let model: LanguageModel | null = options.model ?? null;
  if (model === null && options.model === undefined && !options.skipLlm && !isDemoMode()) {
    try {
      const llmCfg = await resolveAgentModelConfig(getAccountScopedSettings(accountId));
      if (!llmConfigError(llmCfg)) {
        model = createAgentModel({
          ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
          ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
          ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
          providerName: "mediary-cue-edition",
          ssrfPolicy: { blockPrivateAndLoopback: false, requireHttps: false },
        });
      }
    } catch {
      model = null;
    }
  }

  const byKey = new Map(candidatePool.map((c) => [c.key, c]));
  let units: CueEditionUnit[] | null = null;

  if (model && candidatePool.length > 0) {
    try {
      const userDoc = brainDocs.find((d) => d.id === "user")?.content ?? "";
      const proactiveDoc = brainDocs.find((d) => d.id === "proactive")?.content ?? "";
      const tasteSkill = skills.find((s) => s.slug === "taste-curation")?.content ?? "";
      const memoryLines =
        memories.length > 0
          ? memories.slice(0, 20).map((m) => `- [${m.key}] ${m.content}`).join("\n")
          : "（暂无已记录记忆）";

      const candidateLines = candidatePool.map(
        (c, i) =>
          `${i + 1}. key="${c.key}" | 《${c.title}》(${c.year ?? "未知年份"}, ${
            c.mediaType === "movie" ? "电影" : c.mediaType === "anime" ? "动画" : "剧集"
          }${c.voteAverage ? `, 评分 ${c.voteAverage}` : ""}) | 来源=${c.defaultAnchorLabel} | 简介=${c.overview.slice(0, 110)}`,
      );

      const res = await generateText({
        model,
        abortSignal: AbortSignal.timeout(25_000),
        system: [
          "你是巡影（Mediary）私人影院搭子「影伴 Cue」，正在为用户编排动态页的「本期为你挑的」杂志策展栏。",
          "严格遵守以下规则：",
          "1. 只能从 <candidates> 中挑选 4 到 6 部最契合用户口味与当晚心境的作品（若候选不足 4 部则全部采用），严禁编造不在列表中的 key。",
          "2. 严守零剧透红线：绝不剧透关键反转、凶手身份或结局走向；不堆砌「影史神作」「必看经典」等空洞套话。",
          "3. `anchorLabel` 为 6–18 字的策展锚点短签（如「关联自《沙丘 2》」「契合你的冷峻科幻偏好」「片库现片 · 今晚可看」）。",
          "4. `reason` 为 28–88 字的自然中文推荐语：先给一句干脆结论（强在节奏、镜头美学还是情绪回甘），点明为什么值得现在看。",
          '只输出严格 JSON：{"picks":[{"key":"movie:123","anchorLabel":"...","reason":"..."}]}',
        ].join("\n"),
        prompt: [
          `<user_profile>\n${userDoc.slice(0, 1200)}\n</user_profile>`,
          `<proactive_boundaries>\n${proactiveDoc.slice(0, 800)}\n</proactive_boundaries>`,
          `<taste_curation_skill>\n${tasteSkill.slice(0, 1500)}\n</taste_curation_skill>`,
          `<memories>\n${memoryLines}\n</memories>`,
          `<candidates>\n${candidateLines.join("\n")}\n</candidates>`,
        ].join("\n\n"),
      });

      const parsed = extractJsonObject(res.text);
      if (Array.isArray(parsed?.picks) && parsed.picks.length > 0) {
        const picked: CueEditionUnit[] = [];
        const used = new Set<string>();
        for (const rawPick of parsed.picks) {
          if (!rawPick || typeof rawPick !== "object") continue;
          const rec = rawPick as { key?: unknown; anchorLabel?: unknown; reason?: unknown };
          const key = typeof rec.key === "string" ? rec.key.trim() : "";
          const cand = byKey.get(key);
          if (!cand || used.has(key)) continue;
          const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 240) : "";
          const anchor =
            typeof rec.anchorLabel === "string" && rec.anchorLabel.trim()
              ? rec.anchorLabel.trim().slice(0, 44)
              : cand.defaultAnchorLabel;
          if (reason.length < 8) continue;
          used.add(key);
          picked.push({
            tmdbId: cand.tmdbId,
            mediaType: cand.mediaType,
            title: cand.title,
            year: cand.year,
            posterPath: cand.posterPath,
            voteAverage: cand.voteAverage,
            anchorLabel: anchor,
            reason,
          });
          if (picked.length >= 6) break;
        }
        if (picked.length > 0) {
          units = picked;
        }
      }
    } catch {
      // Graceful fallback to deterministic verified picks below
    }
  }

  if (!units) {
    units = candidatePool.slice(0, 5).map((cand) => ({
      tmdbId: cand.tmdbId,
      mediaType: cand.mediaType,
      title: cand.title,
      year: cand.year,
      posterPath: cand.posterPath,
      voteAverage: cand.voteAverage,
      anchorLabel: cand.defaultAnchorLabel,
      reason: buildFallbackReason(cand),
    }));
  }

  return {
    generatedAt: nowIso,
    stateFingerprint,
    units,
  };
}

/**
 * Frozen cross-slice background hook (§0.2 / §3.5):
 * Checks if library/notification/brain/skill/memory fingerprint changed;
 * returns immediately with 0 network/LLM work when clean, or regenerates & caches `"cue:feed:edition"`.
 */
export async function regenerateCueEditionIfDirty(
  repo: WorkflowRepository,
  accountId: string,
  options?: Omit<GenerateCueEditionOptions, "repo" | "accountId">,
): Promise<void> {
  if (!accountId || accountId === "acct_unauthenticated" || isDemoMode()) {
    return;
  }

  const [trackedStates, notifications, brainDocs, skills, memories, rawCached] = await Promise.all([
    options?.trackedStates
      ? Promise.resolve(options.trackedStates)
      : repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    options?.notifications
      ? Promise.resolve(options.notifications)
      : repo
          .listNotifications({
            limit: 30,
            accountId,
            connectedStorageId: null,
            since: notificationWindowSince(),
          })
          .catch(() => []),
    loadCueBrainDocs(repo, accountId),
    loadCueSkills(repo, accountId),
    repo.listUserMemories ? repo.listUserMemories(accountId).catch(() => []) : Promise.resolve([]),
    repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null),
  ]);

  const currentFingerprint = computeCueEditionStateFingerprint({
    trackedStates,
    notifications,
    brainDocs,
    skills,
    memories,
  });

  const cached = parseStoredCueEdition(rawCached);
  if (cached && cached.stateFingerprint === currentFingerprint && cached.units.length > 0) {
    return;
  }

  const generated = await generateCueEdition({
    repo,
    accountId,
    trackedStates,
    notifications,
    ...options,
  });

  if (generated.units.length > 0) {
    await repo.setAccountSetting(
      accountId,
      CUE_FEED_EDITION_SETTING_KEY,
      JSON.stringify(generated),
    );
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
  accesses?: readonly TmdbAccess[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  model?: LanguageModel | null | undefined;
}): Promise<StoredCueEdition> {
  const { repo, accountId } = options;
  const demo = isDemoMode();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return { generatedAt: new Date().toISOString(), stateFingerprint: "", units: [] };
  }

  const rawCached = !demo
    ? await repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY).catch(() => null)
    : null;
  const cached = parseStoredCueEdition(rawCached);

  // Instant 0ms path on `/feed` SSR & GET when cached and not explicitly refreshing!
  if (cached && cached.units.length > 0 && !options.forceRefresh) {
    return cached;
  }

  const previousKeys =
    options.forceRefresh && cached
      ? new Set(cached.units.map((u) => mediaNamespaceKey(u.mediaType, u.tmdbId)))
      : new Set<string>();

  const generated = await generateCueEdition({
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
  });

  if (generated.units.length === 0 && cached && cached.units.length > 0) {
    return cached;
  }

  if (!demo && generated.units.length > 0) {
    await repo
      .setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, JSON.stringify(generated))
      .catch(() => undefined);
  }

  return generated;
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
    Pick<CinemaPosterEntry, "tmdbId" | "type" | "state" | "airing" | "obtainedEpisodes" | "posterPath" | "year">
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
    stateFingerprint: edition.stateFingerprint,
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
  const cleanTitle = input.title.trim().slice(0, 120);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nsPrefix = mediaType === "movie" ? "movie" : "tv";
  const mediaKey = `${nsPrefix}:${tmdbId}`;
  const shortKind = mediaType === "movie" ? "m" : "t";

  if (sentiment === "like") {
    const memoryKey = `taste:ed_${shortKind}_${tmdbId}`;
    if (repo.upsertUserMemory) {
      await repo.upsertUserMemory({
        id: `umem_${accountId}_${memoryKey}`,
        accountId,
        key: memoryKey,
        content: `对《${cleanTitle}》这类作品感兴趣`,
        updatedAt: nowIso,
      });
    }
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
  if (repo.upsertUserMemory) {
    await repo.upsertUserMemory({
      id: `umem_${accountId}_${memoryKey}`,
      accountId,
      key: memoryKey,
      content: `少推《${cleanTitle}》这类作品`,
      updatedAt: nowIso,
    });
  }

  return { sentiment: "dislike", mediaKey, memoryKey };
}
