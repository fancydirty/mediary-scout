import { connection, NextResponse, type NextRequest } from "next/server";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { getCinemaLibraryData } from "../../../../lib/cinema-library";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  buildDefaultSpaceSpec,
  parseSpaceDocument,
  type SpaceDocumentV2,
} from "../../../../lib/spaces/catalog";
import { tuneSpaceDocumentWithLlm } from "../../../../lib/spaces/llm-tune";
import {
  VALID_SPACE_SLUG_RE,
  deriveRuleSummary,
  slugifySpaceTitle,
  type SpaceRecipe,
} from "../../../../lib/spaces/recipe";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

const BUILTIN_SPACE_TITLES: Record<string, string> = {
  tonight: "今晚片单",
  schedule: "追更日历",
  health: "片源巡检",
};

function resolveSpaceKind(slug: string): "tonight" | "schedule" | "health" | "custom" {
  if (slug === "tonight" || slug === "schedule" || slug === "health") return slug;
  return "custom";
}

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const spaces =
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? await repo.listMuseSpaces(accountId)
      : [];
  return NextResponse.json({ spaces }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Tune any built-in (`tonight` / `schedule` / `health`) or custom Space using genuine
 * `@json-render` Spec composition (`catalog.prompt()` + `buildUserPrompt()` + `compileSpecStream`
 * + strict validation & repair), or reset a Space cleanly back to its studio preset.
 */
const SpaceMutationBodySchema = z.object({
  slug: z.string().max(80).optional(),
  title: z.string().max(120).optional(),
  instruction: z.string().max(2000).optional(),
  storageId: z.string().max(120).optional(),
  reset: z.boolean().optional(),
});

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }

  const rawBody = await request.json().catch(() => null);
  const parsedBody = SpaceMutationBodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return NextResponse.json({ error: "空间请求参数格式无效" }, { status: 400 });
  }
  const body = parsedBody.data;
  const instruction = (body.instruction ?? "").trim();
  const wantsReset = body.reset === true;
  if (!wantsReset && !instruction) {
    return NextResponse.json({ error: "请输入调整说明" }, { status: 400 });
  }

  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const demo = isDemoMode();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录后再修改空间" }, { status: 401 });
  }

  let slug: string;
  if (typeof body.slug === "string" && body.slug.trim()) {
    const rawSlug = body.slug.trim();
    if (!VALID_SPACE_SLUG_RE.test(rawSlug)) {
      return NextResponse.json({ error: "空间标识格式无效" }, { status: 400 });
    }
    slug = rawSlug;
  } else {
    slug = slugifySpaceTitle(body.title?.trim() || instruction.slice(0, 12));
  }

  const title =
    body.title?.trim() ||
    BUILTIN_SPACE_TITLES[slug] ||
    instruction.slice(0, 14) ||
    "自定义空间";
  const storageId =
    typeof body.storageId === "string" && body.storageId.trim() ? body.storageId.trim() : undefined;

  const existingList =
    accountId && accountId !== "acct_unauthenticated" && repo.listMuseSpaces
      ? await repo.listMuseSpaces(accountId)
      : [];
  const existing = existingList.find((s) => s.slug === slug);

  let nextDoc: SpaceDocumentV2;
  let source: "llm" | "partial" | "fallback" | "reset" = "fallback";

  if (wantsReset) {
    const builtinTitle = BUILTIN_SPACE_TITLES[slug];
    if (!builtinTitle) {
      return NextResponse.json({ error: "仅内置空间支持恢复默认预设" }, { status: 400 });
    }
    const resetQuery: SpaceRecipe = {
      layout: "screening",
      headline: builtinTitle,
      note: "",
      filters: { ruleSummary: deriveRuleSummary({}) },
    };
    nextDoc = {
      version: 2,
      query: resetQuery,
      spec: buildDefaultSpaceSpec(resetQuery, slug),
    };
    source = "reset";
  } else {
    const baseDoc = parseSpaceDocument(existing?.specJson, existing?.title ?? title, slug);
    let model: LanguageModel | null = null;
    let librarySamples: Array<{ title: string; year: number; type: "movie" | "tv" | "anime"; overview?: string }> = [];
    let runtimeStats: Record<string, number> | undefined;

    if (!demo && accountId && accountId !== "acct_unauthenticated") {
      try {
        const settings = getAccountScopedSettings(accountId);
        const llmCfg = await resolveAgentModelConfig(settings);
        if (!llmConfigError(llmCfg)) {
          model = createAgentModel({
            ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
            ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
            ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
            providerName: "mediary-space-tuner",
          });
        }
      } catch (err) {
        console.warn("[api/muse/spaces] Failed to initialize agent model for space tuning:", err);
        model = null;
      }

      if (model) {
        try {
          const lib = await getCinemaLibraryData(storageId);
          librarySamples = lib.posterEntries.slice(0, 15).map((e) => ({
            title: e.title,
            year: e.year,
            type: e.type,
            overview: e.overview,
          }));
          runtimeStats = {
            libraryCount: lib.libraryCount,
            inProgressCount: lib.continueWatching.length,
          };
        } catch (err) {
          console.warn("[api/muse/spaces] Failed to sample cinema library context (continuing with LLM):", err);
        }
      }
    }

    const tuned = await tuneSpaceDocumentWithLlm({
      slug,
      baseDoc,
      instruction,
      librarySamples,
      ...(runtimeStats ? { runtimeStats } : {}),
      model,
    });
    nextDoc = tuned.doc;
    source = tuned.source;
  }

  if (!demo && accountId && accountId !== "acct_unauthenticated") {
    if (wantsReset && BUILTIN_SPACE_TITLES[slug]) {
      if (!repo.deleteMuseSpace) {
        return NextResponse.json({ error: "当前存储不支持重置空间" }, { status: 501 });
      }
      // Resetting a built-in space deletes its custom override row so preset stays authoritative
      await repo.deleteMuseSpace(accountId, slug);
    } else {
      if (!repo.upsertMuseSpace) {
        return NextResponse.json({ error: "当前存储不支持保存空间" }, { status: 501 });
      }
      await repo.upsertMuseSpace({
        id: existing?.id ?? `space_${slug}_${accountId}`,
        accountId,
        slug,
        title: existing?.title ?? title,
        kind: resolveSpaceKind(slug),
        specJson: JSON.stringify(nextDoc),
        pinned: existing?.pinned ?? true,
        status: "active",
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return NextResponse.json({
    ok: true,
    slug,
    doc: nextDoc,
    recipe: nextDoc.query,
    source,
  });
}

export async function DELETE(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const slug = (request.nextUrl.searchParams.get("slug") ?? "").trim();
  if (!slug || !VALID_SPACE_SLUG_RE.test(slug) || slug === "tonight" || slug === "schedule" || slug === "health") {
    return NextResponse.json({ error: "内置空间或非法标识不可删除" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  if (!repo.deleteMuseSpace) {
    return NextResponse.json({ error: "当前存储不支持删除空间" }, { status: 501 });
  }
  await repo.deleteMuseSpace(accountId, slug);
  return NextResponse.json({ ok: true });
}
