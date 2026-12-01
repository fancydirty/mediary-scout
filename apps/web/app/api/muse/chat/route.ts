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
import {
  MUSE_THREAD_EPOCH_SETTING_KEY,
  buildReasoningProviderOptions,
  createAgentModel,
  llmConfigError,
} from "@media-track/workflow";
import { z } from "zod";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getCinemaLibraryData } from "../../../../lib/cinema-library";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  collectRecentSubtitleAttachmentIds,
  hasUntrustedMediaInActiveTurn,
  prepareMuseAttachmentContext,
  resolveIncomingAttachmentParts,
} from "../../../../lib/muse/attachments-context";
import {
  MUSE_COMPACT_TRIGGER_MESSAGES,
  MUSE_RECENT_WINDOW_MESSAGES,
  maybeCompactMuseThread,
} from "../../../../lib/muse/compaction";
import { loadMuseBrainDocs } from "../../../../lib/muse/brain-files";
import { recordToMuseUIMessage } from "../../../../lib/muse/history-loader";
import {
  VALID_CLIENT_MUSE_MESSAGE_ID_RE,
  canonicalizeClientMuseUserMessageId,
  museUserMessagePrefix,
} from "../../../../lib/muse/message-id";
import {
  computeMuseVisionModelKey,
  isMuseVisionMarkedUnsupported,
  markMuseVisionUnsupported,
  observeMuseImages,
} from "../../../../lib/muse/vision-observe";
import { VALID_SPACE_SLUG_RE } from "../../../../lib/spaces/recipe";
import {
  AskUserChoiceOutputSchema,
  MUSE_APPROVAL_TOOL_NAMES,
  MuseMessageMetadataSchema,
  buildMuseSystemPrompt,
  createMuseTools,
  loadMuseAcquisitionPrefs,
  sanitizePendingToolsForModel,
  type AskUserChoiceOutput,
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

const ApprovalDecisionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  approved: z.boolean(),
  reason: z.string().max(240).optional(),
  overrides: z
    .object({
      reason: z.string().max(240).optional(),
      storageId: z.string().max(120).optional(),
    })
    .optional(),
});

const IncomingMessageSchema = z
  .object({
    id: z.string().max(120).optional(),
    role: z.enum(["user", "assistant", "system"]),
    parts: z.array(z.unknown()).max(32),
  })
  .passthrough();

function stripControlChars(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SpaceContextSchema = z.object({
  slug: z.string().trim().regex(VALID_SPACE_SLUG_RE, "invalid space slug"),
  title: z.string().max(200).transform(stripControlChars).pipe(z.string().min(1).max(120)).optional(),
  headline: z.string().max(200).transform(stripControlChars).pipe(z.string().max(120)).optional(),
});

const BUILTIN_SPACE_CONTEXT_LABELS: Record<string, { title: string; headline: string }> = {
  tonight: { title: "今晚片单", headline: "今晚片单" },
  schedule: { title: "追更日历", headline: "追更日历" },
  health: { title: "片源巡检", headline: "片源巡检" },
};

const ClientToolOutputSchema = z.object({
  toolCallId: z.string().trim().min(1).max(160),
  toolName: z.literal("askUserChoice"),
  output: AskUserChoiceOutputSchema,
});

const MuseChatRequestBodySchema = z.object({
  mode: z.enum(["message", "approval", "tool_output", "regenerate"]).optional(),
  message: IncomingMessageSchema.optional(),
  messageId: z.string().max(120).optional(),
  approval: ApprovalDecisionSchema.optional(),
  approvals: z.array(ApprovalDecisionSchema).max(12).optional(),
  toolOutputs: z.array(ClientToolOutputSchema).max(6).optional(),
  messages: z.array(IncomingMessageSchema).max(120).optional(),
  storageId: z.string().max(120).optional(),
  spaceContext: SpaceContextSchema.optional(),
});

const inFlightApprovalClaims = new Set<string>();
const MAX_USER_TURN_TOTAL_CHARS = 24_000;

interface ApprovalDecisionPayload {
  id: string;
  approved: boolean;
  reason?: string | undefined;
  overrides?: {
    reason?: string | undefined;
    storageId?: string | undefined;
  } | undefined;
}

interface ClientToolOutputPayload {
  toolCallId: string;
  toolName: "askUserChoice";
  output: AskUserChoiceOutput;
}

interface MuseChatRequestBody {
  mode?: "message" | "approval" | "tool_output" | "regenerate" | undefined;
  message?: UIMessage | undefined;
  messageId?: string | undefined;
  approval?: ApprovalDecisionPayload | undefined;
  approvals?: ApprovalDecisionPayload[] | undefined;
  toolOutputs?: ClientToolOutputPayload[] | undefined;
  messages?: UIMessage[] | undefined;
  storageId?: string | undefined;
  spaceContext?: { slug: string; title: string; headline?: string | undefined } | undefined;
}

function buildDemoReplyStream(
  messages: UIMessage[],
  libEntries: Awaited<ReturnType<typeof getCinemaLibraryData>>["posterEntries"],
  isApprovalContinuation: boolean,
  isToolOutputContinuation = false,
) {
  if (isToolOutputContinuation) {
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    const answeredChoice = (lastAssistant?.parts ?? []).find((p) => {
      const rec = p as { type?: string; toolName?: string; state?: string; output?: { selectedLabel?: string } };
      return (
        (rec.type === "tool-askUserChoice" || (rec.type === "dynamic-tool" && rec.toolName === "askUserChoice")) &&
        rec.state === "output-available"
      );
    }) as { output?: { selectedLabel?: string } } | undefined;
    const chosen = answeredChoice?.output?.selectedLabel ?? "你的选项";
    const stream = createUIMessageStream({
      originalMessages: messages,
      generateId: generateAssistantMessageId,
      execute: ({ writer }) => {
        const textId = `demo_choice_${Date.now()}`;
        writer.write({ type: "start-step" });
        writer.write({ type: "text-start", id: textId });
        writer.write({
          type: "text-delta",
          id: textId,
          delta: `收到你选的「${chosen}」！演示模式下我先确认你的偏好；自部署配置好模型后会立刻结合你的片库和网盘为你精准推进下一步。`,
        });
        writer.write({ type: "text-end", id: textId });
        writer.write({ type: "finish-step" });
      },
    });
    return createUIMessageStreamResponse({ stream });
  }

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
  const wantsSpace = !wantsConfirm && /新建.*空间|建一个.*空间|专属空间|片单空间/.test(prompt);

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
          : wantsSpace
            ? `好的，我按你的想法起草了这个专属空间的编排方案，确认后点下方按钮就能立刻生成并打开：`
            : `收到「${prompt || "推荐影片"}」。当前是演示模式，我从片库挑了几部最贴合的，你可以直接点选查看详情；自部署配置好模型后，我会实时连片库、全网影视资料、联网搜索与网盘队列帮你执行：`,
      });
      writer.write({ type: "text-end", id: textId });

      if (wantsSpace) {
        const callId = `demo_space_${Date.now()}`;
        const proposal = {
          title: "周末陪家人看",
          slug: "family-weekend",
          layout: "screening" as const,
          note: "高分轻松片单 · 优先未看现片，随时可开播",
          ruleSummary: ["仅电影", "仅未看", "轻松口碑优先"],
          instruction: prompt || "只看轻松高分电影，优先未看现片",
        };
        writer.write({
          type: "tool-input-available",
          toolCallId: callId,
          toolName: "proposeSpace",
          input: proposal,
        });
        writer.write({
          type: "tool-output-available",
          toolCallId: callId,
          output: proposal,
        });
      } else if (wantsConfirm && libEntries[0]) {
        const target = libEntries[0];
        const callId = `demo_call_${Date.now()}`;
        const approvalId = `demo_appr_${Date.now()}`;
        let toolName: string;
        if (/字幕/.test(prompt)) {
          toolName = "fetchSubtitles";
        } else if (/换源/.test(prompt)) {
          toolName = "replaceSource";
        } else {
          toolName = target.type === "movie" ? "acquireMovie" : "acquireSeries";
        }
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
    if (!p.approval?.id) return part;

    const decision = decisionById.get(p.approval.id);
    if (!decision) return part;

    // Strictly immutable once responded:
    // - `approval-requested`: transition to `approval-responded` and apply whitelisted overrides.
    // - `approval-responded` (unfinished mid-stream retry): replay ONLY if `approved` matches
    //   verbatim, NEVER allowing a retry/concurrent caller to flip the decision or mutate overrides!
    // - `output-available` / `output-denied` / `output-error`: settled forever, ignore.
    if (p.state === "approval-responded") {
      if (p.approval.approved === decision.approved) {
        matchedCount += 1;
      }
      return part;
    }
    if (p.state !== "approval-requested") {
      return part;
    }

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

/**
 * Safely apply verified client-side interactive tool outputs (`askUserChoice`) ONLY onto
 * genuine `input-available` tool parts already persisted on the trailing assistant message.
 * Authoritatively resolves `selectedLabel`/`tmdbId`/`mediaType` from the server-persisted
 * `input.options` so untrusted clients can NEVER spoof arbitrary labels or inject prompt text.
 */
const WEB_TAINT_TOOL_NAMES = new Set(["webSearchMedia", "readWebPage"]);

/**
 * Returns true if the active user turn (from the last `user` message through the trailing
 * assistant steps) has already invoked `webSearchMedia` or `readWebPage`.
 * Used to preserve the prompt-injection taint gate across `askUserChoice` / approval continuations.
 */
function hasExternalWebContentInActiveTurn(messages: readonly MuseUIMessage[]): boolean {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const start = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
  for (let i = start; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      const p = part as { type?: string; toolName?: string };
      const name =
        p.type === "dynamic-tool"
          ? (p.toolName ?? "")
          : typeof p.type === "string" && p.type.startsWith("tool-")
            ? p.type.slice("tool-".length)
            : "";
      if (WEB_TAINT_TOOL_NAMES.has(name)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when an `askUserChoice` tool part at `idx` already has a subsequent
 * continuation step/text/tool call in the same assistant message, meaning that choice
 * has been settled forever and MUST NOT be replayed to trigger duplicate LLM generations.
 */
function hasAskUserChoiceContinuation(parts: readonly unknown[], idx: number): boolean {
  for (let j = idx + 1; j < parts.length; j += 1) {
    const later = parts[j] as { type?: string; toolName?: string; text?: string } | undefined;
    if (!later) continue;
    if (later.type === "step-start") return true;
    if (later.type === "text" && typeof later.text === "string" && later.text.trim().length > 0) {
      return true;
    }
    if (typeof later.type === "string" && later.type.startsWith("tool-") && later.type !== "tool-askUserChoice") {
      return true;
    }
    if (later.type === "dynamic-tool" && later.toolName !== "askUserChoice") {
      return true;
    }
  }
  return false;
}

function applyVerifiedClientToolOutputs(
  canonicalMessages: MuseUIMessage[],
  outputs: readonly ClientToolOutputPayload[],
  expectedMessageId?: string | undefined,
): { updated: MuseUIMessage[]; matchedCount: number } {
  if (outputs.length === 0 || canonicalMessages.length === 0) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }
  const outputByCallId = new Map(outputs.map((o) => [o.toolCallId, o]));
  const lastIdx = canonicalMessages.length - 1;
  const trailing = canonicalMessages[lastIdx]!;
  if (trailing.role !== "assistant") {
    return { updated: canonicalMessages, matchedCount: 0 };
  }
  if (expectedMessageId && trailing.id !== expectedMessageId) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }

  let matchedCount = 0;
  const nextParts = trailing.parts.map((part, idx) => {
    const p = part as {
      type?: string;
      toolName?: string;
      toolCallId?: string;
      state?: string;
      input?: {
        options?: Array<{
          id?: string;
          label?: string;
          tmdbId?: number;
          mediaType?: "movie" | "tv" | "anime";
        }>;
      };
      output?: { selectedId?: string };
    };
    const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
    if (name !== "askUserChoice" || !p.toolCallId) return part;

    const incoming = outputByCallId.get(p.toolCallId);
    if (!incoming) return part;

    // Idempotent retry of an interrupted continuation stream ONLY if:
    //  1. `selectedId` matches verbatim, AND
    //  2. NO subsequent continuation step/text/tool call has landed yet!
    // Once a continuation has already completed, replay is strictly rejected (409).
    if (p.state === "output-available") {
      if (
        p.output?.selectedId === incoming.output.selectedId &&
        !hasAskUserChoiceContinuation(trailing.parts, idx)
      ) {
        matchedCount += 1;
      }
      return part;
    }
    if (p.state !== "input-available") {
      return part;
    }

    const persistedOptions = Array.isArray(p.input?.options) ? p.input.options : [];
    const matchedOpt = persistedOptions.find((opt) => opt?.id === incoming.output.selectedId);
    if (!matchedOpt || !matchedOpt.id || !matchedOpt.label) {
      return part;
    }

    matchedCount += 1;
    const verifiedOutput: AskUserChoiceOutput = {
      selectedId: matchedOpt.id,
      selectedLabel: matchedOpt.label,
      ...(typeof matchedOpt.tmdbId === "number" ? { tmdbId: matchedOpt.tmdbId } : {}),
      ...(matchedOpt.mediaType ? { mediaType: matchedOpt.mediaType } : {}),
    };

    return {
      ...part,
      state: "output-available",
      output: verifiedOutput,
    };
  }) as MuseUIMessage["parts"];

  if (matchedCount === 0) {
    return { updated: canonicalMessages, matchedCount: 0 };
  }

  const updated = [...canonicalMessages];
  updated[lastIdx] = { ...trailing, parts: nextParts };
  return { updated, matchedCount };
}

function extractClientToolOutputsFromClientMessage(msg: UIMessage | undefined): ClientToolOutputPayload[] {
  if (!msg || msg.role !== "assistant") return [];
  const out: ClientToolOutputPayload[] = [];
  for (const part of msg.parts) {
    const p = part as {
      type?: string;
      toolName?: string;
      toolCallId?: string;
      state?: string;
      output?: unknown;
    };
    const name = p.toolName ?? (typeof p.type === "string" ? p.type.replace(/^tool-/, "") : "");
    if (name !== "askUserChoice" || p.state !== "output-available" || !p.toolCallId) continue;
    const parsed = AskUserChoiceOutputSchema.safeParse(p.output);
    if (parsed.success) {
      out.push({
        toolCallId: p.toolCallId,
        toolName: "askUserChoice",
        output: parsed.data,
      });
    }
  }
  return out;
}

function sanitizeIncomingUserParts(rawParts: unknown): MuseUIMessage["parts"] {
  if (!Array.isArray(rawParts)) return [];
  const cleaned: MuseUIMessage["parts"] = [];
  let totalChars = 0;
  for (const part of rawParts) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0) {
      const remaining = MAX_USER_TURN_TOTAL_CHARS - totalChars;
      if (remaining <= 0) break;
      const chunk = p.text.slice(0, Math.min(16_000, remaining));
      cleaned.push({ type: "text", text: chunk });
      totalChars += chunk.length;
      if (cleaned.length >= 8) break;
    }
  }
  return cleaned;
}

function resolveSafeUserMessageId(
  rawId: unknown,
  accountId: string,
  canonicalMessages: readonly MuseUIMessage[],
): string {
  const prefix = museUserMessagePrefix(accountId);
  const cleaned = typeof rawId === "string" ? rawId.trim() : "";
  if (!cleaned || !VALID_CLIENT_MUSE_MESSAGE_ID_RE.test(cleaned)) {
    return `${prefix}${generateUserMessageId().replace(/^muse_u_/, "")}`;
  }
  const existing = canonicalMessages.find((m) => m.id === cleaned);
  if (existing) {
    return existing.role === "user" ? cleaned : `${prefix}${generateUserMessageId().replace(/^muse_u_/, "")}`;
  }
  // Always scope client-supplied IDs by account hash so two accounts can NEVER collide
  // on the global `muse_messages.id` primary key; append a deterministic hash suffix when
  // shortening long unprefixed IDs so distinct client IDs sharing a 64-char prefix never collide.
  return canonicalizeClientMuseUserMessageId(accountId, cleaned);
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
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403 });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415 });
  }

  const demo = isDemoMode();
  const repo = getWorkflowRepository();
  await ensureDemoSeeded(repo);
  const accountId = await getCurrentAccountId();

  // Security gate FIRST (before any DB write, history load, or model invocation).
  if (!demo && (!accountId || accountId === "acct_unauthenticated")) {
    return NextResponse.json({ error: "请先登录后再使用影伴" }, { status: 401 });
  }

  let rawJson: unknown;
  try {
    rawJson = await request.json();
  } catch {
    return NextResponse.json({ error: "请求数据格式无效" }, { status: 400 });
  }
  const parsedBody = MuseChatRequestBodySchema.safeParse(rawJson);
  if (!parsedBody.success) {
    return NextResponse.json({ error: "请求参数校验失败" }, { status: 400 });
  }
  const body = parsedBody.data as MuseChatRequestBody;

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
    const isDemoToolOutput =
      body.mode === "tool_output" ||
      (last?.role === "assistant" && extractClientToolOutputsFromClientMessage(last).length > 0);
    const lib = await getCinemaLibraryData(storageId);
    return buildDemoReplyStream(clientMessages, lib.posterEntries, isDemoApproval, isDemoToolOutput);
  }

  const settings = getAccountScopedSettings(accountId);
  const llmCfg = await resolveAgentModelConfig(settings);
  const cfgErr = llmConfigError(llmCfg);
  if (cfgErr) {
    return NextResponse.json({ error: cfgErr }, { status: 400 });
  }

  const scope = await getActiveWorkspaceScope(storageId);
  const [memories, operationalLessons, brainDocs, existingSpaces, threadState, threadEpochAtStart, acquisitionPrefs] =
    await Promise.all([
      repo.listUserMemories ? repo.listUserMemories(accountId) : Promise.resolve([]),
      repo.listAgentMemories
        ? repo.listAgentMemories({ accountId, scope: "global" }).catch(() => [])
        : Promise.resolve([]),
      loadMuseBrainDocs(repo, accountId),
      repo.listMuseSpaces ? repo.listMuseSpaces(accountId) : Promise.resolve([]),
      repo.getMuseThread ? repo.getMuseThread(accountId) : Promise.resolve(null),
      repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY),
      loadMuseAcquisitionPrefs(settings),
    ]);

  // ---- Server-Owned Single-Thread History ----
  // Load ONLY uncompacted messages strictly after the rolling summary cursor so token-budgeted
  // compaction actually shrinks the Working Context sent to the LLM.
  // Working-context cap MUST exceed `MUSE_COMPACT_TRIGGER_MESSAGES` (24) so turns 17..23
  // between the recent tail window and compaction trigger are NEVER silently dropped!
  const workingWindowCap = Math.max(MUSE_RECENT_WINDOW_MESSAGES, MUSE_COMPACT_TRIGGER_MESSAGES + 8);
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
          ? await repo.listMuseMessages(accountId, { limit: workingWindowCap + 8 })
          : afterRows;
    } else {
      const recent = await repo.listMuseMessages(accountId, {
        limit: workingWindowCap + 8,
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
  let isToolOutputContinuation = false;
  let regenerateTargetId: string | null = null;
  let claimedApprovalKeys: string[] = [];

  const incomingDecisions: ApprovalDecisionPayload[] = body.approvals?.length
    ? body.approvals
    : body.approval
      ? [body.approval]
      : clientLast?.role === "assistant"
        ? extractApprovalDecisionsFromClientMessage(clientLast)
        : [];
  const incomingOutputs: ClientToolOutputPayload[] = body.toolOutputs?.length
    ? body.toolOutputs
    : clientLast?.role === "assistant"
      ? extractClientToolOutputsFromClientMessage(clientLast)
      : [];

  const wantsApprovalContinuation = explicitMode === "approval" || incomingDecisions.length > 0;
  const wantsToolOutputContinuation = explicitMode === "tool_output" || incomingOutputs.length > 0;

  if (explicitMode === "regenerate") {
    // Validate optional target messageId against trailing assistant row so a stale tab
    // cannot delete a newer reply; DEFER actual DB deletion until replacement generation succeeds!
    const last = canonicalMessages[canonicalMessages.length - 1];
    if (body.messageId && last?.id !== body.messageId) {
      return NextResponse.json(
        { error: "对话已更新，请刷新后再重新生成。" },
        { status: 409 },
      );
    }
    if (last?.role === "assistant") {
      regenerateTargetId = last.id;
      canonicalMessages = canonicalMessages.slice(0, -1);
    }
    if (canonicalMessages.length === 0) {
      return NextResponse.json({ error: "当前没有可重新生成的对话内容" }, { status: 400 });
    }
  } else if (wantsApprovalContinuation || wantsToolOutputContinuation) {
    const claimKeys = [
      ...incomingDecisions.map((d) => `${accountId}:${d.id}`),
      ...incomingOutputs.map((o) => `${accountId}:tool_output:${o.toolCallId}`),
    ];
    if (claimKeys.some((k) => inFlightApprovalClaims.has(k))) {
      return NextResponse.json(
        { error: wantsApprovalContinuation ? "该确认请求正在处理中，请稍候。" : "正在处理你的选择，请稍候。" },
        { status: 409 },
      );
    }
    for (const k of claimKeys) inFlightApprovalClaims.add(k);
    claimedApprovalKeys = claimKeys;

    const targetMessageId =
      body.messageId ?? (clientLast?.role === "assistant" ? clientLast.id : undefined);
    let totalMatched = 0;

    if (incomingDecisions.length > 0) {
      const approvalRes = applyVerifiedApprovalDecisions(
        canonicalMessages,
        incomingDecisions,
        targetMessageId,
      );
      if (approvalRes.matchedCount > 0) {
        canonicalMessages = approvalRes.updated;
        isApprovalContinuation = true;
        totalMatched += approvalRes.matchedCount;
      }
    }

    if (incomingOutputs.length > 0) {
      const outputRes = applyVerifiedClientToolOutputs(
        canonicalMessages,
        incomingOutputs,
        targetMessageId,
      );
      if (outputRes.matchedCount > 0) {
        canonicalMessages = outputRes.updated;
        isToolOutputContinuation = true;
        totalMatched += outputRes.matchedCount;
      }
    }

    if (totalMatched === 0) {
      for (const k of claimedApprovalKeys) inFlightApprovalClaims.delete(k);
      claimedApprovalKeys = [];
      return NextResponse.json(
        {
          error: wantsApprovalContinuation
            ? "未找到对应的待确认操作，可能已经处理完成，请刷新查看最新状态。"
            : "未找到对应的互动选项，可能已经选择完成，请刷新查看最新状态。",
        },
        { status: 409 },
      );
    }

    // Immediately persist the user's approval/choice decisions so refreshing mid-stream never loses them!
    const settledAssistant = canonicalMessages[canonicalMessages.length - 1]!;
    if (repo.appendMuseMessage) {
      try {
        await repo.appendMuseMessage({
          id: settledAssistant.id,
          accountId,
          role: "assistant",
          partsJson: JSON.stringify(settledAssistant.parts ?? []),
          channel: settledAssistant.metadata?.channel ?? "web",
          createdAt: settledAssistant.metadata?.createdAt ?? new Date().toISOString(),
        });
      } catch (err) {
        for (const k of claimedApprovalKeys) inFlightApprovalClaims.delete(k);
        claimedApprovalKeys = [];
        throw err;
      }
    }
  } else {
    // New user turn (either incremental `body.message` or trailing `user` message in `body.messages`)
    const incomingUser = body.message?.role === "user" ? body.message : clientLast?.role === "user" ? clientLast : null;
    if (!incomingUser) {
      return NextResponse.json({ error: "请输入要发送的消息内容" }, { status: 400 });
    }
    const cleanTextParts = sanitizeIncomingUserParts(incomingUser.parts);
    const attachmentRes = await resolveIncomingAttachmentParts({
      accountId,
      rawParts: incomingUser.parts,
    });
    if (!attachmentRes.ok) {
      return NextResponse.json({ error: attachmentRes.error }, { status: 400 });
    }
    const cleanParts: MuseUIMessage["parts"] = [
      ...cleanTextParts,
      ...attachmentRes.parts,
    ];
    if (cleanParts.length === 0) {
      return NextResponse.json({ error: "消息内容不能为空" }, { status: 400 });
    }
    const nowIso = new Date().toISOString();
    const msgId = resolveSafeUserMessageId(incomingUser.id, accountId, canonicalMessages);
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

  const startedAtIso = new Date().toISOString();
  let observedInputTokens: number | undefined;
  try {
    // Resolve `spaceContext` authoritatively from DB (`existingSpaces`) or built-in registry
    // by `slug` so untrusted client-supplied `title`/`headline` text can NEVER inject into System Prompt!
    let resolvedSpaceContext: { slug: string; title: string; headline?: string } | undefined;
    if (body.spaceContext?.slug) {
      const slug = body.spaceContext.slug;
      const dbSpace = existingSpaces.find((s) => s.slug === slug);
      const builtin = BUILTIN_SPACE_CONTEXT_LABELS[slug];
      if (dbSpace) {
        let dbHeadline: string | undefined;
        try {
          const parsed = JSON.parse(dbSpace.specJson) as {
            query?: { headline?: unknown };
            headline?: unknown;
          };
          const rawHeadline =
            typeof parsed?.query?.headline === "string"
              ? parsed.query.headline
              : typeof parsed?.headline === "string"
                ? parsed.headline
                : undefined;
          if (rawHeadline) dbHeadline = stripControlChars(rawHeadline).slice(0, 120) || undefined;
        } catch {
          // ignore malformed specJson
        }
        resolvedSpaceContext = {
          slug,
          title: stripControlChars(dbSpace.title).slice(0, 120) || builtin?.title || slug,
          ...(dbHeadline ? { headline: dbHeadline } : {}),
        };
      } else if (builtin) {
        resolvedSpaceContext = {
          slug,
          title: builtin.title,
          headline: builtin.headline,
        };
      }
    }

    const availableSubtitleAttachmentIds = collectRecentSubtitleAttachmentIds(canonicalMessages);
    const baseSystemPrompt = buildMuseSystemPrompt({
      memories,
      operationalLessons,
      brainDocs,
      existingSpaces,
      threadState,
      acquisitionPrefs,
      ...(resolvedSpaceContext ? { spaceContext: resolvedSpaceContext } : {}),
    });
    const systemPrompt =
      availableSubtitleAttachmentIds.length > 0
        ? `${baseSystemPrompt}\n\n【本轮附件】用户上传了字幕文件（见 \`<subtitle_attachment>\`）。若用户要把它挂到片库，先用 queryLibrary / searchTmdb 确认目标影片与季，再调用 \`mountUploadedSubtitle\`（会弹审批卡）。工具返回成功前不得声称已挂载。`
        : baseSystemPrompt;

    const activeTurnWebTainted = hasExternalWebContentInActiveTurn(canonicalMessages);
    const activeTurnHasUntrustedMedia = hasUntrustedMediaInActiveTurn(canonicalMessages);
    const tools = createMuseTools({
      repo,
      accountId,
      scope,
      storageId,
      llmCfg,
      requireApproval: true,
      initialWebContentTainted: activeTurnWebTainted || activeTurnHasUntrustedMedia,
      ...(availableSubtitleAttachmentIds.length > 0
        ? { availableSubtitleAttachmentIds }
        : {}),
    });

    // Working-context slice: strictly post-compaction window capped at `workingWindowCap`
    // (exceeds compaction trigger so messages 17..23 are never lost before compaction fires)
    // and aligned to a `user` turn boundary so we never start mid-tool-turn.
    let workingSlice =
      canonicalMessages.length > workingWindowCap
        ? canonicalMessages.slice(-workingWindowCap)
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
      for (const k of claimedApprovalKeys) inFlightApprovalClaims.delete(k);
      claimedApprovalKeys = [];
      return NextResponse.json({ error: "当前没有有效的对话上下文" }, { status: 400 });
    }

    const isOwner = true;

    const model = createAgentModel({
      ...(llmCfg.baseURL ? { baseURL: llmCfg.baseURL } : {}),
      ...(llmCfg.modelId ? { modelId: llmCfg.modelId } : {}),
      ...(llmCfg.apiKey ? { apiKey: llmCfg.apiKey } : {}),
      providerName: "mediary-muse",
      ssrfPolicy: {
        blockPrivateAndLoopback: !isOwner,
        requireHttps: !isOwner,
      },
    });

    const modelKey = computeMuseVisionModelKey(llmCfg);
    const visionUnsupported = await isMuseVisionMarkedUnsupported(repo, accountId, modelKey);
    const attachmentCtx = await prepareMuseAttachmentContext({
      messages: validatedMessages,
      accountId,
      modelKey,
      visionUnsupported,
      observe: (images, userText) =>
        observeMuseImages({
          model,
          modelKey,
          llmCfg,
          images,
          userText,
          signal: request.signal,
        }),
    });
    if (attachmentCtx.newlyObservedUnsupported) {
      await markMuseVisionUnsupported(repo, accountId, modelKey);
    }

    // Close `ai@6.0.201` bug where `ignoreIncompleteToolCalls` forgets `approval-requested`
    // and orphaned historical `approval-responded` tool parts.
    const sanitizedForModel = sanitizePendingToolsForModel(attachmentCtx.messages, {
      preserveLastAssistant: isApprovalContinuation || isToolOutputContinuation,
    });

    const rawModelMessages = await convertToModelMessages(sanitizedForModel, {
      tools,
      ignoreIncompleteToolCalls: true,
    });

    // Layer-1 zero-cost context pruning:
    // - Prune stale reasoning & bulky read-tool JSON STRICTLY BEFORE the last `user` turn!
    // - Prune ALL previous-turn external web results (`webSearchMedia` / `readWebPage`) so
    //   untrusted webpage text can never persist across turns to trigger indirect injection.
    // - NEVER prune `reasoning` OR `toolCalls` inside the active turn (`lastUserModelIdx..end`,
    //   already bounded by `stepCountIs(10)`): dropping an active-turn tool call while retaining
    //   its sibling `reasoning` block leaves consecutive `assistant` messages and triggers
    //   HTTP 400 on Anthropic / strict role-alternating endpoints during multi-step approval!
    const readToolsToPrune = [
      {
        type: "all" as const,
        tools: ["webSearchMedia", "readWebPage"],
      },
      {
        type: "before-last-4-messages" as const,
        tools: [
          "queryLibrary",
          "searchTmdb",
          "inspectDrivesAndQueue",
          "presentMediaChoices",
        ],
      },
    ];
    let lastUserModelIdx = -1;
    for (let i = rawModelMessages.length - 1; i >= 0; i -= 1) {
      if (rawModelMessages[i]?.role === "user") {
        lastUserModelIdx = i;
        break;
      }
    }
    const prunedModelMessages =
      lastUserModelIdx > 0
        ? [
            ...pruneMessages({
              messages: rawModelMessages.slice(0, lastUserModelIdx),
              reasoning: "all",
              toolCalls: readToolsToPrune,
              emptyMessages: "remove",
            }),
            ...rawModelMessages.slice(lastUserModelIdx),
          ]
        : rawModelMessages;

    const reasoningProviderOptions = buildReasoningProviderOptions(llmCfg, "high");

    const result = streamText({
      model,
      system: systemPrompt,
      messages: prunedModelMessages,
      tools,
      stopWhen: stepCountIs(10),
      ...(reasoningProviderOptions ? { providerOptions: reasoningProviderOptions } : {}),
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
        try {
          // Abort persistence if the user cleared the thread while this turn was streaming!
          const currentEpoch = await repo.getAccountSetting(accountId, MUSE_THREAD_EPOCH_SETTING_KEY);
          if (currentEpoch !== threadEpochAtStart) {
            return;
          }
          if (repo.appendMuseMessage && hasMeaningfulAssistantParts(responseMessage.parts)) {
            // Only remove the prior assistant message once replacement generation actually produced output
            if (regenerateTargetId && repo.deleteMuseMessage) {
              await repo.deleteMuseMessage(accountId, regenerateTargetId);
            }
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
        } finally {
          for (const k of claimedApprovalKeys) inFlightApprovalClaims.delete(k);
        }
      },
    });
  } catch (err) {
    for (const k of claimedApprovalKeys) inFlightApprovalClaims.delete(k);
    throw err;
  }
}
