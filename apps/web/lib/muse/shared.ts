import type { UIMessage } from "ai";
import { z } from "zod";

export type MuseActionType =
  | "acquire_movie"
  | "acquire_series"
  | "replace_source"
  | "fetch_subtitles";

export interface MuseChoiceCardItem {
  tmdbId: number;
  mediaType: "movie" | "tv";
  title: string;
  year: number;
  posterPath: string | null;
  subtitle: string;
  meta: string;
  inLibrary: boolean;
  candidateId?: string | undefined;
}

export interface MuseChoiceCardPayload {
  question: string;
  note: string;
  choices: MuseChoiceCardItem[];
}

export type MuseApprovalToolName =
  | "acquireMovie"
  | "acquireSeries"
  | "replaceSource"
  | "fetchSubtitles";

export const MUSE_APPROVAL_TOOL_NAMES = new Set<string>([
  "acquireMovie",
  "acquireSeries",
  "replaceSource",
  "fetchSubtitles",
]);

export const TOOL_NAME_TO_ACTION: Record<MuseApprovalToolName, MuseActionType> = {
  acquireMovie: "acquire_movie",
  acquireSeries: "acquire_series",
  replaceSource: "replace_source",
  fetchSubtitles: "fetch_subtitles",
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
