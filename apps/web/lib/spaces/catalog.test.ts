import { describe, expect, it } from "vitest";
import {
  buildJsonRenderSpaceSpec,
  deriveRuleSummary,
  parseSpaceRecipe,
  slugifySpaceTitle,
  tuneSpaceRecipeFromInstruction,
} from "./catalog";

describe("Mediary 2.0 declarative Space catalog", () => {
  it("builds a validated @json-render spec for screening and shelf layouts", () => {
    const screening = buildJsonRenderSpaceSpec({
      layout: "screening",
      headline: "深夜科幻厅",
      note: "适合关灯看",
      filters: { mediaTypes: ["movie"], onlyUnwatched: true, minYear: 2010 },
    });
    expect(screening.root).toBe("root");
    expect(screening.elements.root?.type).toBe("SpaceHeader");
    expect(screening.elements.spotlight?.type).toBe("ScreeningSpotlight");
    expect(screening.elements.rules?.type).toBe("RuleStrip");

    const shelf = buildJsonRenderSpaceSpec({
      layout: "shelf",
      headline: "周末番剧墙",
      note: "",
      filters: { mediaTypes: ["anime"] },
    });
    expect(shelf.elements.shelf?.type).toBe("PosterShelf");
    expect(shelf.elements.spotlight).toBeUndefined();
  });

  it("tunes existing recipes deterministically from Chinese natural-language instructions", () => {
    const base = parseSpaceRecipe(null, "今晚片单");
    const tuned = tuneSpaceRecipeFromInstruction(base, "只看电影，避开已看，2020年以后，改海报墙");

    expect(tuned.layout).toBe("shelf");
    expect(tuned.filters.mediaTypes).toEqual(["movie"]);
    expect(tuned.filters.onlyUnwatched).toBe(true);
    expect(tuned.filters.minYear).toBe(2020);
    expect(tuned.note).toContain("只看电影");
    expect(tuned.filters.ruleSummary?.length).toBeGreaterThan(0);

    const spec = buildJsonRenderSpaceSpec(tuned);
    expect(spec.elements.shelf?.type).toBe("PosterShelf");
  });

  it("recovers safely from corrupted JSON when parsing recipes", () => {
    const fallback = parseSpaceRecipe("{not valid json", "兜底空间");
    expect(fallback.headline).toBe("兜底空间");
    expect(fallback.layout).toBe("screening");
    expect(deriveRuleSummary(fallback.filters)).toEqual(["优先片库现片", "按观影状态自动排序"]);
  });

  it("slugifies Chinese and ASCII space titles cleanly", () => {
    expect(slugifySpaceTitle("深夜科幻 4K 厅")).toBe("深夜科幻-4k-厅");
    expect(slugifySpaceTitle("  !!!  ")).toMatch(/^space-/);
  });
});
