import { connection, NextResponse, type NextRequest } from "next/server";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  consolidateUserMemories,
  extractImportedMemories,
} from "../../../../../lib/muse/brain-files";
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
    const settings = getAccountScopedSettings(accountId);
    const llmCfg = await resolveAgentModelConfig(settings);
    if (llmConfigError(llmCfg)) return null;
    return createAgentModel({
      ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
      ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
      ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
      providerName: "mediary-muse-memory",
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
  const snapshotByKey = new Map(current.map((m) => [m.key, m]));
  const result = await consolidateUserMemories({ memories: current, model });

  // Re-read after LLM latency so concurrent user edits are never overwritten or deleted.
  const latestBeforeWrite = await repo.listUserMemories(accountId);
  const latestByKey = new Map(latestBeforeWrite.map((m) => [m.key, m]));

  // Upsert updated existing entries FIRST; skip if concurrently deleted or modified during LLM latency.
  for (const item of result.kept) {
    const orig = snapshotByKey.get(item.key);
    const live = latestByKey.get(item.key);
    if (!orig || !live || live.updatedAt !== orig.updatedAt) {
      continue;
    }
    if (live.content !== item.content) {
      await repo.upsertUserMemory({
        id: `umem_${accountId}_${item.key}`,
        accountId,
        key: item.key,
        content: item.content,
        updatedAt: nowIso,
      });
    }
  }

  let deletedCount = 0;
  for (const key of result.removedKeys) {
    const orig = snapshotByKey.get(key);
    const live = latestByKey.get(key);
    if (!live) continue;
    if (orig && live.updatedAt !== orig.updatedAt) {
      continue;
    }
    await repo.deleteUserMemory(accountId, key);
    deletedCount += 1;
  }

  const memories = await repo.listUserMemories(accountId);
  return NextResponse.json(
    {
      ok: true,
      removedCount: deletedCount,
      usedLlm: result.usedLlm,
      summary: result.summary,
      memories,
    },
    { headers: NO_STORE },
  );
}
