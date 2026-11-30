import { z } from "zod";
import type { CinemaPosterEntry } from "../cinema-library";

export const SpaceMediaTypeSchema = z.enum(["movie", "tv", "anime"]);
export const SpaceMoodSchema = z.enum(["all", "relax", "thrill", "scifi", "warm"]);
export type SpaceMood = z.infer<typeof SpaceMoodSchema>;

export const SPACE_MOOD_LABELS: Record<Exclude<SpaceMood, "all">, string> = {
  relax: "轻松解压",
  thrill: "烧脑悬疑",
  scifi: "硬核科幻",
  warm: "治愈高分",
};

export const SPACE_MOOD_KEYWORDS: Record<Exclude<SpaceMood, "all">, readonly string[]> = {
  relax: [
    "喜剧",
    "comedy",
    "动画",
    "animation",
    "家庭",
    "family",
    "冒险",
    "adventure",
    "轻松",
    "搞笑",
    "日常",
    "合家欢",
    "音乐",
    "music",
  ],
  thrill: [
    "悬疑",
    "mystery",
    "惊悚",
    "thriller",
    "犯罪",
    "crime",
    "推理",
    "侦探",
    "烧脑",
    "反转",
    "谍战",
    "心理",
  ],
  scifi: [
    "科幻",
    "science fiction",
    "sci-fi",
    "奇幻",
    "fantasy",
    "太空",
    "星际",
    "宇宙",
    "未来",
    "赛博",
    "机甲",
    "时空",
    "外星",
  ],
  warm: [
    "剧情",
    "drama",
    "爱情",
    "romance",
    "家庭",
    "family",
    "治愈",
    "温暖",
    "成长",
    "青春",
    "人生",
    "友谊",
    "历史",
    "传记",
    "纪录",
  ],
};

export const SpaceSortBySchema = z.enum([
  "default",
  "year_desc",
  "year_asc",
  "unwatched_first",
  "missing_desc",
]);

export type SpaceSortBy = z.infer<typeof SpaceSortBySchema>;

export const SpaceFilterSpecSchema = z.object({
  mediaTypes: z.array(SpaceMediaTypeSchema).optional(),
  onlyUnwatched: z.boolean().optional(),
  onlyComplete: z.boolean().optional(),
  onlyAiring: z.boolean().optional(),
  onlyPartial: z.boolean().optional(),
  onlyReserved: z.boolean().optional(),
  onlyInProgress: z.boolean().optional(),
  minYear: z.number().int().min(1900).max(2100).optional(),
  maxYear: z.number().int().min(1900).max(2100).optional(),
  mood: SpaceMoodSchema.optional(),
  maxRuntimeMinutes: z.number().int().min(30).max(400).nullable().optional(),
  keywords: z.array(z.string().min(1).max(40)).max(8).optional(),
  excludeKeywords: z.array(z.string().min(1).max(40)).max(8).optional(),
  sortBy: SpaceSortBySchema.optional(),
  ruleSummary: z.array(z.string().min(1).max(40)).max(6).optional(),
});

export type SpaceFilterSpec = z.infer<typeof SpaceFilterSpecSchema>;

export const SpaceRecipeSchema = z.object({
  layout: z.enum(["screening", "shelf"]).default("screening"),
  headline: z.string().min(1).max(80),
  note: z.string().max(240).default(""),
  filters: SpaceFilterSpecSchema.default({}),
});

export type SpaceRecipe = z.infer<typeof SpaceRecipeSchema>;

export function deriveRuleSummary(filters: SpaceFilterSpec): string[] {
  const out: string[] = [];
  if (filters.mediaTypes && filters.mediaTypes.length > 0) {
    const names = filters.mediaTypes.map((t) =>
      t === "movie" ? "电影" : t === "anime" ? "动画" : "剧集",
    );
    out.push(`仅看${names.join("与")}`);
  }
  if (filters.onlyUnwatched) out.push("避开已看完");
  if (filters.onlyInProgress) out.push("仅看在看续播");
  if (filters.onlyComplete) out.push("仅看已收齐");
  if (filters.onlyAiring) out.push("聚焦追更中");
  if (filters.onlyPartial) out.push("有缺集待补");
  if (filters.onlyReserved) out.push("上映前守候");
  if (filters.minYear) out.push(`${filters.minYear} 年及以后`);
  if (filters.maxYear) out.push(`${filters.maxYear} 年及以前`);
  if (filters.mood && filters.mood !== "all") {
    out.push(`气氛：${SPACE_MOOD_LABELS[filters.mood]}`);
  }
  if (typeof filters.maxRuntimeMinutes === "number" && filters.maxRuntimeMinutes > 0) {
    out.push(
      filters.maxRuntimeMinutes === 130
        ? "2 小时内"
        : `${filters.maxRuntimeMinutes} 分钟内`,
    );
  }
  if (filters.keywords && filters.keywords.length > 0) {
    out.push(`包含：${filters.keywords.slice(0, 3).join(" / ")}`);
  }
  if (filters.excludeKeywords && filters.excludeKeywords.length > 0) {
    out.push(`避雷：${filters.excludeKeywords.slice(0, 3).join(" / ")}`);
  }
  if (filters.sortBy === "year_desc") out.push("最新年份优先");
  else if (filters.sortBy === "year_asc") out.push("经典年份优先");
  else if (filters.sortBy === "missing_desc") out.push("缺集最多优先");
  if (out.length === 0) out.push("优先片库现片", "按观影状态自动排序");
  return out.slice(0, 6);
}

export function parseSpaceRecipe(rawJson: string | null | undefined, fallbackTitle: string): SpaceRecipe {
  if (!rawJson) {
    return { layout: "screening", headline: fallbackTitle, note: "", filters: {} };
  }
  try {
    const raw = JSON.parse(rawJson) as Record<string, unknown>;
    // Support SpaceDocumentV2 (`{ version: 2, query, spec }`) transparently
    const candidate = raw && raw.version === 2 && raw.query ? raw.query : raw;
    const parsed = SpaceRecipeSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  return { layout: "screening", headline: fallbackTitle, note: "", filters: {} };
}

function entryKey(entry: Pick<CinemaPosterEntry, "type" | "tmdbId">): string {
  return `${entry.type === "movie" ? "movie" : "tv"}:${entry.tmdbId}`;
}

/**
 * Pure live query engine shared across SSR, unit tests, and `<JsonRenderSpace>` StateStore.
 * Always filters & sorts live DB entries rather than static LLM snapshots.
 */
export function filterAndSortSpaceEntries(
  entries: readonly CinemaPosterEntry[],
  filters: SpaceFilterSpec,
  playedKeys: ReadonlySet<string>,
  inProgressKeys: ReadonlySet<string>,
): CinemaPosterEntry[] {
  const filtered = entries.filter((entry) => {
    const key = entryKey(entry);
    if (filters.mediaTypes && filters.mediaTypes.length > 0 && !filters.mediaTypes.includes(entry.type)) {
      return false;
    }
    if (filters.onlyUnwatched && playedKeys.has(key)) return false;
    if (filters.onlyInProgress && !inProgressKeys.has(key)) return false;
    if (filters.onlyComplete && entry.state !== "complete") return false;
    if (filters.onlyAiring && !entry.airing) return false;
    if (filters.onlyPartial && entry.state !== "partial") return false;
    if (filters.onlyReserved && entry.state !== "reserved") return false;
    if (filters.minYear && entry.year > 0 && entry.year < filters.minYear) return false;
    if (filters.maxYear && entry.year > 0 && entry.year > filters.maxYear) return false;

    if (typeof filters.maxRuntimeMinutes === "number" && filters.maxRuntimeMinutes > 0) {
      // Strictly require known runtime <= limit so 3-hour films with uncached runtime never
      // masquerade as matching a <=90/120min dial.
      if (
        typeof entry.runtimeMinutes !== "number" ||
        !Number.isFinite(entry.runtimeMinutes) ||
        entry.runtimeMinutes <= 0 ||
        entry.runtimeMinutes > filters.maxRuntimeMinutes
      ) {
        return false;
      }
    }

    const hay = [
      entry.title,
      entry.overview,
      ...(entry.genres ?? []),
      ...(entry.originCountries ?? []),
    ]
      .join(" ")
      .toLowerCase();

    if (filters.mood && filters.mood !== "all") {
      const moodKeywords = SPACE_MOOD_KEYWORDS[filters.mood];
      if (!moodKeywords.some((kw) => hay.includes(kw.toLowerCase()))) {
        return false;
      }
    }

    if (filters.keywords && filters.keywords.length > 0) {
      const hit = filters.keywords.some((kw) => hay.includes(kw.toLowerCase()));
      if (!hit) return false;
    }
    if (filters.excludeKeywords && filters.excludeKeywords.length > 0) {
      const blocked = filters.excludeKeywords.some((kw) => hay.includes(kw.toLowerCase()));
      if (blocked) return false;
    }
    return true;
  });

  const sortBy = filters.sortBy ?? "default";
  return [...filtered].sort((a, b) => {
    if (sortBy === "year_desc") return (b.year || 0) - (a.year || 0);
    if (sortBy === "year_asc") return (a.year || 9999) - (b.year || 9999);
    if (sortBy === "missing_desc") {
      const aMiss = a.state === "partial" ? 1 : 0;
      const bMiss = b.state === "partial" ? 1 : 0;
      if (aMiss !== bMiss) return bMiss - aMiss;
      return (b.year || 0) - (a.year || 0);
    }
    // default & unwatched_first: playable first -> in-progress -> unwatched -> newest
    const aPlayable = a.obtainedEpisodes > 0 ? 1 : 0;
    const bPlayable = b.obtainedEpisodes > 0 ? 1 : 0;
    if (aPlayable !== bPlayable) return bPlayable - aPlayable;
    const aProg = inProgressKeys.has(entryKey(a)) ? 1 : 0;
    const bProg = inProgressKeys.has(entryKey(b)) ? 1 : 0;
    if (aProg !== bProg) return bProg - aProg;
    const aPlayed = playedKeys.has(entryKey(a)) ? 1 : 0;
    const bPlayed = playedKeys.has(entryKey(b)) ? 1 : 0;
    if (aPlayed !== bPlayed) return aPlayed - bPlayed;
    return (b.year || 0) - (a.year || 0);
  });
}

/**
 * Instant deterministic natural-language rule updater supporting both ADDING and CLEARING
 * constraints, plus returning whether ANY concrete rule matched so callers never pretend
 * an unrecognized instruction succeeded or overwrite custom layouts.
 */
export function tuneSpaceRecipeWithMatchInfo(
  base: SpaceRecipe,
  instruction: string,
): { recipe: SpaceRecipe; matched: boolean } {
  const text = instruction.trim();
  const next: SpaceRecipe = {
    ...base,
    filters: {
      ...base.filters,
      ...(base.filters.keywords ? { keywords: [...base.filters.keywords] } : {}),
      ...(base.filters.excludeKeywords ? { excludeKeywords: [...base.filters.excludeKeywords] } : {}),
    },
  };
  let matched = false;

  // Full filter clear
  if (/清除筛选|清空筛选|重置筛选|恢复全部|全部显示/.test(text)) {
    next.filters = {};
    matched = true;
  }

  // Media type add / clear
  if (/全部类型|电影和剧|不限类型|都要看/.test(text)) {
    delete next.filters.mediaTypes;
    matched = true;
  } else if (/只看电影|只要电影|只要影/.test(text)) {
    next.filters.mediaTypes = ["movie"];
    matched = true;
  } else if (/只看剧|只要剧|美剧|剧集/.test(text)) {
    next.filters.mediaTypes = ["tv"];
    matched = true;
  } else if (/动漫|动画|番剧/.test(text)) {
    next.filters.mediaTypes = ["anime"];
    matched = true;
  }

  // Unwatched toggle / clear
  if (/取消避开已看|包含已看|已看也显示|看过的也要/.test(text)) {
    delete next.filters.onlyUnwatched;
    matched = true;
  } else if (/没看过|未看|避开已看|跳过已看/.test(text)) {
    next.filters.onlyUnwatched = true;
    matched = true;
  }

  // Status filters
  if (/在看|继续看|没看完/.test(text)) {
    next.filters.onlyInProgress = true;
    matched = true;
  } else if (/取消在看/.test(text)) {
    delete next.filters.onlyInProgress;
    matched = true;
  }

  if (/已收齐|完整|全集/.test(text)) {
    next.filters.onlyComplete = true;
    matched = true;
  } else if (/不限收齐/.test(text)) {
    delete next.filters.onlyComplete;
    matched = true;
  }

  if (/缺集|没收齐|待补/.test(text)) {
    next.filters.onlyPartial = true;
    matched = true;
  } else if (/追更|连载|更新中/.test(text)) {
    next.filters.onlyAiring = true;
    matched = true;
  } else if (/预定|待上映|未上映/.test(text)) {
    next.filters.onlyReserved = true;
    matched = true;
  }

  // Year filters add / clear
  if (/不限年代|取消年代|不限年份|清除年代/.test(text)) {
    delete next.filters.minYear;
    delete next.filters.maxYear;
    matched = true;
  } else {
    if (/经典|老片/.test(text)) {
      next.filters.maxYear = 2015;
      delete next.filters.minYear;
      matched = true;
    }
    const afterYear = text.match(/(20\d{2}|19\d{2})\s*年?(?:(?:以|之)?后|以来|\+)/);
    if (afterYear) {
      next.filters.minYear = Number(afterYear[1]);
      matched = true;
    }
    const beforeYear = text.match(/(20\d{2}|19\d{2})\s*年?(?:(?:以|之)?前|-)/);
    if (beforeYear) {
      next.filters.maxYear = Number(beforeYear[1]);
      matched = true;
    }
  }

  // Mood add / clear
  if (/不限气氛|全部气氛|取消气氛/.test(text)) {
    delete next.filters.mood;
    matched = true;
  } else if (/轻松|解压|合家欢|下饭/.test(text)) {
    next.filters.mood = "relax";
    matched = true;
  } else if (/烧脑|悬疑|推理/.test(text)) {
    next.filters.mood = "thrill";
    matched = true;
  } else if (/硬核科幻|科幻|太空/.test(text)) {
    next.filters.mood = "scifi";
    matched = true;
  } else if (/治愈|温暖|暖心/.test(text)) {
    next.filters.mood = "warm";
    matched = true;
  }

  // Runtime add / clear
  if (/不限时|不限时长|不限片长|取消时长/.test(text)) {
    delete next.filters.maxRuntimeMinutes;
    matched = true;
  } else if (/100\s*分钟|一个半小时|90\s*分钟|短一点/.test(text)) {
    next.filters.maxRuntimeMinutes = 100;
    matched = true;
  } else if (/(?:2|两)\s*小时|120\s*分钟|130\s*分钟/.test(text)) {
    next.filters.maxRuntimeMinutes = 130;
    matched = true;
  }

  // Keywords clear / exclusions
  if (/清除关键词|清空关键词/.test(text)) {
    delete next.filters.keywords;
    delete next.filters.excludeKeywords;
    matched = true;
  }
  const excludeMatch = text.match(/(?:不要|避开|不看|排除)(恐怖|血腥|惊悚|悬疑|爱情|喜剧|科幻|战争|纪录片)/g);
  if (excludeMatch) {
    const words = excludeMatch
      .map((m) => m.replace(/^(?:不要|避开|不看|排除)/, "").trim())
      .filter(Boolean);
    const merged = Array.from(new Set([...(next.filters.excludeKeywords ?? []), ...words]));
    if (merged.length > 0) {
      next.filters.excludeKeywords = merged.slice(0, 8);
      matched = true;
    }
  }

  // Sorting
  if (/按年份降序|最新优先|新的在前/.test(text)) {
    next.filters.sortBy = "year_desc";
    matched = true;
  } else if (/按年份升序|老片优先|经典在前/.test(text)) {
    next.filters.sortBy = "year_asc";
    matched = true;
  } else if (/缺集优先/.test(text)) {
    next.filters.sortBy = "missing_desc";
    matched = true;
  }

  // Layout
  if (/海报墙|网格|平铺/.test(text)) {
    next.layout = "shelf";
    matched = true;
  } else if (/放映厅|大图|推荐/.test(text)) {
    next.layout = "screening";
    matched = true;
  }

  if (!matched) {
    return { recipe: base, matched: false };
  }

  next.filters.ruleSummary = deriveRuleSummary(next.filters);
  next.note = `已按你的偏好调整：${text}`;
  return { recipe: next, matched: true };
}

export function tuneSpaceRecipeFromInstruction(base: SpaceRecipe, instruction: string): SpaceRecipe {
  return tuneSpaceRecipeWithMatchInfo(base, instruction).recipe;
}

export const VALID_SPACE_SLUG_RE = /^[a-z0-9\u4e00-\u9fa5][a-z0-9\u4e00-\u9fa5_-]{0,47}$/;

export function slugifySpaceTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return `space-${Date.now().toString(36)}`;
  return ascii.slice(0, 48);
}
