import { loadCueWorkspaceMemories, legacyMemoryRecords, mergeWorkspaceNotes } from "../../../../../lib/cue/cue-workspace";
import { connection, NextResponse, type NextRequest } from "next/server";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  extractImportedMemories,
} from "../../../../../lib/cue/brain-files";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../../../../../lib/workflow-runtime";

const BodySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("consolidate") }),
  z.object({
    mode: z.literal("import"),
    rawText: z.string().trim().min(2).max(6000),
  }),
]);

async function resolveOptionalModel(accountId: string): Promise<LanguageModel | null> {
  try {
    const repo = getWorkflowRepository();
    const settings = getAccountScopedSettings(accountId, repo);
    const llmCfg = await resolveAgentModelConfig(settings);
    if (llmConfigError(llmCfg)) return null;
    const isOwner = true;
    return createAgentModel({
      ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
      ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
      ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
      providerName: "mediary-cue-memory",
      ssrfPolicy: llmCfg.ssrfPolicy ?? {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      },
    });
  } catch {
    return null;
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
  if (parsed.data.mode === "consolidate") return NextResponse.json({ error: "记忆已迁移为 Markdown 文件。请在对话中要求影伴整理记忆总纲。" }, { status: 410, headers: NO_STORE });
  const { entries, usedLlm } = await extractImportedMemories({ rawText: parsed.data.rawText, model: await resolveOptionalModel(accountId) });
  const notes = entries.filter(n => !n.key.startsWith("device:"));
  if (!notes.length) return NextResponse.json({ error: "没有可导入的观影偏好" }, { status: 400, headers: NO_STORE });
  const r = await mergeWorkspaceNotes(repo, accountId, notes);
  if (!r.ok) return NextResponse.json({ error: r.reason }, { status: 400, headers: NO_STORE });
  return NextResponse.json({ ok: true, importedCount: r.insertedCount, usedLlm, summary: r.insertedCount > 0 ? "已整理进记忆总纲" : "所选偏好已在记忆总纲中", memories: legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId) }, { headers: NO_STORE });
}
