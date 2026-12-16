import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { clearWorkspaceMemories, editWorkspaceFromUser } from "../../../../lib/cue/cue-workspace";
import { changeCuePreference, readCuePreferences } from "../../../../lib/cue/preferences";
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
]);

async function snapshot(accountId: string) {
  const repo = getWorkflowRepository();
  const { preferences, revision } = await readCuePreferences(repo, accountId);
  return json({ preferences, revision, synced: await isMediarySyncEnabled(accountId, repo) });
}

export async function GET() {
  await connection();
  if (isDemoMode()) return json({ preferences: [], synced: false, readOnly: true });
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
  const change = parsed.data;
  if (change.op === "clear") {
    try {
      await clearWorkspaceMemories(repo, accountId, change.revision);
    } catch {
      return json({ error: "偏好可能有新变化，请刷新后重试。" }, 409);
    }
  } else if (change.op === "lock") {
    const result = await editWorkspaceFromUser(repo, accountId, { op: "lock", path: change.id, readToken: change.revision, locked: change.locked });
    if (!result.ok) return json({ error: "偏好状态已有变化，请刷新后重试。" }, 409);
  } else {
    const result = await changeCuePreference(repo, accountId, change,
      "version" in change && change.version ? { expectedVersion: change.version } : undefined);
    if (!result.ok) return json({ error: result.message }, 409);
  }
  return snapshot(accountId);
}
