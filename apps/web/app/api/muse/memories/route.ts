import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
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
  const record = {
    id: `umem_${accountId}_${parsed.data.key}`,
    accountId,
    key: parsed.data.key,
    content: parsed.data.content,
    updatedAt: new Date().toISOString(),
  };
  if (repo.upsertUserMemory) {
    await repo.upsertUserMemory(record);
  }
  return NextResponse.json({ ok: true, memory: record });
}

export async function DELETE(request: NextRequest) {
  await connection();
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
    if (repo.listUserMemories && repo.deleteUserMemory) {
      const all = await repo.listUserMemories(accountId);
      for (const mem of all) {
        await repo.deleteUserMemory(accountId, mem.key);
      }
    }
    return NextResponse.json({ ok: true, clearedAll: true });
  }

  const key = (request.nextUrl.searchParams.get("key") ?? "").trim();
  if (!key) {
    return NextResponse.json({ error: "缺少要删除的偏好标识" }, { status: 400 });
  }
  if (repo.deleteUserMemory) {
    await repo.deleteUserMemory(accountId, key);
  }
  return NextResponse.json({ ok: true });
}
