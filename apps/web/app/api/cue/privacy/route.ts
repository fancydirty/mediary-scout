import { connection, NextResponse, type NextRequest } from "next/server";
import { planCueMemory } from "@media-track/workflow/sync";
import { z } from "zod";
import { clearWorkspaceMemories, editWorkspaceFromUser, rateCueRecall } from "../../../../lib/cue/cue-workspace";
import { readCuePreferences } from "../../../../lib/cue/preferences";
import { canEditCueMemory, CUE_READ_ONLY } from "../../../../lib/cue/memory-scope";
import { cueSleepUndoId } from "../../../../lib/cue/sleep-synthesis";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { isMediarySyncEnabled } from "../../../../lib/sync";
import { getCurrentAccountId, getWorkflowRepository } from "../../../../lib/workflow-runtime";

const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const revision = z.string().regex(/^[a-f0-9]{16}$/);
const target = { id: z.string().min(1).max(64), revision, version: z.string().uuid().optional() };
const mutation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("save"), kind: z.enum(["avoid", "taste", "profile"]), text: z.string().trim().min(1).max(320) }).strict(),
  z.object({ op: z.literal("correct"), ...target, text: z.string().trim().min(1).max(6000) }).strict(),
  z.object({ op: z.literal("forget"), ...target }).strict(),
  z.object({ op: z.literal("lock"), ...target, locked: z.boolean() }).strict(),
  z.object({ op: z.literal("clear"), revision }).strict(),
  z.object({ op: z.literal("feedback"), target: revision, id: z.string().uuid(), useful: z.boolean() }).strict(),
]);

async function snapshot(accountId: string) {
  const repo = getWorkflowRepository();
  const { preferences, revision } = await readCuePreferences(repo, accountId);
  const readOnly = !await canEditCueMemory(repo, accountId);
  return json({ preferences, revision, readOnly, synced: await isMediarySyncEnabled(accountId, repo),
    ...(!readOnly && { undoId: await cueSleepUndoId(repo, accountId, revision) }) });
}

export async function GET() {
  await connection();
  if (isDemoMode()) return json({ preferences: [], synced: false, readOnly: true, demo: true });
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return json({ error: "请先登录" }, 401);
  return snapshot(accountId);
}

export async function PUT(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request) || isDemoMode()) return json({ error: "无法修改偏好" }, 403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return json({ error: "请求格式错误" }, 415);
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") return json({ error: "请先登录" }, 401);
  const parsed = mutation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "偏好内容无效，请重新检查。" }, 400);
  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) return json({ error: CUE_READ_ONLY }, 403);
  const change = parsed.data;
  if (change.op === "feedback") {
    try {
      return await rateCueRecall(repo, accountId, change)
        ? json({ ok: true })
        : json({ error: "这条偏好已变化。" }, 409);
    } catch {
      return json({ error: "暂时无法保存反馈，请稍后重试。" }, 503);
    }
  }
  if (change.op === "clear") {
    try {
      await clearWorkspaceMemories(repo, accountId, change.revision);
    } catch {
      return json({ error: "偏好可能有新变化，请刷新后重试。" }, 409);
    }
  } else if (change.op === "lock") {
    const result = await editWorkspaceFromUser(repo, accountId, { op: "lock", path: change.id, readToken: change.revision, locked: change.locked },
      undefined, change.version);
    if (!result.ok) return json({ error: "偏好状态已有变化，请刷新后重试。" }, 409);
  } else {
    const { documents } = await readCuePreferences(repo, accountId);
    const plan = await planCueMemory(documents, change);
    if ("error" in plan) return json({ error: plan.error }, 409);
    const { revision: readToken, ...rest } = plan;
    const input = { ...rest, ...(readToken ? { readToken } : {}) };
    const result = await editWorkspaceFromUser(
      repo,
      accountId,
      input,
      undefined,
      "version" in change ? change.version : undefined,
    );
    if (!result.ok) {
      const message = result.reason === "locked" ? "这条偏好已锁定，请先解锁。"
        : result.reason === "stale_token" ? "这条偏好有了变化，请重新查看。" : "未能更改偏好，请到记忆与隐私查看。";
      return json({ error: message }, 409);
    }
  }
  return snapshot(accountId);
}
