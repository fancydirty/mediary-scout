import { allowsTailnetMedia } from "../../../../lib/tailnet-media";
import { resolveSettingsDriveId } from "../../../../lib/settings-drive";
import { connection, NextResponse, type NextRequest } from "next/server";
import { MUSE_THREAD_EPOCH_SETTING_KEY, createAgentModel, llmConfigError } from "@media-track/workflow";
import { expiredCueApproval } from "../../../../lib/cue/approval-intent";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { extractCueAttachmentIdsFromPartsJson } from "../../../../lib/cue/attachments-shared";
import {
  deleteAllCueAttachments,
  deleteCueAttachment,
} from "../../../../lib/cue/attachments-store";
import { clearWorkspaceMemories, loadCueWorkspace } from "../../../../lib/cue/cue-workspace";
import { CHANNEL_RECENT_CHOICES_KEY, clearWithdrawnChannelState, hasPendingChannelConfirmation } from "../../../../lib/cue/channel-store";
import { forceCompactCueThread } from "../../../../lib/cue/compaction";
import {
  loadCueHistoryData,
  resolveCueModelLabel,
  type CueAttentionItem,
  type CueDriveOption,
  type CueHistoryPayload,
  type CueRecapItem,
  type MuseAttentionItem,
  type MuseDriveOption,
  type MuseRecapItem,
} from "../../../../lib/cue/history-loader";
import { canonicalizeClientCueUserMessageId } from "../../../../lib/cue/message-id";
import {
  CUE_SEGMENT_BOUNDARY_SETTING_KEY,
  CUE_SEGMENT_MARKERS_SETTING_KEY,
  compareCueMessageCursors,
  executeCueSlashCommand,
  listActiveWindowMuseMessages,
  parseCueSlashCommand,
  readCueSegmentBoundaryStrict,
  type CueSegmentBoundary,
  type CueSegmentMarker,
} from "../../../../lib/cue/slash-commands";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  isRemoteRequest,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

export type {
  CueAttentionItem,
  CueDriveOption,
  CueRecapItem,
  MuseAttentionItem,
  MuseDriveOption,
  MuseRecapItem,
};
// v1 browser fixtures may not carry the new field; the server payload always does.
export type CueHistoryResponse = Omit<CueHistoryPayload, "workspaceFiles"> & Partial<Pick<CueHistoryPayload, "workspaceFiles">>;
export type MuseHistoryResponse = CueHistoryPayload;

const HistoryActionBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("withdraw"),
    messageId: z.string().trim().min(1).max(160),
    storageId: z.string().max(120).optional(),
  }),
  z.object({
    action: z.enum(["new_segment", "compact", "status", "memory", "help"]),
    arg: z.string().max(400).optional(),
    storageId: z.string().max(120).optional(),
  }),
]);

export interface CueHistoryActionResponse {
  ok: true;
  action: z.infer<typeof HistoryActionBodySchema>["action"];
  text: string;
  deletedCount?: number;
  segmentBoundary?: CueSegmentBoundary | null | undefined;
  segmentMarkers?: CueSegmentMarker[] | undefined;
  hasArchivedSegments?: boolean | undefined;
  nextBeforeCursor?: { createdAt: string; id: string } | null | undefined;
  compacted?: boolean | undefined;
  foldedCount?: number | undefined;
  compactedCount?: number | undefined;
  rollingSummary?: string | null | undefined;
}

async function advanceThreadEpoch(repo: ReturnType<typeof getWorkflowRepository>, accountId: string) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const epoch = await repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY);
    if (await repo.compareAndSetAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY, epoch, String((Number(epoch) || 0) + 1))) return;
  }
  throw new Error("Could not advance Cue thread epoch");
}

async function withdrawCueMessage(
  repo: ReturnType<typeof getWorkflowRepository>,
  accountId: string,
  messageId: string,
) {
  if (!repo.listMuseMessages || !repo.deleteMuseMessage) {
    return NextResponse.json({ error: "当前存储不支持撤回消息" }, { status: 501 });
  }
  let boundary: CueSegmentBoundary | null;
  try {
    boundary = await readCueSegmentBoundaryStrict(repo, accountId);
  } catch {
    return NextResponse.json({ error: "暂时无法确认当前对话分段，未撤回任何消息。请稍后重试。" }, { status: 503 });
  }
  const after = boundary ? { createdAt: boundary.createdAt, id: boundary.id } : null;
  const scopedAlias = canonicalizeClientCueUserMessageId(accountId, messageId);
  const findTarget = (page: Awaited<ReturnType<NonNullable<typeof repo.listMuseMessages>>>) =>
    page.findIndex((row) => row.role === "user" && (row.id === messageId || row.id === scopedAlias));
  let active = await listActiveWindowMuseMessages(repo, accountId, { after, maxMessages: 500 });
  let idx = findTarget(active);

  // A user can scroll past the most recent 500 messages. Page back until the
  // target or the archive boundary, keeping only the active segment.
  let page = active;
  while (idx < 0 && page.length === 500) {
    const { createdAt, id } = page[0]!;
    page = (await repo.listMuseMessages(accountId, { before: { createdAt, id }, limit: 500 }))
      .filter((row) => !after || compareCueMessageCursors(row, after) > 0);
    active = [...page, ...active];
    idx = findTarget(page);
  }

  const toDelete = idx < 0 ? [] : active.slice(idx);
  const first = toDelete[0];
  let resetCompaction = false;
  if (first) {
    // Legacy replies stamped in the user's millisecond could sort before them.
    // Recover the tied replies only when we aren't keeping another user turn
    // from that millisecond on the same channel. Never cross the archive fence.
    const preceding = active[0]?.createdAt === first.createdAt
      ? await repo.listMuseMessages(accountId, { before: { createdAt: first.createdAt, id: first.id }, limit: 500 })
      : active.slice(0, idx);
    const tied = preceding.filter((row) => row.createdAt === first.createdAt && row.channel === first.channel &&
      (!after || compareCueMessageCursors(row, after) > 0));
    if (!tied.some((row) => row.role === "user")) {
      toDelete.unshift(...tied.filter((row) => row.role === "assistant"));
    }

    // Fence off late stream/compaction writebacks before removing their turn.
    await advanceThreadEpoch(repo, accountId);
    try {
      // Include a reply that landed between the window read and the epoch bump.
      const newest = toDelete[toDelete.length - 1]!;
      toDelete.push(...(await repo.listMuseMessages(accountId, {
        after: { createdAt: newest.createdAt, id: newest.id },
        limit: 500,
      })));

      const ids = new Set(toDelete.map((row) => row.id));
      const thread = await repo.getMuseThread?.(accountId);
      if (thread && repo.upsertMuseThread && (
        ids.has(thread.compactedThroughId) ||
        (thread.compactedThroughCreatedAt && thread.compactedThroughCreatedAt >= first.createdAt)
      )) {
        // Discard any summary derived from withdrawn turns as well as the cursor itself.
        await repo.upsertMuseThread({
          accountId,
          summary: "",
          compactedThroughId: "",
          compactedCount: 0,
          updatedAt: new Date().toISOString(),
        });
        resetCompaction = true;
      }

      const attachmentIds = new Set(toDelete.flatMap((row) => extractCueAttachmentIdsFromPartsJson(row.partsJson)));
      // Leave the target retryable if a delete fails, including any tied legacy replies.
      for (const row of [...toDelete].reverse()) {
        if (row.id !== first.id) await repo.deleteMuseMessage(accountId, row.id);
      }
      await repo.deleteMuseMessage(accountId, first.id);
      await Promise.all([
        clearWithdrawnChannelState(repo, accountId, toDelete),
        ...[...attachmentIds].map((id) => deleteCueAttachment({ accountId, id }).catch((err) => {
          console.warn(`[cue] failed to delete attachment ${id} during withdraw`, err);
        })),
      ]);
    } finally {
      // A poll may observe the fencing epoch before the deletes are visible.
      // Publish another revision after the attempt (including partial deletes).
      await advanceThreadEpoch(repo, accountId);
    }
  }

  return NextResponse.json<CueHistoryActionResponse>({
    ok: true,
    action: "withdraw",
    text: toDelete.length > 0 ? "已撤回消息" : "未找到可撤回的消息",
    deletedCount: toDelete.length,
    ...(resetCompaction ? { compactedCount: 0, rollingSummary: null } : {}),
  }, { headers: { "Cache-Control": "no-store" } });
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

  let rawJson: unknown;
  try {
    rawJson = await request.json();
  } catch {
    return NextResponse.json({ error: "请求数据格式无效" }, { status: 400 });
  }
  const parsedBody = HistoryActionBodySchema.safeParse(rawJson);
  if (!parsedBody.success) {
    return NextResponse.json({ error: "请求参数校验失败" }, { status: 400 });
  }
  const repo = getWorkflowRepository();
  if (parsedBody.data.action === "withdraw") {
    return withdrawCueMessage(repo, accountId, parsedBody.data.messageId);
  }
  const { action, arg, storageId: rawStorageId } = parsedBody.data;
  const trimmedStorageId = rawStorageId?.trim() || undefined;
  const resolvedStorageId = trimmedStorageId
    ? await resolveSettingsDriveId(repo, accountId, trimmedStorageId)
    : undefined;

  const commandText =
    action === "new_segment"
      ? "/new"
      : `/${action}${arg?.trim() ? ` ${arg.trim()}` : ""}`;
  const parsedSlash = parseCueSlashCommand(commandText);
  if (!parsedSlash) {
    return NextResponse.json({ error: "无效指令" }, { status: 400 });
  }

  const [workspaceFiles, modelLabel] = await Promise.all([
    ["memory", "status"].includes(action) ? loadCueWorkspace(repo, accountId) : Promise.resolve(undefined),
    action === "status" ? resolveCueModelLabel(accountId, false) : Promise.resolve(undefined),
  ]);

  const result = await executeCueSlashCommand({
    parsed: parsedSlash,
    accountId,
    repo,
    storageId: resolvedStorageId ?? null,
    modelLabel,
    workspaceFiles,
    forceCompact:
      action === "compact"
        ? async () => {
            const settings = getAccountScopedSettings(accountId);
            const llmCfg = await resolveAgentModelConfig(settings, "fast");
            const cfgErr = llmConfigError(llmCfg);
            const model = cfgErr
              ? null
              : createAgentModel({
                  ...llmCfg,
                  providerName: "mediary-cue",
                  ssrfPolicy: llmCfg.ssrfPolicy ?? {
                    blockPrivateAndLoopback: false,
                    requireHttps: false,
                  },
                });
            return forceCompactCueThread({ repo, accountId, model });
          }
        : undefined,
  });

  if (result.kind !== "reply") {
    return NextResponse.json({ error: "不支持的操作结果" }, { status: 400 });
  }

  const payload: CueHistoryActionResponse = {
    ok: true,
    action,
    text: result.text,
    ...(result.rollover
      ? {
          segmentBoundary: result.rollover.boundary,
          segmentMarkers: result.rollover.segmentMarkers,
          hasArchivedSegments: result.rollover.hasArchivedSegments,
          nextBeforeCursor: result.rollover.archivedBeforeCursor,
          compactedCount: 0,
          rollingSummary: null,
        }
      : {}),
    ...(result.compaction
      ? {
          compacted: result.compaction.compacted,
          foldedCount: result.compaction.foldedCount,
          compactedCount: result.compaction.thread?.compactedCount ?? 0,
          rollingSummary: result.compaction.thread?.summary?.trim() || null,
        }
      : {}),
  };

  return NextResponse.json<CueHistoryActionResponse>(payload, {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function GET(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const accountId = await getCurrentAccountId();
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const sp = request.nextUrl.searchParams;
  const rawW = sp.get("w")?.trim() || undefined;
  const storageId = rawW && accountId && accountId !== "acct_unauthenticated"
    ? await resolveSettingsDriveId(getWorkflowRepository(), accountId, rawW)
    : rawW;
  const beforeCreatedAt = sp.get("beforeCreatedAt")?.trim() || "";
  const beforeId = sp.get("beforeId")?.trim() || "";
  const rawLimit = Number(sp.get("limit"));
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 50;

  const data = await loadCueHistoryData({
    daily: sp.get("daily") === "1",
    allowProxyStreams: !isRemoteRequest(request.headers) || allowsTailnetMedia(request.headers),
    storageId,
    limit,
    ...(beforeCreatedAt && beforeId
      ? { before: { createdAt: beforeCreatedAt, id: beforeId } }
      : {}),
  });

  return NextResponse.json<CueHistoryResponse>(data, {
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
    const scopedAlias = canonicalizeClientCueUserMessageId(accountId, messageId);
    const attachmentIdsToClean = new Set<string>();
    try {
      const candidateIds = scopedAlias !== messageId ? [messageId, scopedAlias] : [messageId];
      for (const targetId of candidateIds) {
        const rec = repo.getMuseMessageById
          ? await repo.getMuseMessageById(accountId, targetId)
          : (await repo.listMuseMessages?.(accountId, { limit: 400 }))?.find((m) => m.id === targetId) ?? null;
        if (rec?.partsJson) {
          for (const attId of extractCueAttachmentIdsFromPartsJson(rec.partsJson)) {
            attachmentIdsToClean.add(attId);
          }
        }
      }
    } catch (err) {
      console.warn(
        `[cue] failed to inspect attachments before message delete (${messageId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    await repo.deleteMuseMessage(accountId, messageId);
    if (scopedAlias !== messageId) {
      await repo.deleteMuseMessage(accountId, scopedAlias);
    }

    for (const attId of attachmentIdsToClean) {
      await deleteCueAttachment({ accountId, id: attId }).catch((err) => {
        console.warn(
          `[cue] failed to delete attachment ${attId} for deleted message ${messageId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    return NextResponse.json({ ok: true, deletedId: messageId });
  }

  // Full thread clear (defaults to preserving durable taste memories unless keepMemories=false)
  const keepMemories = sp.get("keepMemories") !== "false";
  if (!keepMemories) {
    const { canEditCueMemory, CUE_READ_ONLY } = await import("../../../../lib/cue/memory-scope");
    if (!await canEditCueMemory(repo, accountId)) return NextResponse.json({ error: CUE_READ_ONLY }, { status: 403 });
  }
  if (!repo.clearMuseMessages) {
    return NextResponse.json({ error: "当前存储不支持清空对话" }, { status: 501 });
  }
  if (!keepMemories && !repo.compareAndSetAccountSettingsBatch && (!repo.listUserMemories || !repo.deleteUserMemory)) {
    return NextResponse.json({ error: "当前存储不支持清空偏好记忆" }, { status: 501 });
  }
  // An old approval is inert once the user has moved on. Protect the current
  // card and active channel confirmations without stranding an archived thread.
  const [latest, boundary, channelPending] = await Promise.all([
    repo.listMuseMessages?.(accountId, { limit: 1 }),
    readCueSegmentBoundaryStrict(repo, accountId),
    hasPendingChannelConfirmation(repo, accountId),
  ]);
  if (channelPending) {
    return NextResponse.json({ error: "还有消息渠道发来的待确认请求。请先在原渠道处理，或等它过期。" }, { status: 409 });
  }
  const last = latest?.at(-1);
  if (last?.role === "assistant" && (!boundary || compareCueMessageCursors(last, boundary) > 0)) {
    let parts: unknown;
    try { parts = JSON.parse(last.partsJson); } catch { /* unreadable legacy replies have no interactive card */ }
    if (Array.isArray(parts) && parts.some(part => part?.state === "approval-requested" && typeof part.approval?.id === "string" &&
        !expiredCueApproval(part.approval.id))) {
      return NextResponse.json({ error: "影伴里还有待确认的请求。请先确认或取消，再清空聊天。" }, { status: 409 });
    }
  }
  await repo.clearMuseMessages(accountId);
  try {
    await Promise.all([
      repo.setAccountSetting(accountId, CHANNEL_RECENT_CHOICES_KEY, "{}"),
      repo.setAccountSetting(accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY, ""),
      repo.setAccountSetting(accountId, CUE_SEGMENT_MARKERS_SETTING_KEY, ""),
      deleteAllCueAttachments({ accountId }),
    ]);
  } catch {
    return NextResponse.json({ error: "聊天正文已清空，但附件或相关记录未能全部清除，请重试。" }, { status: 503 });
  }
  if (!keepMemories) {
    if (repo.compareAndSetAccountSettingsBatch) {
      await clearWorkspaceMemories(repo, accountId);
    }
    if (repo.listUserMemories && repo.deleteUserMemory) {
      const mems = await repo.listUserMemories(accountId);
      for (const mem of mems) {
        await repo.deleteUserMemory(accountId, mem.key);
      }
    }
  }
  return NextResponse.json({ ok: true, keptMemories: keepMemories });
}
