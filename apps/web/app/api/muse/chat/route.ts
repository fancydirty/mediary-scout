import { connection, NextResponse, type NextRequest } from "next/server";
import {
  consumeStream,
  convertToModelMessages,
  createIdGenerator,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  safeValidateUIMessages,
  smoothStream,
  stepCountIs,
  streamText,
  type UIMessage,
} from "ai";
import { createAgentModel, llmConfigError } from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getCinemaLibraryData } from "../../../../lib/cinema-library";
import {
  MUSE_RECENT_WINDOW_MESSAGES,
  maybeCompactMuseThread,
} from "../../../../lib/muse/compaction";
import { recordToMuseUIMessage } from "../../../../lib/muse/history-loader";
import {
  MUSE_APPROVAL_TOOL_NAMES,
  MuseMessageMetadataSchema,
  buildMuseSystemPrompt,
  createMuseTools,
  sanitizePendingToolsForModel,
  type MuseChoiceCardItem,
  type MuseChoiceCardPayload,
  type MuseConfirmCardInput,
  type MuseUIMessage,
} from "../../../../lib/muse/muse-tools";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

// Re-export shared Muse card types so existing component imports continue compiling cleanly.
export type { MuseChoiceCardItem, MuseChoiceCardPayload, MuseConfirmCardInput };

const generateAssistantMessageId = createIdGenerator({ prefix: "muse_a", separator: "_", size: 16 });
const generateUserMessageId = createIdGenerator({ prefix: "muse_u", separator: "_", size: 16 });

interface ApprovalDecisionPayload {
  id: string;
  approved: boolean;
  reason?: string | undefined;
  overrides?: {
    reason?: string | undefined;
    storageId?: string | undefined;
  } | undefined;
}

interface MuseChatRequestBody {
  mode?: "message" | "approval" | "regenerate" | undefined;
  message?: UIMessage | undefined;
  messageId?: string | undefined;
  approval?: ApprovalDecisionPayload | undefined;
  approvals?: ApprovalDecisionPayload[] | undefined;
  messages?: UIMessage[] | undefined;
  storageId?: string | undefined;
}

function buildDemoReplyStream(
  messages: UIMessage[],
  libEntries: Awaited<ReturnType<typeof getCinemaLibraryData>>["posterEntries"],
  isApprovalContinuation: boolean,
) {
  // Handle Demo approval continuation cleanly so visitors can click Confirm / Reject
  if (isApprovalContinuation) {
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    const respondedParts = (lastAssistant?.parts ?? []).filter((p) => {
      const rec = p as { type?: string; state?: string; approval?: { approved?: boolean; reason?: string }; input?: { title?: string } };
      return rec.type?.startsWith("tool-") && rec.state === "approval-responded";
    });

    const stream = createUIMessageStream({
      originalMessages: messages,
      generateId: generateAssistantMessageId,
      execute: ({ writer }) => {
        for (const raw of respondedParts) {
          const part = raw as {
            toolCallId: string;
            input?: { title?: string };
            approval?: { id?: string; approved?: boolean; reason?: string };
          };
          const title = part.input?.title ?? "该影片";
          if (part.approval?.approved) {
            writer.write({
              type: "tool-output-available",
              toolCallId: part.toolCallId,
              output: {
                ok: true,
                status: "demo_queued",
                title,
                message: `当前是演示模式，已模拟确认《${title}》的执行；自部署后会立即连接你的网盘执行。`,
              },
            });
          } else {
            writer.write({
              type: "tool-output-denied",
              toolCallId: part.toolCallId,
            });
          }
        }
        const textId = `demo_ack_${Date.now()}`;
        const anyApproved = respondedParts.some(
          (p) => (p as { approval?: { approved?: boolean } }).approval?.approved === true,
        );
        writer.write({ type: "text-start", id: textId });
        writer.write({
          type: "text-delta",
          id: textId,
          delta: anyApproved
            ? "收到你的确认！演示站不会改动真实网盘；部署到你自己的 NAS / 桌面端后，确认就会立刻入队执行。"
            : "好的，已按你的选择取消本次操作，没有改动任何内容。",
        });
        writer.write({ type: "text-end", id: textId });
      },
    });
    return createUIMessageStreamResponse({ stream });
  }

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const textPart = lastUser?.parts.find((p) => p.type === "text") as { text?: string } | undefined;
  const prompt = (textPart?.text ?? "").trim();

  const picks = libEntries.slice(0, 3).map((e): MuseChoiceCardItem => ({
    tmdbId: e.tmdbId,
    mediaType: e.type === "movie" ? "movie" : "tv",
    title: e.title,
    year: e.year,
    posterPath: e.posterPath,
    subtitle: e.state === "complete" ? "已在片库 · 点开即可播放" : e.airing ? "自动追更中 · 已跟至最新" : "部分已入库",
    meta: e.type === "movie" ? String(e.year) : `共 ${e.seasonCount} 季`,
    inLibrary: true,
  }));

  const wantsConfirm = /获取|下载|换源|字幕|补/.test(prompt) && libEntries[0];

  const stream = createUIMessageStream({
    originalMessages: messages,
    generateId: generateAssistantMessageId,
    execute: ({ writer }) => {
      const textId = `demo_txt_${Date.now()}`;
      writer.write({ type: "text-start", id: textId });
      writer.write({
        type: "text-delta",
        id: textId,
        delta: wantsConfirm
          ? `收到「${prompt}」。演示模式下我先为你生成一张标准审批卡——在真实自部署实例中，你点「确认执行」后我才会动网盘与获取队列：`
          : `收到「${prompt || "推荐影片"}」。当前是演示模式，我从片库挑了几部最贴合的，你可以直接点选查看详情；自部署配置好模型后，我会实时连片库、全网影视资料、联网搜索与网盘队列帮你执行：`,
      });
      writer.write({ type: "text-end", id: textId });

      if (wantsConfirm && libEntries[0]) {
        const target = libEntries[0];
        const callId = `demo_call_${Date.now()}`;
        const approvalId = `demo_appr_${Date.now()}`;
        const toolName = /字幕/.test(prompt)
          ? "fetchSubtitles"
          : /换源/.test(prompt)
            ? "replaceSource"
            : target.type === "movie"
              ? "acquireMovie"
              : "acquireSeries";
        writer.write({
          type: "tool-input-available",
          toolCallId: callId,
          toolName,
          input: {
            tmdbId: target.tmdbId,
            mediaType: target.type,
            title: target.title,
            year: target.year,
            posterPath: target.posterPath,
            reason: `按你的指令「${prompt.slice(0, 40)}」准备执行`,
          },
        });
        writer.write({
          type: "tool-approval-request",
          approvalId,
          toolCallId: callId,
        });
      } else if (picks.length > 0) {
        const callId = `demo_pick_${Date.now()}`;
        const payload: MuseChoiceCardPayload = {
          question: "先看哪一部？",
          note: "已在你的片库里，确认后直接打开看详情",
          choices: picks,
        };
        writer.write({
          type: "tool-input-available",
          toolCallId: callId,
          toolName: "presentMediaChoices",
          input: payload,
        });
        writer.write({
          type: "tool-output-available",
          toolCallId: callId,
          output: payload,
        });
      }
    },
  });

  return createUIMessageStreamResponse({ stream });
}

/**
 * Safely apply verified client approval decisions ONLY onto genuine `approval-requested`
 * tool parts already persisted in the server's authoritative trailing assistant message.
 * Prevents clients from forging arbitrary tool calls or replaying settled approvals.
 */
function applyVerifiedApprovalDecisions(
  canonicalMessages: MuseUIMessage[],
  decisions: readonly ApprovalDecisionPayload[],
  expectedMessageId?: string | undefined,
): { updated: MuseUIMessage[]; matchedCount: number } {
  if (decisions.length === 0 || canonicalMessages.length === 0) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }
  const decisionById = new Map(decisions.map((d) => [d.id, d]));
  const lastIdx = canonicalMessages.length - 1;
  const trailing = canonicalMessages[lastIdx]!;
  if (trailing.role !== "assistant") {
    return { updated: canonicalMessages, matchedCount: 0 };
  }
  if (expectedMessageId && trailing.id !== expectedMessageId) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }

  let matchedCount = 0;
  const nextParts = trailing.parts.map((part) => {
    const p = part as {
      type?: string;
      toolName?: string;
      state?: string;
      input?: Record<string, unknown>;
      approval?: { id?: string; approved?: boolean; reason?: string };
    };
    const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
    if (!MUSE_APPROVAL_TOOL_NAMES.has(name)) return part;
    // Allow genuine pending `approval-requested` parts, plus idempotent retry of an
    // unfinished `approval-responded` part (if Turn 2 previously failed mid-stream).
    // Never replay already-settled `output-available` / `output-denied` / `output-error` parts.
    if ((p.state !== "approval-requested" && p.state !== "approval-responded") || !p.approval?.id) {
      return part;
    }

    const decision = decisionById.get(p.approval.id);
    if (!decision) return part;
    matchedCount += 1;

    // Allow safe inline overrides ONLY on whitelisted fields (`reason`, `storageId`).
    // Explicit empty string `storageId: ""` clears any model-prefilled drive back to default.
    let nextInput = p.input;
    if (decision.approved && decision.overrides && nextInput && typeof nextInput === "object") {
      const patched = { ...nextInput };
      if (typeof decision.overrides.reason === "string" && decision.overrides.reason.trim()) {
        patched.reason = decision.overrides.reason.trim().slice(0, 240);
      }
      if (typeof decision.overrides.storageId === "string") {
        const trimmedDrive = decision.overrides.storageId.trim().slice(0, 120);
        if (trimmedDrive) {
          patched.storageId = trimmedDrive;
        } else {
          delete patched.storageId;
        }
      }
      nextInput = patched;
    }

    return {
      ...part,
      ...(nextInput ? { input: nextInput } : {}),
      state: "approval-responded",
      approval: {
        id: p.approval.id,
        approved: decision.approved,
        ...(decision.reason?.trim() ? { reason: decision.reason.trim().slice(0, 200) } : {}),
      },
    };
  }) as MuseUIMessage["parts"];

  if (matchedCount === 0) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }

  const updated = [...canonicalMessages];
  updated[lastIdx] = { ...trailing, parts: nextParts };
  return { updated, matchedCount };
}

function extractApprovalDecisionsFromClientMessage(msg: UIMessage | undefined): ApprovalDecisionPayload[] {
  if (!msg || msg.role !== "assistant") return [];
  const out: ApprovalDecisionPayload[] = [];
  for (const part of msg.parts) {
    const p = part as {
      type?: string;
      state?: string;
      approval?: { id?: string; approved?: boolean; reason?: string };
    };
    if (
      typeof p.type === "string" &&
      p.type.startsWith("tool-") &&
      p.state === "approval-responded" &&
      p.approval?.id &&
      typeof p.approval.approved === "boolean"
    ) {
      out.push({
        id: p.approval.id,
        approved: p.approval.approved,
        reason: p.approval.reason,
      });
    }
  }
  return out;
}

function sanitizeIncomingUserParts(rawParts: unknown): MuseUIMessage["parts"] {
  if (!Array.isArray(rawParts)) return [];
  const cleaned: MuseUIMessage["parts"] = [];
  for (const part of rawParts) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0) {
      cleaned.push({ type: "text", text: p.text.slice(0, 16_000) });
      if (cleaned.length >= 8) break;
    }
  }
  return cleaned;
}

function resolveSafeUserMessageId(
  rawId: unknown,
  canonicalMessages: readonly MuseUIMessage[],
): string {
  const cleaned = typeof rawId === "string" ? rawId.trim() : "";
  if (!cleaned || !/^[A-Za-z0-9_-]{1,80}$/.test(cleaned)) {
    return generateUserMessageId();
  }
  const existing = canonicalMessages.find((m) => m.id === cleaned);
  if (existing) {
    return existing.role === "user" ? cleaned : generateUserMessageId();
  }
  // Namespace arbitrary client-supplied IDs under `muse_u_` so they can NEVER collide with
  // an existing `assistant` row (even one older than the currently loaded working window).
  if (cleaned.startsWith("muse_u_") || cleaned.startsWith("muse_u-")) {
    return cleaned;
  }
  return `muse_u_${cleaned.slice(0, 64)}`;
}

function hasMeaningfulAssistantParts(parts: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text") {
      if (typeof p.text === "string" && p.text.trim().length > 0) return true;
      continue;
    }
    if (typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool")) {
      return true;
    }
  }
  return false;
}

export async function POST(request: NextRequest) {
  await connection();
  const demo = isDemoMode();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();

  // Security gate FIRST (before any DB write, history load, or model invocation).
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录后再使用影伴" }, { status: 401 });
  }

  let body: MuseChatRequestBody;
  try {
    body = (await request.json()) as MuseChatRequestBody;
  } catch {
    return NextResponse.json({ error: "请求数据格式无效" }, { status: 400 });
  }

  const storageId =
    typeof body.storageId === "string" && body.storageId.trim() ? body.storageId.trim() : undefined;

  if (demo) {
    const clientMessages = Array.isArray(body.messages)
      ? body.messages
      : body.message
        ? [body.message]
        : [];
    const last = clientMessages[clientMessages.length - 1];
    const isDemoApproval =
      body.mode === "approval" ||
      (last?.role === "assistant" && extractApprovalDecisionsFromClientMessage(last).length > 0);
    const lib = await getCinemaLibraryData(storageId);
    return buildDemoReplyStream(clientMessages, lib.posterEntries, isDemoApproval);
  }

  const settings = getAccountScopedSettings(accountId);
  const llmCfg = await resolveAgentModelConfig(settings);
  const cfgErr = llmConfigError(llmCfg);
  if (cfgErr) {
    return NextResponse.json({ error: cfgErr }, { status: 400 });
  }

  const scope = await getActiveWorkspaceScope(storageId);
  const [memories, existingSpaces, threadState] = await Promise.all([
    repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
    repo.listMuseSpaces ? repo.listMuseSpaces(accountId) : Promise.resolve([]),
    repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
  ]);

  // ---- Server-Owned Single-Thread History ----
  // Load ONLY uncompacted messages strictly after the rolling summary cursor so token-budgeted
  // compaction actually shrinks the Working Context sent to the LLM.
  let dbRecords: Awaited<ReturnType<NonNullable<typeof repo.listMuseMessages>>> = [];
  if (repo.listMuseMessages) {
    if (threadState?.compactedThroughCreatedAt && threadState.compactedThroughId) {
      const afterRows = await repo.listMuseMessages(accountId, {
        after: {
          createdAt: threadState.compactedThroughCreatedAt,
          id: threadState.compactedThroughId,
        },
        limit: 120,
      });
      // Safety fallback: if >120 uncompacted rows accumulated (e.g. compaction disabled/failed),
      // load the latest tail window so the newest user/assistant turns are never truncated off!
      dbRecords =
        afterRows.length >= 120
          ? await repo.listMuseMessages(accountId, { limit: MUSE_RECENT_WINDOW_MESSAGES + 12 })
          : afterRows;
    } else {
      const recent = await repo.listMuseMessages(accountId, {
        limit: MUSE_RECENT_WINDOW_MESSAGES + 12,
      });
      if (threadState?.compactedThroughId) {
        const idx = recent.findIndex((m) => m.id === threadState.compactedThroughId);
        dbRecords = idx >= 0 ? recent.slice(idx + 1) : recent;
      } else {
        dbRecords = recent;
      }
    }
  }
  let canonicalMessages: MuseUIMessage[] = dbRecords.map(recordToMuseUIMessage);

  const clientMessages = Array.isArray(body.messages) ? body.messages : [];
  const clientLast = clientMessages[clientMessages.length - 1];
  const explicitMode = body.mode;

  let isApprovalContinuation = false;

  if (explicitMode === "regenerate") {
    // Drop trailing assistant message (if any) from working view & DB before regenerating
    const last = canonicalMessages[canonicalMessages.length - 1];
    if (last?.role === "assistant") {
      canonicalMessages = canonicalMessages.slice(0, -1);
      if (repo.deleteMuseMessage) {
        await repo.deleteMuseMessage(accountId, last.id);
      }
    }
    if (canonicalMessages.length === 0) {
      return NextResponse.json({ error: "当前没有可重新生成的对话内容" }, { status: 400 });
    }
  } else if (
    explicitMode === "approval" ||
    (body.approvals && body.approvals.length > 0) ||
    body.approval ||
    (clientLast?.role === "assistant" && extractApprovalDecisionsFromClientMessage(clientLast).length > 0)
  ) {
    const incomingDecisions: ApprovalDecisionPayload[] = body.approvals?.length
      ? body.approvals
      : body.approval
        ? [body.approval]
        : extractApprovalDecisionsFromClientMessage(clientLast);

    const { updated, matchedCount } = applyVerifiedApprovalDecisions(
      canonicalMessages,
      incomingDecisions,
      body.messageId ?? (clientLast?.role === "assistant" ? clientLast.id : undefined),
    );
    if (matchedCount === 0) {
      return NextResponse.json(
        { error: "未找到对应的待确认操作，可能已经处理完成，请刷新查看最新状态。" },
        { status: 409 },
      );
    }
    canonicalMessages = updated;
    isApprovalContinuation = true;

    // Immediately persist the user's approval decision so even if the LLM stream fails mid-turn,
    // the card never reverts to a stale clickable pending state.
    const settledAssistant = canonicalMessages[canonicalMessages.length - 1]!;
    if (repo.appendMuseMessage) {
      await repo.appendMuseMessage({
        id: settledAssistant.id,
        accountId,
        role: "assistant",
        partsJson: JSON.stringify(settledAssistant.parts ?? []),
        channel: settledAssistant.metadata?.channel ?? "web",
        createdAt: settledAssistant.metadata?.createdAt ?? new Date().toISOString(),
      });
    }
  } else {
    // New user turn (either incremental `body.message` or trailing `user` message in `body.messages`)
    const incomingUser = body.message?.role === "user" ? body.message : clientLast?.role === "user" ? clientLast : null;
    if (!incomingUser) {
      return NextResponse.json({ error: "请输入要发送的消息内容" }, { status: 400 });
    }
    const cleanParts = sanitizeIncomingUserParts(incomingUser.parts);
    if (cleanParts.length === 0) {
      return NextResponse.json({ error: "消息内容不能为空" }, { status: 400 });
    }
    const nowIso = new Date().toISOString();
    const msgId = resolveSafeUserMessageId(incomingUser.id, canonicalMessages);
    const userUiMsg: MuseUIMessage = {
      id: msgId,
      role: "user",
      parts: cleanParts,
      metadata: { createdAt: nowIso, channel: "web" },
    };
    if (repo.appendMuseMessage) {
      await repo.appendMuseMessage({
        id: msgId,
        accountId,
        role: "user",
        partsJson: JSON.stringify(userUiMsg.parts),
        channel: "web",
        createdAt: nowIso,
      });
    }
    // Merge idempotently into canonicalMessages
    const existingIdx = canonicalMessages.findIndex((m) => m.id === msgId);
    if (existingIdx >= 0) {
      canonicalMessages[existingIdx] = userUiMsg;
    } else {
      canonicalMessages.push(userUiMsg);
    }
  }

  const systemPrompt = buildMuseSystemPrompt({
    memories,
    existingSpaces,
    threadState,
  });

  const tools = createMuseTools({
    repo,
    accountId,
    scope,
    storageId,
    llmCfg,
    requireApproval: true,
  });

  // Working-context slice: strictly post-compaction window capped at MUSE_RECENT_WINDOW_MESSAGES
  // and aligned to a `user` turn boundary so we never start mid-tool-turn.
  let workingSlice =
    canonicalMessages.length > MUSE_RECENT_WINDOW_MESSAGES
      ? canonicalMessages.slice(-MUSE_RECENT_WINDOW_MESSAGES)
      : [...canonicalMessages];
  const firstUserIdx = workingSlice.findIndex((m) => m.role === "user");
  if (firstUserIdx > 0) {
    workingSlice = workingSlice.slice(firstUserIdx);
  }

  // Per-message fault-tolerant validation: one malformed or legacy row never disables
  // validation for the rest of the thread or bricks the conversation.
  const validatedMessages: MuseUIMessage[] = [];
  for (const msg of workingSlice) {
    const strictRes = await safeValidateUIMessages<MuseUIMessage>({
      messages: [msg],
      metadataSchema: MuseMessageMetadataSchema,
      tools: tools as never,
    });
    if (strictRes.success && strictRes.data.length > 0) {
      validatedMessages.push(strictRes.data[0]!);
      continue;
    }
    // Legacy rows (e.g., pre-v6 `requestUserConfirmation`) may not match current tools;
    // keep them only if they still pass base UIMessage + metadata structural validation.
    const structuralRes = await safeValidateUIMessages<MuseUIMessage>({
      messages: [msg],
      metadataSchema: MuseMessageMetadataSchema,
    });
    if (structuralRes.success && structuralRes.data.length > 0) {
      validatedMessages.push(structuralRes.data[0]!);
    }
  }

  if (validatedMessages.length === 0) {
    return NextResponse.json({ error: "当前没有有效的对话上下文" }, { status: 400 });
  }

  // Close `ai@6.0.201` bug where `ignoreIncompleteToolCalls` forgets `approval-requested`
  // and orphaned historical `approval-responded` tool parts.
  const sanitizedForModel = sanitizePendingToolsForModel(validatedMessages, {
    preserveLastAssistant: isApprovalContinuation,
  });

  const rawModelMessages = await convertToModelMessages(sanitizedForModel, {
    tools,
    ignoreIncompleteToolCalls: true,
  });

  // Layer-1 zero-cost context pruning: drop stale bulky read-tool JSON from >4 messages ago
  const prunedModelMessages = pruneMessages({
    messages: rawModelMessages,
    reasoning: "all",
    toolCalls: [
      {
        type: "before-last-4-messages",
        tools: [
          "queryLibrary",
          "searchTmdb",
          "webSearchMedia",
          "inspectDrivesAndQueue",
          "presentMediaChoices",
        ],
      },
    ],
    emptyMessages: "remove",
  });

  const model = createAgentModel({
    ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
    ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
    ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
    providerName: "mediary-muse",
  });

  const startedAtIso = new Date().toISOString();
  let observedInputTokens: number | undefined;

  const result = streamText({
    model,
    system: systemPrompt,
    messages: prunedModelMessages,
    tools,
    stopWhen: stepCountIs(6),
    experimental_transform: smoothStream({
      delayInMs: 12,
      chunking: new Intl.Segmenter("zh", { granularity: "word" }),
    }),
    onStepFinish: ({ usage }) => {
      if (typeof usage?.inputTokens === "number" && usage.inputTokens > 0) {
        observedInputTokens = usage.inputTokens;
      }
    },
  });

  // Use AI SDK v6 native `consumeSseStream: consumeStream` so client refreshes/disconnects
  // finish the stream cleanly and persist the FULL response in `onFinish` (verified in ai@6.0.201).
  return result.toUIMessageStreamResponse({
    originalMessages: workingSlice,
    generateMessageId: generateAssistantMessageId,
    consumeSseStream: consumeStream,
    messageMetadata: ({ part }) => {
      if (part.type === "start") {
        return { createdAt: startedAtIso, channel: "web" as const };
      }
      if (part.type === "finish") {
        const inputTokens =
          typeof part.totalUsage?.inputTokens === "number"
            ? part.totalUsage.inputTokens
            : observedInputTokens;
        return {
          createdAt: startedAtIso,
          channel: "web" as const,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
        };
      }
      return undefined;
    },
    onFinish: async ({ responseMessage }) => {
      if (repo.appendMuseMessage && hasMeaningfulAssistantParts(responseMessage.parts)) {
        const msgId = responseMessage.id || generateAssistantMessageId();
        await repo.appendMuseMessage({
          id: msgId,
          accountId,
          role: "assistant",
          partsJson: JSON.stringify(responseMessage.parts ?? []),
          channel: "web",
          createdAt: startedAtIso,
        });
      }
      void maybeCompactMuseThread({
        repo,
        accountId,
        model,
        latestPromptTokens: observedInputTokens,
      }).catch(() => undefined);
    },
  });
}
