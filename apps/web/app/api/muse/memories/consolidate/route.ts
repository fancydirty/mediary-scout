import { connection, NextResponse, type NextRequest } from "next/server";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  applyConsolidatedMemories,
  consolidateUserMemories,
  extractImportedMemories,
} from "../../../../../lib/muse/brain-files";
import { isSameOriginMutation } from "../../../../../lib/subtitle-api-auth";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getWorkflowRepository,
  isAccountOwner,
  isMultiUserEnabled,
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
    const multiUser =
      typeof isMultiUserEnabled === "function"
        ? isMultiUserEnabled()
        : process.env.MEDIA_TRACK_MULTI_USER === "1";
    const isOwner = !multiUser
      ? true
      : typeof isAccountOwner === "function"
        ? await isAccountOwner(accountId, repo)
        : Boolean((await repo.getAccountById?.(accountId))?.isOwner);
    return createAgentModel({
      ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
      ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
      ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
      providerName: "mediary-muse-memory",
      ssrfPolicy: {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      },
    });
  } catch {
    return null;
  }
}

const NO_STORE = { "Cache-Control": "no-store" } as const;
const MAX_ACCOUNT_MEMORIES = 80;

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
  if (!repo.listUserMemories || !repo.upsertUserMemory || !repo.deleteUserMemory) {
    return NextResponse.json({ error: "当前存储不支持记忆整理" }, { status: 501, headers: NO_STORE });
  }

  const model = await resolveOptionalModel(accountId);
  const nowIso = new Date().toISOString();

  if (parsed.data.mode === "import") {
    const existingMemories = await repo.listUserMemories(accountId);
    const existingKeys = new Set(existingMemories.map((m) => m.key));
    const remainingSlots = Math.max(0, MAX_ACCOUNT_MEMORIES - existingMemories.length);
    const { entries, usedLlm } = await extractImportedMemories({
      rawText: parsed.data.rawText,
      model,
    });
    if (entries.length === 0) {
      return NextResponse.json(
        { error: "未从粘贴文本中识别到有效的观影偏好，请补充几条具体描述。" },
        { status: 400, headers: NO_STORE },
      );
    }
    let addedNew = 0;
    const toWrite: Array<{ key: string; content: string }> = [];
    for (const entry of entries) {
      if (existingKeys.has(entry.key)) {
        toWrite.push(entry);
      } else if (addedNew < remainingSlots) {
        toWrite.push(entry);
        addedNew += 1;
      }
    }
    if (toWrite.length === 0) {
      return NextResponse.json(
        { error: `观影偏好记忆已达上限（${MAX_ACCOUNT_MEMORIES} 条），请先点击「整理去重」释放空间。` },
        { status: 400, headers: NO_STORE },
      );
    }
    for (const entry of toWrite) {
      await repo.upsertUserMemory({
        id: `umem_${accountId}_${entry.key}`,
        accountId,
        key: entry.key,
        content: entry.content,
        updatedAt: nowIso,
      });
    }
    const memories = await repo.listUserMemories(accountId);
    return NextResponse.json(
      {
        ok: true,
        importedCount: toWrite.length,
        usedLlm,
        summary: `已导入 ${toWrite.length} 条观影偏好记忆。`,
        memories,
      },
      { headers: NO_STORE },
    );
  }

  const current = await repo.listUserMemories(accountId);
  const result = await consolidateUserMemories({ memories: current, model });

  const applied = await applyConsolidatedMemories({
    repo,
    accountId,
    snapshotBefore: current,
    result,
    nowIso,
  });

  const memories = await repo.listUserMemories(accountId);
  return NextResponse.json(
    {
      ok: true,
      removedCount: applied.deletedCount,
      usedLlm: result.usedLlm,
      summary: applied.conflictAborted
        ? "整理期间检测到你刚刚手动修改了记忆，已自动跳过冲突合并以防覆盖。"
        : result.summary,
      memories,
    },
    { headers: NO_STORE },
  );
}
