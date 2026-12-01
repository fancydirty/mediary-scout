import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { extractMuseAttachmentIdsFromPartsJson } from "../../../../lib/muse/attachments-shared";
import {
  deleteAllMuseAttachments,
  deleteMuseAttachment,
} from "../../../../lib/muse/attachments-store";
import {
  loadMuseHistoryData,
  type MuseAttentionItem,
  type MuseDriveOption,
  type MuseHistoryPayload,
  type MuseRecapItem,
} from "../../../../lib/muse/history-loader";
import { canonicalizeClientMuseUserMessageId } from "../../../../lib/muse/message-id";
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
  const sp = request.nextUrl.searchParams;
  const messageId = sp.get("messageId")?.trim();

  // Surgical single-message delete; also resolve account-scoped client ID alias
  if (messageId) {
    if (!repo.deleteMuseMessage) {
      return NextResponse.json({ error: "当前存储不支持单条删除" }, { status: 501 });
    }
    const scopedAlias = canonicalizeClientMuseUserMessageId(accountId, messageId);
    const attachmentIdsToClean = new Set<string>();
    try {
      const candidateIds = scopedAlias !== messageId ? [messageId, scopedAlias] : [messageId];
      for (const targetId of candidateIds) {
        const rec = repo.getMuseMessageById
          ? await repo.getMuseMessageById(accountId, targetId)
          : (await repo.listMuseMessages?.(accountId, { limit: 400 }))?.find((m) => m.id === targetId) ?? null;
        if (rec?.partsJson) {
          for (const attId of extractMuseAttachmentIdsFromPartsJson(rec.partsJson)) {
            attachmentIdsToClean.add(attId);
          }
        }
      }
    } catch (err) {
      console.warn(
        `[muse] failed to inspect attachments before message delete (${messageId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    await repo.deleteMuseMessage(accountId, messageId);
    if (scopedAlias !== messageId) {
      await repo.deleteMuseMessage(accountId, scopedAlias);
    }

    for (const attId of attachmentIdsToClean) {
      await deleteMuseAttachment({ accountId, id: attId }).catch((err) => {
        console.warn(
          `[muse] failed to delete attachment ${attId} for deleted message ${messageId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    return NextResponse.json({ ok: true, deletedId: messageId });
  }

  // Full thread clear (defaults to preserving durable taste memories unless keepMemories=false)
  const keepMemories = sp.get("keepMemories") !== "false";
  if (!repo.clearMuseMessages) {
    return NextResponse.json({ error: "当前存储不支持清空对话" }, { status: 501 });
  }
  if (!keepMemories && (!repo.listUserMemories || !repo.deleteUserMemory)) {
    return NextResponse.json({ error: "当前存储不支持清空偏好记忆" }, { status: 501 });
  }
  await repo.clearMuseMessages(accountId);
  await deleteAllMuseAttachments({ accountId }).catch((err) => {
    console.warn(
      `[muse] failed to delete attachments during full history clear for ${accountId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
  if (!keepMemories && repo.listUserMemories && repo.deleteUserMemory) {
    const mems = await repo.listUserMemories(accountId);
    for (const mem of mems) {
      await repo.deleteUserMemory(accountId, mem.key);
    }
  }
  return NextResponse.json({ ok: true, keptMemories: keepMemories });
}
