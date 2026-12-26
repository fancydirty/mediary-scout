import { cuePreferenceRevision, loadCueWorkspaceMemories, legacyMemoryRecords, mergeWorkspaceNotes } from "../../../../../lib/cue/cue-workspace";
import { canEditCueMemory, CUE_READ_ONLY } from "../../../../../lib/cue/memory-scope";
import { commitCueSleep, CueSleepConflict, cueSleepPlanSchema, previewCueSleep, undoCueSleep } from "../../../../../lib/cue/sleep-synthesis";
import { connection, NextResponse, type NextRequest } from "next/server";
import type { LanguageModel } from "ai";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import { z } from "zod";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  extractImportedMemories,
} from "../../../../../lib/cue/brain-files";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getSessionSecret,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../../../../../lib/workflow-runtime";

const BodySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.enum(["preview", "consolidate"]), consent: z.string().length(43).optional() }).strict(),
  z.object({ mode: z.literal("commit"), plan: cueSleepPlanSchema }).strict(),
  z.object({ mode: z.literal("undo"), id: z.string().length(43) }).strict(),
  z.object({
    mode: z.literal("import"),
    rawText: z.string().trim().min(2).max(6000),
  }).strict(),
]);

async function resolveOptionalModel(accountId: string) {
  try {
    const repo = getWorkflowRepository();
    const settings = getAccountScopedSettings(accountId, repo);
    const llmCfg = await resolveAgentModelConfig(settings, "fast", process.env, false);
    if (llmConfigError(llmCfg) || llmCfg.source === "free-preset" || !llmCfg.baseURL) return;
    // Single-shot consent only covers the displayed primary model; never fail over to a standby provider.
    const { fallback: _disabledFallback, ...singleModelCfg } = llmCfg;
    return {
      label: new URL(llmCfg.baseURL).hostname + " · " + llmCfg.modelId,
      identity: JSON.stringify([llmCfg.baseURL, llmCfg.modelId]),
      create: () => createAgentModel({ ...singleModelCfg, providerName: "mediary-cue-memory",
        ssrfPolicy: llmCfg.ssrfPolicy ?? { blockPrivateAndLoopback: false, requireHttps: false } }),
    };
  } catch {
    return;
  }
}

const NO_STORE = { "Cache-Control": "no-store" } as const;


export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403, headers: NO_STORE });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415, headers: NO_STORE });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
  }

  const raw = await request.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "请求参数无效" }, { status: 400, headers: NO_STORE });
  }

  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) {
    return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403, headers: NO_STORE });
  }
  const data = parsed.data;
  if (data.mode !== "import") {
    try {
      if (data.mode === "undo") {
        await undoCueSleep(repo, accountId, data.id);
      } else if (data.mode === "commit") {
        await commitCueSleep(repo, accountId, await getSessionSecret(), data.plan);
      } else {
        const preview = await previewCueSleep(repo, accountId, await getSessionSecret(), {
          model: await resolveOptionalModel(accountId), consent: data.consent, signal: request.signal,
        });
        return NextResponse.json(preview, { headers: NO_STORE });
      }
      return NextResponse.json({ ok: true, mode: data.mode }, { headers: NO_STORE });
    } catch (error) {
      const conflict = error instanceof CueSleepConflict || (error instanceof Error && error.message === "工作区版本已变化，请重试");
      return NextResponse.json({ error: conflict ? "偏好或影院已有变化，请重新预览。" : "未能完成整理，请刷新查看当前偏好。" },
        { status: conflict ? 409 : 503, headers: NO_STORE });
    }
  }
  const expected = cuePreferenceRevision(await loadCueWorkspaceMemories(repo, accountId));
  let importModel: LanguageModel | null = null;
  try {
    importModel = (await resolveOptionalModel(accountId))?.create() ?? null;
  } catch {
    importModel = null;
  }
  const { entries, usedLlm } = await extractImportedMemories({ rawText: data.rawText, model: importModel });
  const notes = entries.filter(n => !n.key.startsWith("device:"));
  if (!notes.length) return NextResponse.json({ error: "没有可导入的观影偏好" }, { status: 400, headers: NO_STORE });
  const r = await mergeWorkspaceNotes(repo, accountId, notes, undefined, expected);
  if (!r.ok) return NextResponse.json({ error: r.reason }, { status: 400, headers: NO_STORE });
  return NextResponse.json({ ok: true, importedCount: r.insertedCount, usedLlm, summary: r.insertedCount > 0 ? "已整理进记忆总纲" : "所选偏好已在记忆总纲中", memories: legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId) }, { headers: NO_STORE });
}
