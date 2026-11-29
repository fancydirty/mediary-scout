import { z } from "zod";

export const SpaceMediaTypeSchema = z.enum(["movie", "tv", "anime"]);

export const SpaceFilterSpecSchema = z.object({
  mediaTypes: z.array(SpaceMediaTypeSchema).optional(),
  onlyUnwatched: z.boolean().optional(),
  onlyComplete: z.boolean().optional(),
  onlyAiring: z.boolean().optional(),
  minYear: z.number().int().min(1900).max(2100).optional(),
  maxYear: z.number().int().min(1900).max(2100).optional(),
  keywords: z.array(z.string().min(1).max(40)).max(8).optional(),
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
    const names = filters.mediaTypes.map((t) => (t === "movie" ? "电影" : t === "anime" ? "动画" : "剧集"));
    out.push(`仅看${names.join("与")}`);
  }
  if (filters.onlyUnwatched) out.push("自动避开已看完");
  if (filters.onlyComplete) out.push("仅看已收齐片源");
  if (filters.onlyAiring) out.push("聚焦追更中作品");
  if (filters.minYear) out.push(`${filters.minYear} 年及以后`);
  if (filters.maxYear) out.push(`${filters.maxYear} 年及以前`);
  if (filters.keywords && filters.keywords.length > 0) {
    out.push(`关键词：${filters.keywords.slice(0, 3).join(" / ")}`);
  }
  if (out.length === 0) out.push("优先片库现片", "按观影状态自动排序");
  return out.slice(0, 5);
}

export function parseSpaceRecipe(rawJson: string | null | undefined, fallbackTitle: string): SpaceRecipe {
  if (!rawJson) {
    return { layout: "screening", headline: fallbackTitle, note: "", filters: {} };
  }
  try {
    const parsed = SpaceRecipeSchema.safeParse(JSON.parse(rawJson));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  return { layout: "screening", headline: fallbackTitle, note: "", filters: {} };
}

/**
 * Instant deterministic natural-language rule updater so "一句话改写这个空间"
 * works reliably even offline / in demo mode, and merges cleanly on top of existing rules.
 */
export function tuneSpaceRecipeFromInstruction(base: SpaceRecipe, instruction: string): SpaceRecipe {
  const text = instruction.trim();
  const next: SpaceRecipe = {
    ...base,
    filters: {
      ...base.filters,
      keywords: [...(base.filters.keywords ?? [])],
    },
  };

  if (/只看电影|只要电影|只要影/.test(text)) {
    next.filters.mediaTypes = ["movie"];
  } else if (/只看剧|只要剧|美剧|剧集/.test(text)) {
    next.filters.mediaTypes = ["tv"];
  } else if (/动漫|动画|番剧/.test(text)) {
    next.filters.mediaTypes = ["anime"];
  } else if (/全部类型|电影和剧|不限类型/.test(text)) {
    delete next.filters.mediaTypes;
  }

  if (/没看过|未看|避开已看|跳过已看/.test(text)) {
    next.filters.onlyUnwatched = true;
  }
  if (/已收齐|完整|全集/.test(text)) {
    next.filters.onlyComplete = true;
  }
  if (/追更|连载|更新中/.test(text)) {
    next.filters.onlyAiring = true;
  }
  if (/经典|老片/.test(text)) {
    next.filters.maxYear = 2015;
    delete next.filters.minYear;
  }
  const yearMatch = text.match(/(20\d{2}|19\d{2})\s*年?(?:以后|之后|以来|\+)/);
  if (yearMatch) {
    next.filters.minYear = Number(yearMatch[1]);
  }
  if (/海报墙|网格|平铺/.test(text)) {
    next.layout = "shelf";
  } else if (/放映厅|大图|推荐/.test(text)) {
    next.layout = "screening";
  }

  const ruleSet = new Set(deriveRuleSummary(next.filters));
  if (text.length <= 28) {
    ruleSet.add(text);
  }
  next.filters.ruleSummary = [...ruleSet].slice(0, 5);
  next.note = `已按你的偏好调整：${text}`;
  return next;
}

export function slugifySpaceTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!ascii) return `space-${Date.now().toString(36)}`;
  return ascii.slice(0, 48);
}
