import { canEditCueMemory, CUE_READ_ONLY } from "../../../../lib/cue/memory-scope";
import { loadCueWorkspaceMemories, legacyMemoryRecords, editWorkspaceFromUser, clearWorkspaceMemories, mergeWorkspaceNotes } from "../../../../lib/cue/cue-workspace";
import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

const UpsertMemorySchema = z.object({
  key: z.string().trim().min(1).max(60),
  content: z.string().trim().min(2).max(200),
});

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const memories = legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId);
  return NextResponse.json({ memories }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const raw = await request.json().catch(() => null);
  const parsed = UpsertMemorySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "偏好记忆内容无效（需 2–200 字）" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403 });
  const { key } = parsed.data;
  const content = parsed.data.content.replace(/[\r\n]+/g, " ").trim();
  if (key.startsWith("device:")) return NextResponse.json({ error: "不记录设备档案" }, { status: 400 });
  const current = legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId).find(m => m.key === key);
  const result = current
    ? await editWorkspaceFromUser(repo, accountId, { path: current.path, op: "patch", oldString: current.rawLine, newString: `- ${content}`, readToken: current.readToken })
    : await mergeWorkspaceNotes(repo, accountId, [{ key, content }]);
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 409 });
  const memory = legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId).find(m => m.content === content);
  return NextResponse.json({ ok: true, memory });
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
  const repo = getWorkflowRepository();
  if (!await canEditCueMemory(repo, accountId)) return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403 });
  const resetAll = request.nextUrl.searchParams.get("all") === "true";
  if (resetAll) {
    await clearWorkspaceMemories(repo, accountId);
    return NextResponse.json({ ok: true, clearedAll: true });
  }

  const key = (request.nextUrl.searchParams.get("key") ?? "").trim();
  if (!key) {
    return NextResponse.json({ error: "缺少要删除的偏好标识" }, { status: 400 });
  }
  const current = legacyMemoryRecords(await loadCueWorkspaceMemories(repo, accountId), accountId).find(m => m.key === key);
  if (!current) return NextResponse.json({ error: "记忆已变化" }, { status: 404 });
  const result = await editWorkspaceFromUser(repo, accountId, {
    path: current.path,
    op: "write",
    readToken: current.readToken,
    transform: (md) => {
      const lines = md.split("\n");
      const idx = lines.findIndex((l) => l === current.rawLine);
      if (idx < 0) return md;
      lines.splice(idx, 1);
      return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
    },
  });
  return NextResponse.json(result, { status: result.ok ? 200 : 409 });
}
