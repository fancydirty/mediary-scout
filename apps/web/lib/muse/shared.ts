import type { ChannelMediaChoice } from "@media-track/workflow";
import type { UIMessage } from "ai";
import { z } from "zod";

export type MuseActionType =
  | "acquire_movie"
  | "acquire_series"
  | "replace_source"
  | "fetch_subtitles"
  | "mount_subtitle";

export type MuseChoiceCardItem = ChannelMediaChoice;

export interface MuseChoiceCardPayload {
  question: string;
  note: string;
  choices: MuseChoiceCardItem[];
}

export interface MuseSpaceProposalPayload {
  title: string;
  slug: string;
  layout: "screening" | "shelf";
  note: string;
  ruleSummary: string[];
  instruction: string;
  includeAiringRail?: boolean | undefined;
  includeHealthPanel?: boolean | undefined;
  twoColumn?: boolean | undefined;
}

export const MUSE_BRAIN_DOC_IDS = ["soul", "user", "proactive", "tools"] as const;
export type MuseBrainDocId = (typeof MUSE_BRAIN_DOC_IDS)[number];

export const MAX_MUSE_BRAIN_DOC_CHARS = 4000;

export interface MuseBrainDocSpec {
  id: MuseBrainDocId;
  filename: string;
  title: string;
  shortTitle: string;
  subtitle: string;
  aboutThisFile: string;
  defaultContent: string;
}

export interface MuseBrainDocRecord {
  id: MuseBrainDocId;
  filename: string;
  title: string;
  shortTitle: string;
  subtitle: string;
  aboutThisFile: string;
  content: string;
  updatedAt: string | null;
  isCustomized: boolean;
}

export const MUSE_MEMORY_IMPORT_PROMPT = `请把我平时聊过的影视观影偏好总结成一份简洁的中文清单，分成四类（没有的留空）：
1. 口味偏好（喜欢的导演、题材、节奏、情绪氛围）
2. 明确避雷（绝不看的题材、画风、雷点）
3. 语言与字幕（原声/国配、双语字幕/特效字幕等）
4. 观影设备与场景（客厅电视/Apple TV/Mac/独自夜看/陪家人看等）

每条一句短句即可，不要写长段客套话。`;

export type MuseApprovalToolName =
  | "acquireMovie"
  | "acquireSeries"
  | "replaceSource"
  | "fetchSubtitles"
  | "mountUploadedSubtitle";

export const MUSE_APPROVAL_TOOL_NAMES = new Set<string>([
  "acquireMovie",
  "acquireSeries",
  "replaceSource",
  "fetchSubtitles",
  "mountUploadedSubtitle",
]);

export const TOOL_NAME_TO_ACTION: Record<MuseApprovalToolName, MuseActionType> = {
  acquireMovie: "acquire_movie",
  acquireSeries: "acquire_series",
  replaceSource: "replace_source",
  fetchSubtitles: "fetch_subtitles",
  mountUploadedSubtitle: "mount_subtitle",
};

export interface MuseApprovalInput {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number | undefined;
  posterPath?: string | null | undefined;
  candidateId?: string | undefined;
  reason: string;
  seasonNumber?: number | undefined;
  storageId?: string | undefined;
  attachmentIds?: string[] | undefined;
  episodeCode?: string | undefined;
}

export interface MuseConfirmCardInput extends MuseApprovalInput {
  action: MuseActionType;
}

export const MuseMessageMetadataSchema = z.object({
  createdAt: z.string().optional(),
  channel: z.enum(["web", "telegram", "wechat"]).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
});

export type MuseMessageMetadata = z.infer<typeof MuseMessageMetadataSchema>;
export type MuseUIMessage = UIMessage<MuseMessageMetadata>;

const PENDING_TOOL_STATES = new Set([
  "input-streaming",
  "input-available",
  "approval-requested",
  "approval-responded",
]);

/**
 * Closes a verified bug in `ai@6.0.201` (`ai/dist/index.js:8604`):
 * `convertToModelMessages(..., { ignoreIncompleteToolCalls: true })` filters
 * `input-streaming` and `input-available`, but FORGETS both `state === "approval-requested"`
 * and orphaned historical `state === "approval-responded"` (e.g., if Turn 2 failed mid-stream),
 * which would emit `assistant.tool_calls` without matching `role: "tool"` and HTTP-400 brick
 * the entire single thread.
 *
 * Produces a Working-Context copy for the LLM where unanswered or orphaned tool parts on
 * historical assistant turns are stripped (while DB rows stay intact for UI rendering).
 */
export function sanitizePendingToolsForModel<T extends UIMessage>(
  messages: readonly T[],
  options?: { preserveLastAssistant?: boolean | undefined },
): T[] {
  const preserveLastAssistant = options?.preserveLastAssistant === true;
  const lastIdx = messages.length - 1;
  const out: T[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") {
      out.push(msg);
      continue;
    }

    const isTrailingPreserved = preserveLastAssistant && i === lastIdx;
    let changed = false;
    const cleanedParts = msg.parts.filter((part) => {
      if (!part || typeof part !== "object") return true;
      const p = part as { type?: string; state?: string };
      const isToolPart =
        typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool");
      if (!isToolPart) return true;
      if (isTrailingPreserved && p.state === "approval-responded") {
        return true;
      }
      if (typeof p.state === "string" && PENDING_TOOL_STATES.has(p.state)) {
        changed = true;
        return false;
      }
      return true;
    });

    if (!changed) {
      out.push(msg);
      continue;
    }

    if (cleanedParts.length > 0) {
      out.push({ ...msg, parts: cleanedParts });
    }
  }

  return out;
}
