import { connection, NextResponse, type NextRequest } from "next/server";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import { extractCueAttachmentIdsFromPartsJson } from "../../../../lib/cue/attachments-shared";
import {
  deleteAllCueAttachments,
  deleteCueAttachment,
} from "../../../../lib/cue/attachments-store";
import { cancelBackgroundReviewForLiveTurn } from "../../../../lib/cue/background-review";
import { loadCueBrainDocs } from "../../../../lib/cue/brain-files";
import { forceCompactCueThread } from "../../../../lib/cue/compaction";
import { loadCueSkills } from "../../../../lib/cue/cue-skills";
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
  executeCueSlashCommand,
  parseCueSlashCommand,
  type CueSegmentBoundary,
  type CueSegmentMarker,
} from "../../../../lib/cue/slash-commands";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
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
export type CueHistoryResponse = CueHistoryPayload;
export type MuseHistoryResponse = CueHistoryPayload;

const HistoryActionBodySchema = z.object({
  action: z.enum(["new_segment", "compact", "status", "memory", "skills", "help"]),
  arg: z.string().max(400).optional(),
  storageId: z.string().max(120).optional(),
});

export interface CueHistoryActionResponse {
  ok: true;
  action: "new_segment" | "compact" | "status" | "memory" | "skills" | "help";
  text: string;
  segmentBoundary?: CueSegmentBoundary | null | undefined;
  segmentMarkers?: CueSegmentMarker[] | undefined;
  hasArchivedSegments?: boolean | undefined;
  nextBeforeCursor?: { createdAt: string; id: string } | null | undefined;
  compacted?: boolean | undefined;
  foldedCount?: number | undefined;
  compactedCount?: number | undefined;
  rollingSummary?: string | null | undefined;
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
  const { action, arg, storageId } = parsedBody.data;
  const repo = getWorkflowRepository();

  const commandText =
    action === "new_segment"
      ? "/new"
      : `/${action}${arg?.trim() ? ` ${arg.trim()}` : ""}`;
  const parsedSlash = parseCueSlashCommand(commandText);
  if (!parsedSlash) {
    return NextResponse.json({ error: "无效指令" }, { status: 400 });
  }

  const [skills, brainDocs, modelLabel] = await Promise.all([
    action === "skills" ? loadCueSkills(repo, accountId) : Promise.resolve(undefined),
    action === "memory" ? loadCueBrainDocs(repo, accountId) : Promise.resolve(undefined),
    action === "status" ? resolveCueModelLabel(accountId, false) : Promise.resolve(undefined),
  ]);

  const result = await executeCueSlashCommand({
    parsed: parsedSlash,
    accountId,
    repo,
    storageId: storageId?.trim() || null,
    modelLabel,
    skills,
    brainDocs,
    onCancelBackgroundWork: () => cancelBackgroundReviewForLiveTurn(accountId),
    forceCompact:
      action === "compact"
        ? async () => {
            const settings = getAccountScopedSettings(accountId);
            const llmCfg = await resolveAgentModelConfig(settings);
            const cfgErr = llmConfigError(llmCfg);
            const model = cfgErr
              ? null
              : createAgentModel({
                  ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
                  ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
                  ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
                  providerName: "mediary-cue",
                  ssrfPolicy: {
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
  const storageId = sp.get("w")?.trim() || undefined;
  const beforeCreatedAt = sp.get("beforeCreatedAt")?.trim() || "";
  const beforeId = sp.get("beforeId")?.trim() || "";
  const rawLimit = Number(sp.get("limit"));
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 50;

  const data = await loadCueHistoryData({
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
  if (!repo.clearMuseMessages) {
    return NextResponse.json({ error: "当前存储不支持清空对话" }, { status: 501 });
  }
  if (!keepMemories && (!repo.listUserMemories || !repo.deleteUserMemory)) {
    return NextResponse.json({ error: "当前存储不支持清空偏好记忆" }, { status: 501 });
  }
  await repo.clearMuseMessages(accountId);
  await Promise.all([
    repo.setAccountSetting(accountId, CUE_SEGMENT_BOUNDARY_SETTING_KEY, "").catch(() => undefined),
    repo.setAccountSetting(accountId, CUE_SEGMENT_MARKERS_SETTING_KEY, "").catch(() => undefined),
  ]);
  await deleteAllCueAttachments({ accountId }).catch((err) => {
    console.warn(
      `[cue] failed to delete attachments during full history clear for ${accountId}: ${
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
