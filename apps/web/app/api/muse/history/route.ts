import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  loadMuseHistoryData,
  type MuseAttentionItem,
  type MuseDriveOption,
  type MuseHistoryPayload,
  type MuseRecapItem,
} from "../../../../lib/muse/history-loader";
import {
  getCurrentAccountId,
  getWorkflowRepository,
} from "../../../../lib/workflow-runtime";

export type { MuseAttentionItem, MuseDriveOption, MuseRecapItem };
export type MuseHistoryResponse = MuseHistoryPayload;

export async function GET(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const sp = request.nextUrl.searchParams;
  const storageId = sp.get("w")?.trim() || undefined;
  const beforeCreatedAt = sp.get("beforeCreatedAt")?.trim() || "";
  const beforeId = sp.get("beforeId")?.trim() || "";
  const rawLimit = Number(sp.get("limit"));
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 50;

  const data = await loadMuseHistoryData({
    storageId,
    limit,
    ...(beforeCreatedAt && beforeId
      ? { before: { createdAt: beforeCreatedAt, id: beforeId } }
      : {}),
  });

  return NextResponse.json<MuseHistoryResponse>(data, {
    headers: { "Cache-Control": "no-store" },
  });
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
  const sp = request.nextUrl.searchParams;
  const messageId = sp.get("messageId")?.trim();

  // Surgical single-message delete (Meta Muse style)
  if (messageId) {
    if (!repo.deleteMuseMessage) {
      return NextResponse.json({ error: "当前存储不支持单条删除" }, { status: 501 });
    }
    await repo.deleteMuseMessage(accountId, messageId);
    return NextResponse.json({ ok: true, deletedId: messageId });
  }

  // Full thread clear (defaults to preserving durable taste memories unless keepMemories=false)
  const keepMemories = sp.get("keepMemories") !== "false";
  if (repo.clearMuseMessages) {
    await repo.clearMuseMessages(accountId);
  }
  if (!keepMemories && repo.listUserMemories && repo.deleteUserMemory) {
    const mems = await repo.listUserMemories(accountId);
    for (const mem of mems) {
      await repo.deleteUserMemory(accountId, mem.key);
    }
  }
  return NextResponse.json({ ok: true, keptMemories: keepMemories });
}
