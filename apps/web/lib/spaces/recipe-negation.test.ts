import { describe, expect, it } from "vitest";
import { tuneSpaceRecipeWithMatchInfo, type SpaceRecipe } from "./recipe";

const BASE_RECIPE: SpaceRecipe = {
  layout: "screening",
  headline: "今晚片单",
  note: "默认说明",
  filters: {
    onlyUnwatched: true,
    minYear: 2018,
  },
};

describe("offline SpaceRecipe deterministic negation guard (B2-1)", () => {
  it.each([
    "取消未看",
    "不要动画只看真人剧",
    "不要动画，只看真人剧",
    "只看电影，不要动画",
    "别看番剧",
    "不想看轻松片",
    "去掉海报墙",
    "除了科幻都可以",
    "并非2020年以后",
    "不是全集也行",
    "少点烧脑",
    "不再只看电影",
  ])("detects unsupported negation on positive keyword and preserves base recipe: %s", (instruction) => {
    const res = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, instruction);
    expect(res.negationDetected).toBe(true);
    expect(res.matched).toBe(false);
    expect(res.recipe).toBe(BASE_RECIPE);
  });

  it("honors explicit exclusion rules like 不要恐怖 and 不要科幻 without triggering false positive mood", () => {
    const horror = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "不要恐怖");
    expect(horror.matched).toBe(true);
    expect(horror.negationDetected).toBe(false);
    expect(horror.recipe.filters.excludeKeywords).toEqual(["恐怖"]);

    const scifi = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "不要科幻，只看电影");
    expect(scifi.matched).toBe(true);
    expect(scifi.negationDetected).toBe(false);
    expect(scifi.recipe.filters.excludeKeywords).toEqual(["科幻"]);
    expect(scifi.recipe.filters.mood).toBeUndefined();
    expect(scifi.recipe.filters.mediaTypes).toEqual(["movie"]);
  });

  it("honors explicit clear rules such as 取消避开已看 and 不限年代", () => {
    const res = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "取消避开已看，不限年代");
    expect(res.matched).toBe(true);
    expect(res.negationDetected).toBe(false);
    expect(res.recipe.filters.onlyUnwatched).toBeUndefined();
    expect(res.recipe.filters.minYear).toBeUndefined();
  });

  it("applies normal positive instructions without false negation hits (including 特别轻松)", () => {
    const onlyMovies = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "只看电影");
    expect(onlyMovies.matched).toBe(true);
    expect(onlyMovies.negationDetected).toBe(false);
    expect(onlyMovies.recipe.filters.mediaTypes).toEqual(["movie"]);

    const after2015 = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "2015 年以后");
    expect(after2015.matched).toBe(true);
    expect(after2015.negationDetected).toBe(false);
    expect(after2015.recipe.filters.minYear).toBe(2015);

    const veryRelax = tuneSpaceRecipeWithMatchInfo(BASE_RECIPE, "今晚想看特别轻松的合家欢");
    expect(veryRelax.matched).toBe(true);
    expect(veryRelax.negationDetected).toBe(false);
    expect(veryRelax.recipe.filters.mood).toBe("relax");
  });
});
