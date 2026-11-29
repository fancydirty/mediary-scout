import { defineCatalog, validateSpec, type Spec } from "@json-render/core";
import { schema } from "@json-render/react";
import { z } from "zod";
import { deriveRuleSummary, type SpaceRecipe } from "./recipe";

export {
  SpaceFilterSpecSchema,
  SpaceMediaTypeSchema,
  SpaceRecipeSchema,
  deriveRuleSummary,
  parseSpaceRecipe,
  slugifySpaceTitle,
  tuneSpaceRecipeFromInstruction,
  type SpaceFilterSpec,
  type SpaceRecipe,
} from "./recipe";

/**
 * Controlled `@json-render/core` catalog for custom Mediary Spaces.
 * AI can ONLY compose spaces out of these fixed, hand-crafted studio blocks —
 * never arbitrary HTML/CSS/JS plugins.
 *
 * Note: imports `@json-render/react` (`schema`), so only import this file from
 * client components or client/node unit tests — server routes import `./recipe`.
 */
export const mediarySpaceCatalog = defineCatalog(schema, {
  components: {
    SpaceHeader: {
      props: z.object({
        headline: z.string(),
        note: z.string().optional(),
      }),
      description: "Clean editorial header for a custom cinema space.",
    },
    RuleStrip: {
      props: z.object({
        rules: z.array(z.string()),
      }),
      description: "Quiet single-line strip summarizing the space's active curation rules.",
    },
    ScreeningSpotlight: {
      props: z.object({
        emptyHint: z.string().optional(),
      }),
      description: "7:5 editorial screening room spotlighting the top match plus ranked queue.",
    },
    PosterShelf: {
      props: z.object({
        title: z.string().optional(),
        limit: z.number().int().min(1).max(24).optional(),
      }),
      description: "Clean 6-up uncluttered poster wall matching the space filters.",
    },
  },
  actions: {},
});

/** Build a validated `@json-render` Spec tree from a safe `SpaceRecipe`. */
export function buildJsonRenderSpaceSpec(recipe: SpaceRecipe): Spec {
  const rules =
    recipe.filters.ruleSummary && recipe.filters.ruleSummary.length > 0
      ? recipe.filters.ruleSummary
      : deriveRuleSummary(recipe.filters);

  const elements: Spec["elements"] = {
    root: {
      type: "SpaceHeader",
      props: { headline: recipe.headline, note: recipe.note },
      children: [recipe.layout === "shelf" ? "shelf" : "spotlight", ...(rules.length > 0 ? ["rules"] : [])],
    },
    ...(recipe.layout === "shelf"
      ? {
          shelf: {
            type: "PosterShelf",
            props: { title: "空间片单", limit: 18 },
            children: [],
          },
        }
      : {
          spotlight: {
            type: "ScreeningSpotlight",
            props: { emptyHint: "当前筛选条件下片库暂时没有匹配影片，可以让影伴帮你补几部。" },
            children: [],
          },
        }),
    ...(rules.length > 0
      ? {
          rules: {
            type: "RuleStrip",
            props: { rules },
            children: [],
          },
        }
      : {}),
  };

  const spec: Spec = { root: "root", elements };
  validateSpec(spec);
  return spec;
}
