import {
  autoFixSpec,
  buildUserPrompt,
  createSpecStreamCompiler,
  deepMergeSpec,
  type Spec,
} from "@json-render/core";
import { generateText, type LanguageModel } from "ai";
import {
  buildDefaultSpaceSpec,
  mediarySpaceCatalog,
  validateAndRepairSpaceSpec,
  type SpaceDocumentV2,
} from "./catalog";
import {
  SpaceRecipeSchema,
  deriveRuleSummary,
  hasPrecedingNegationCue,
  tuneSpaceRecipeWithMatchInfo,
  type SpaceRecipe,
} from "./recipe";

export interface TuneSpaceDocumentInput {
  slug: string;
  baseDoc: SpaceDocumentV2;
  instruction: string;
  librarySamples: Array<{
    title: string;
    year: number;
    type: "movie" | "tv" | "anime";
    overview?: string;
    genres?: string[];
    runtimeMinutes?: number | null;
  }>;
  runtimeStats?: Record<string, number> | undefined;
  model?: LanguageModel | null | undefined;
}

export interface TuneSpaceDocumentResult {
  doc: SpaceDocumentV2;
  /** Back-compat alias pointing to `doc.query` */
  recipe: SpaceRecipe;
  /**
   * Honest provenance:
   * - `"llm"`: both query rules AND `@json-render` Spec were genuinely composed/patched by LLM
   * - `"partial"`: LLM updated query rules, while Spec layout fell back to deterministic builder
   * - `"fallback"`: offline / Demo / deterministic rule engine matched concrete rule(s)
   * - `"unchanged"`: LLM failed/unavailable AND zero deterministic rules matched — baseDoc preserved untouched!
   */
  source: "llm" | "partial" | "fallback" | "unchanged";
  unchanged?: boolean | undefined;
  message?: string | undefined;
}

function buildSpaceComposerSystemPrompt(): string {
  return mediarySpaceCatalog.prompt({
    mode: "standalone",
    editModes: ["patch", "merge"],
    system: [
      "你是巡影（Mediary）影院空间设计师，负责用受控的 `@json-render` 影院积木为用户编排或微调动态空间。",
      "你只需输出标准 RFC 6902 JSONL Patch 行（每行一个 JSON patch 对象），不要输出 Markdown 围栏或多余解释文字。",
    ].join("\n"),
    customRules: [
      "【强制中文与零黑话】所有给用户看的文案（headline、note、eyebrow、title、label、emptyHint、body）必须用自然、简洁、有质感的中文，绝不出现 302、Remux、SQLite、JSON、Emby API、TMDB ID、PanSou 等工程词。",
      "【绝不伪造片库数据】禁止在 `/state` 中编造假电影、假剧集、假网盘或假通知！所有列表组件（ScreeningSpotlight / PosterShelf / AiringRail / HealthPanel）一律通过 `dataset` 属性自动绑定运行时实时数据 `/datasets/*`，MetricStrip 的 value 绑定 `/stats/*`。",
      "【结构克制】整棵积木树元素总数 ≤ 20、深度 ≤ 4，根节点保持为 `SpaceStack` 或 `SpaceGrid`。",
      "【站内导航白名单】`navigate` 动作的 `path` 只能是 `/settings?tab=drives`、`/notifications`、`/muse`、`/spaces` 等站内相对路径，严禁外部 URL。",
      "【保留实时筛选】若空间面向片单挑选，尽量保留 `FilterDial` 和 `CalloutCard` 空态引导。",
    ],
  });
}

function tryCompileSpecFromLlmText(rawText: string, currentSpec: Spec): Spec | null {
  const cleaned = rawText
    .replace(/^```(?:jsonl?|spec)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  if (!cleaned) return null;

  // 1. Primary path: RFC 6902 JSONL patch stream compiled on top of `currentSpec`.
  // Use `createSpecStreamCompiler` and REQUIRE `getPatches().length > 0` so 0-patch prose
  // or JSON Merge Patch objects NEVER silently masquerade as a successful patch!
  try {
    const compiler = createSpecStreamCompiler<Spec>(structuredClone(currentSpec));
    compiler.push(`${cleaned}\n`);
    if (compiler.getPatches().length > 0) {
      const compiled = compiler.getResult();
      if (compiled && compiled.root && compiled.elements && Object.keys(compiled.elements).length > 0) {
        return compiled;
      }
    }
  } catch {
    // fall through to full JSON / JSON Merge Patch handling
  }

  // 2. Fallback: full JSON Spec object OR RFC 7396 JSON Merge Patch
  try {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const obj = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        if (
          typeof obj.root === "string" &&
          obj.elements &&
          typeof obj.elements === "object" &&
          !Array.isArray(obj.elements) &&
          Object.keys(obj.elements as Record<string, unknown>).length > 0
        ) {
          return obj as unknown as Spec;
        }
        if ("root" in obj || "elements" in obj || "state" in obj) {
          const baseline = structuredClone(currentSpec);
          const merged = deepMergeSpec(
            structuredClone(currentSpec) as unknown as Record<string, unknown>,
            obj,
          ) as unknown as Spec;
          if (JSON.stringify(merged) !== JSON.stringify(baseline)) {
            return merged;
          }
        }
      }
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

/**
 * Step A: Ask LLM for structured `SpaceRecipe` query updates (mediaTypes, year range, keywords,
 * exclusions, sorting, headline/note) — stays 100% live against DB on every render.
 */
async function tuneQueryRulesWithLlm(
  baseQuery: SpaceRecipe,
  instruction: string,
  librarySamples: TuneSpaceDocumentInput["librarySamples"],
  model: LanguageModel,
): Promise<SpaceRecipe | null> {
  const sampleText =
    librarySamples.length > 0
      ? librarySamples
          .slice(0, 14)
          .map((e) => {
            const extras = [
              e.genres?.length ? `题材:${e.genres.slice(0, 3).join("/")}` : "",
              e.runtimeMinutes ? `${e.runtimeMinutes}分钟` : "",
            ]
              .filter(Boolean)
              .join(", ");
            return `- ${e.title} (${e.year}, ${e.type}${extras ? `, ${extras}` : ""}): ${(e.overview ?? "").slice(0, 50)}`;
          })
          .join("\n")
      : "（片库当前为空）";

  try {
    const res = await generateText({
      model,
      abortSignal: AbortSignal.timeout(45_000),
      system: [
        "你是巡影（Mediary）动态空间的筛选规则解析器。",
        "根据用户的一句话指令，更新片单的实时查询规则，只输出一个严格 JSON 对象（不要 Markdown 围栏）：",
        '{"layout":"screening"|"shelf","headline":"短标题","note":"一句自然中文策展说明","filters":{"mediaTypes":["movie"],"onlyUnwatched":true,"onlyComplete":false,"onlyAiring":false,"onlyPartial":false,"onlyReserved":false,"onlyInProgress":false,"minYear":2010,"maxYear":2026,"mood":"all"|"relax"|"thrill"|"scifi"|"warm","maxRuntimeMinutes":130,"keywords":["科幻"],"excludeKeywords":["恐怖"],"sortBy":"default"|"year_desc"|"year_asc"|"unwatched_first"|"missing_desc"}}',
        "只保留用户需要启用的筛选字段；若用户说「清除/不限某条件」，直接省略对应字段。严禁输出工程黑话。",
      ].join("\n"),
      prompt: [
        `【当前规则】\n${JSON.stringify(baseQuery)}`,
        `\n【片库样本】\n${sampleText}`,
        `\n【用户调整指令】\n${instruction}`,
      ].join("\n"),
    });

    const raw = res.text.trim();
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    const parsed = SpaceRecipeSchema.safeParse(JSON.parse(raw.slice(first, last + 1)));
    if (!parsed.success) return null;
    const recipe = parsed.data;
    recipe.filters.ruleSummary = deriveRuleSummary(recipe.filters);
    return recipe;
  } catch {
    return null;
  }
}

/**
 * Step B: Genuine `@json-render` Spec composition using official `catalog.prompt()`,
 * `buildUserPrompt({ currentSpec, editModes: ["patch", "merge"] })`, `compileSpecStream`,
 * `validateAndRepairSpaceSpec`, and a bounded 1-shot LLM repair loop before deterministic fallback.
 */
async function composeSpecWithLlm(
  currentSpec: Spec,
  instruction: string,
  tunedQuery: SpaceRecipe,
  runtimeStats: Record<string, number> | undefined,
  model: LanguageModel,
): Promise<Spec | null> {
  const systemPrompt = buildSpaceComposerSystemPrompt();
  const userPrompt = buildUserPrompt({
    prompt: [
      `用户自然语言指令：${instruction}`,
      `已解析的新标题与说明：headline="${tunedQuery.headline}"，note="${tunedQuery.note}"，期望主版式=${tunedQuery.layout === "shelf" ? "海报墙(PosterShelf)" : "放映推荐位(ScreeningSpotlight)"}。`,
      "请直接基于当前 Spec 输出精确的 RFC 6902 JSONL Patch，支持增删/重组 SpaceStack、SpaceGrid、MetricStrip、FilterDial、ScreeningSpotlight、PosterShelf、AiringRail、HealthPanel、CalloutCard、ActionButton。",
    ].join("\n"),
    currentSpec,
    ...(runtimeStats ? { state: { stats: runtimeStats } } : {}),
    editModes: ["patch", "merge"],
  });

  try {
    const res1 = await generateText({
      model,
      abortSignal: AbortSignal.timeout(45_000),
      system: systemPrompt,
      prompt: userPrompt,
    });

    const candidate1 = tryCompileSpecFromLlmText(res1.text, currentSpec);
    if (candidate1) {
      const check1 = validateAndRepairSpaceSpec(candidate1);
      if (check1.valid && check1.spec) {
        return check1.spec;
      }

      // Bounded 1-shot LLM repair round feeding exact `formattedIssues` back!
      const repairRes = await generateText({
        model,
        abortSignal: AbortSignal.timeout(45_000),
        system: systemPrompt,
        prompt: [
          "刚才生成的 `@json-render` Spec 校验未通过，请针对下列问题输出修复用的 RFC 6902 JSONL Patch：",
          check1.formattedIssues,
          "\n当前待修复 Spec：",
          JSON.stringify(candidate1),
        ].join("\n"),
      });
      const candidate2 = tryCompileSpecFromLlmText(repairRes.text, candidate1);
      if (candidate2) {
        const check2 = validateAndRepairSpaceSpec(candidate2);
        if (check2.valid && check2.spec) return check2.spec;
        const lossy = autoFixSpec(candidate2, { lossy: true }).spec;
        const checkLossy = validateAndRepairSpaceSpec(lossy);
        if (checkLossy.valid && checkLossy.spec) return checkLossy.spec;
      }
    } else {
      // Attempt 1 returned unparseable prose / no-op: give LLM 1 bounded retry demanding valid JSONL patches
      const retryRes = await generateText({
        model,
        abortSignal: AbortSignal.timeout(45_000),
        system: systemPrompt,
        prompt: [
          "上一次输出未包含任何有效的 RFC 6902 JSONL Patch 或 JSON Merge Patch 对象。",
          "请直接输出至少一条合法 JSONL Patch（每行一个 `{\"op\":\"replace\"|\"add\"|\"remove\",\"path\":\"/...\",\"value\":...}`）以完成用户要求，不要输出解释文本：",
          `用户指令：${instruction}`,
          `当前 Spec：${JSON.stringify(currentSpec)}`,
        ].join("\n"),
      });
      const retryCandidate = tryCompileSpecFromLlmText(retryRes.text, currentSpec);
      if (retryCandidate) {
        const checkRetry = validateAndRepairSpaceSpec(retryCandidate);
        if (checkRetry.valid && checkRetry.spec) return checkRetry.spec;
      }
    }
  } catch {
    // Fall back cleanly to deterministic spec builder
  }

  return null;
}

/**
 * Full Space tuner & `@json-render` Spec composer.
 * Uses the user's configured LLM when available; falls back cleanly and deterministically
 * when offline / in Demo mode (including multi-block keyword hints like "加一个追更栏" / "加片源巡检").
 */
export async function tuneSpaceDocumentWithLlm(
  input: TuneSpaceDocumentInput,
): Promise<TuneSpaceDocumentResult> {
  if (input.model) {
    const llmQuery = await tuneQueryRulesWithLlm(
      input.baseDoc.query,
      input.instruction,
      input.librarySamples,
      input.model,
    );
    if (!llmQuery) {
      return {
        doc: input.baseDoc,
        recipe: input.baseDoc.query,
        source: "unchanged",
        unchanged: true,
        message: "AI 模型这次没能给出可用的调整，已保留当前空间，请稍后重试或换个说法",
      };
    }

    const composedSpec = await composeSpecWithLlm(
      input.baseDoc.spec,
      input.instruction,
      llmQuery,
      input.runtimeStats,
      input.model,
    );

    if (composedSpec) {
      return {
        doc: { version: 2, query: llmQuery, spec: composedSpec },
        recipe: llmQuery,
        source: "llm",
      };
    }

    const fallbackSpec = buildDeterministicSpecFromInstruction(llmQuery, input.instruction, input.slug);
    return {
      doc: { version: 2, query: llmQuery, spec: fallbackSpec },
      recipe: llmQuery,
      source: "partial",
    };
  }

  const deterministic = tuneSpaceRecipeWithMatchInfo(input.baseDoc.query, input.instruction);
  const layoutHintRe = /追更栏|追更日历|播出排期|片源巡检|网盘状态|异常监控|双栏|并排|分栏/g;
  let hasPositiveLayoutHint = false;
  let negatedLayoutHint = false;
  for (const m of input.instruction.matchAll(layoutHintRe)) {
    if (hasPrecedingNegationCue(input.instruction, m.index ?? 0)) {
      negatedLayoutHint = true;
    } else {
      hasPositiveLayoutHint = true;
    }
  }

  if ((deterministic.negationDetected || negatedLayoutHint) && !deterministic.explicitNegationMatched) {
    return {
      doc: input.baseDoc,
      recipe: input.baseDoc.query,
      source: "unchanged",
      unchanged: true,
      message: "离线模式看不懂带否定的说法，已保留当前空间；配置 AI 模型后可用自然语言精调",
    };
  }

  // Honest fallback guard: when offline AND ZERO deterministic rules matched,
  // NEVER clobber the user's existing custom Spec or claim "已按你的偏好调整"!
  if (!deterministic.matched && !hasPositiveLayoutHint) {
    return {
      doc: input.baseDoc,
      recipe: input.baseDoc.query,
      source: "unchanged",
      unchanged: true,
      message: "未能识别有效调整条件，已保留当前空间",
    };
  }

  const fallbackSpec = buildDeterministicSpecFromInstruction(
    deterministic.recipe,
    input.instruction,
    input.slug,
  );
  return {
    doc: { version: 2, query: deterministic.recipe, spec: fallbackSpec },
    recipe: deterministic.recipe,
    source: "fallback",
  };
}

export function buildDeterministicSpecFromInstruction(
  query: SpaceRecipe,
  instruction: string,
  slug: string,
): Spec {
  const base = buildDefaultSpaceSpec(query, slug);
  const rootEl = base.elements[base.root];
  if (!rootEl || !Array.isArray(rootEl.children)) return base;

  const hasUnnegatedHint = (re: RegExp): boolean => {
    const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of instruction.matchAll(globalRe)) {
      if (!hasPrecedingNegationCue(instruction, m.index ?? 0)) return true;
    }
    return false;
  };

  const wantsAiring = hasUnnegatedHint(/追更栏|追更日历|播出排期/) && !base.elements["airingRail"];
  const wantsHealth = hasUnnegatedHint(/片源巡检|网盘状态|异常监控/) && !base.elements["healthPanel"];
  const wantsTwoCol = hasUnnegatedHint(/双栏|并排|分栏/);

  if (wantsTwoCol && wantsAiring && wantsHealth) {
    base.elements["opsGrid"] = {
      type: "SpaceGrid",
      props: { columns: 2, ratio: "wide-left", gap: "lg" },
      children: ["airingRail", "healthPanel"],
    };
    base.elements["airingRail"] = {
      type: "AiringRail",
      props: { showWeekStrip: true, showAiring: true, showPending: true },
      children: [],
    };
    base.elements["healthPanel"] = {
      type: "HealthPanel",
      props: { showNotices: true, showDrives: true, onlyActionable: true },
      children: [],
    };
    rootEl.children = [...rootEl.children, "opsGrid"];
    return base;
  }

  if (wantsAiring) {
    base.elements["airingRail"] = {
      type: "AiringRail",
      props: { showWeekStrip: true, showAiring: true, showPending: true },
      children: [],
    };
    rootEl.children = [...rootEl.children, "airingRail"];
  }
  if (wantsHealth) {
    base.elements["healthPanel"] = {
      type: "HealthPanel",
      props: { showNotices: true, showDrives: true, onlyActionable: true },
      children: [],
    };
    rootEl.children = [...rootEl.children, "healthPanel"];
  }
  return base;
}

/** Back-compat export kept for any existing caller/tests. */
export async function tuneSpaceRecipeWithLlm(input: {
  baseRecipe: SpaceRecipe;
  instruction: string;
  librarySamples: TuneSpaceDocumentInput["librarySamples"];
  model?: LanguageModel | null;
}): Promise<{ recipe: SpaceRecipe; source: "llm" | "partial" | "fallback" | "unchanged" }> {
  const res = await tuneSpaceDocumentWithLlm({
    slug: "tonight",
    baseDoc: {
      version: 2,
      query: input.baseRecipe,
      spec: buildDefaultSpaceSpec(input.baseRecipe, "tonight"),
    },
    instruction: input.instruction,
    librarySamples: input.librarySamples,
    model: input.model,
  });
  return { recipe: res.recipe, source: res.source };
}
