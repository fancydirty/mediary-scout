import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  ensureDemoSeeded,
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
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  if (!isDemoMode() && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }
  const memories =
    accountId && accountId !== "acct_unauthenticated" && repo.listUserMemories
      ? await repo.listUserMemories(accountId)
      : [];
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
  if (!repo.upsertUserMemory) {
    return NextResponse.json({ error: "当前存储不支持保存偏好记忆" }, { status: 501 });
  }
  const record = {
    id: `umem_${accountId}_${parsed.data.key}`,
    accountId,
    key: parsed.data.key,
    content: parsed.data.content,
    updatedAt: new Date().toISOString(),
  };
  await repo.upsertUserMemory(record);
  return NextResponse.json({ ok: true, memory: record });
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
  const resetAll = request.nextUrl.searchParams.get("all") === "true";
  if (resetAll) {
    if (!repo.listUserMemories || !repo.deleteUserMemory) {
      return NextResponse.json({ error: "当前存储不支持重置偏好记忆" }, { status: 501 });
    }
    const all = await repo.listUserMemories(accountId);
    for (const mem of all) {
      await repo.deleteUserMemory(accountId, mem.key);
    }
    return NextResponse.json({ ok: true, clearedAll: true });
  }

  const key = (request.nextUrl.searchParams.get("key") ?? "").trim();
  if (!key) {
    return NextResponse.json({ error: "缺少要删除的偏好标识" }, { status: 400 });
  }
  if (!repo.deleteUserMemory) {
    return NextResponse.json({ error: "当前存储不支持删除偏好记忆" }, { status: 501 });
  }
  await repo.deleteUserMemory(accountId, key);
  return NextResponse.json({ ok: true });
}
