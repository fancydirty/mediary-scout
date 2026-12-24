/** V1 labels are presentation only. Unknown TMDB IDs remain valid, including future genres. */
const common = { 16: "动画", 18: "剧情", 35: "喜剧", 37: "西部", 80: "犯罪", 99: "纪录片", 9648: "悬疑", 10751: "家庭" };
export const TMDB_GENRES_ZH_V1: Readonly<Record<"movie" | "tv", Readonly<Partial<Record<number, string>>>>> = {
  movie: { ...common, 12: "冒险", 14: "奇幻", 27: "恐怖", 28: "动作", 36: "历史", 53: "惊悚", 878: "科幻",
    10402: "音乐", 10749: "爱情", 10752: "战争", 10770: "电视电影" },
  tv: { ...common, 10759: "动作冒险", 10762: "儿童", 10763: "新闻", 10764: "真人秀", 10765: "科幻奇幻",
    10766: "肥皂剧", 10767: "脱口秀", 10768: "战争政治" },
};

// 16 safe integers cost at most 273 ASCII bytes including brackets and separators.
export const MAX_TITLE_GENRES = 16;

/** Reject the entire field on malformed input. Only an actual [] means verified empty. */
export function normalizeGenreIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TITLE_GENRES) return undefined;
  const ids = new Set<number>();
  for (const id of value) {
    if (!Number.isSafeInteger(id) || id <= 0) return undefined;
    ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

export function withTitleGenres<T extends object>(title: T, previous?: unknown): Omit<T, "genres"> & { genres?: number[] } {
  const { genres: raw, ...rest } = title as T & { genres?: unknown };
  const genres = normalizeGenreIds(raw) ?? normalizeGenreIds(previous);
  return genres ? { ...rest, genres } : rest;
}
