import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  ensureDemoSeeded,
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

export async function GET() {
  await connection();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();
  const memories =
    accountId && accountId !== "acct_unauthenticated" && repo.listUserMemories
      ? await repo.listUserMemories(accountId)
      : [];
  return NextResponse.json({ memories });
}

export async function DELETE(request: NextRequest) {
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  }
  const key = (request.nextUrl.searchParams.get("key") ?? "").trim();
  if (!key) {
    return NextResponse.json({ error: "key required" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  const accountId = await getCurrentAccountId();
  if (accountId && accountId !== "acct_unauthenticated" && repo.deleteUserMemory) {
    await repo.deleteUserMemory(accountId, key);
  }
  return NextResponse.json({ ok: true });
}
