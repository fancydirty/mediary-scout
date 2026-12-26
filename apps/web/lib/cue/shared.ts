import type { ChannelMediaChoice } from "@media-track/workflow";
import type { CuePreference } from "@media-track/workflow/sync";
import type { UIMessage } from "ai";
import { z } from "zod";

export function countCueMemoryPreferences(
  preferences: readonly Pick<CuePreference, "kind" | "reminder">[],
): { taste: number; avoid: number } {
  return {
    taste: preferences.filter((item) => item.kind === "taste" && !item.reminder).length,
    avoid: preferences.filter((item) => item.kind === "avoid").length,
  };
}

export type CueActionType =
  | "acquire_movie"
  | "acquire_series"
  | "replace_source"
  | "fetch_subtitles"
  | "mount_subtitle";
export type MuseActionType = CueActionType;

export type CueChoiceCardItem = ChannelMediaChoice & {
  backdropPath?: string | null | undefined;
  runtimeMinutes?: number | null | undefined;
  playable?: boolean | undefined;
  acquiring?: boolean | undefined;
  anime?: boolean | undefined;
};
export type MuseChoiceCardItem = CueChoiceCardItem;

export interface CueChoiceCardPayload {
  question: string;
  note: string;
  choices: CueChoiceCardItem[];
}
export type MuseChoiceCardPayload = CueChoiceCardPayload;

/** Frozen cross-slice contract (§0.2): living collection item & spec v3 */
export interface CollectionItemV3 {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number | null | undefined;
  posterPath?: string | null | undefined;
  backdropPath?: string | null | undefined;
  note?: string | undefined;
}

export interface CollectionSpecV3 {
  version: 3;
  kind: "collection";
  description: string;
  items: CollectionItemV3[];
}

export interface CueCollectionProposalPayload {
  title: string;
  description: string;
  items: CollectionItemV3[];
}

/** Kept strictly for temporary `lib/muse/shared.ts` compile bridge until Slice B deletes `spaces/*`. */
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

export const CUE_BRAIN_DOC_IDS = ["soul", "user", "proactive", "tools"] as const;
export const MUSE_BRAIN_DOC_IDS = CUE_BRAIN_DOC_IDS;
export type CueBrainDocId = (typeof CUE_BRAIN_DOC_IDS)[number];
export type MuseBrainDocId = CueBrainDocId;

export const MAX_CUE_BRAIN_DOC_CHARS = 4000;
export const MAX_MUSE_BRAIN_DOC_CHARS = MAX_CUE_BRAIN_DOC_CHARS;

export interface CueBrainDocSpec {
  id: CueBrainDocId;
  filename: string;
  title: string;
  shortTitle: string;
  subtitle: string;
  aboutThisFile: string;
  defaultContent: string;
}
export type MuseBrainDocSpec = CueBrainDocSpec;

export interface CueBrainDocRecord {
  id: CueBrainDocId;
  filename: string;
  title: string;
  shortTitle: string;
  subtitle: string;
  aboutThisFile: string;
  content: string;
  updatedAt: string | null;
  isCustomized: boolean;
}
export type MuseBrainDocRecord = CueBrainDocRecord;

export interface CueWorkspaceFileRecord {
  path: string;
  slug: string;
  kind: "root" | "memory";
  title: string;
  subtitle: string;
  summary: string;
  content: string;
  builtin: boolean;
  deletable: boolean;
  resettable: boolean;
  locked: boolean;
  maxChars: number;
  updatedAt: string | null;
  readToken: string;
  /** Local write identity. Equal content after erasing and re-adding is a different edit. */
  editStamp?: string;
  /** Local history cutoff after a preference disappears, never part of Markdown. */
  forgottenThrough?: string;
  /** Private retrieval feedback. Never part of a workspace document payload. */
  recallVotes?: { id: string; revision: string; useful: boolean; at: number }[];
}

export const CUE_MEMORY_IMPORT_PROMPT = `请把我平时聊过的影视观影偏好总结成一份简洁的中文清单，分成三类（没有的留空）：
1. 口味偏好（喜欢的导演、题材、节奏、情绪氛围）
2. 明确避雷（绝不看的题材、画风、雷点）
3. 语言与字幕（原声/国配、双语字幕/特效字幕等）

每条一句短句即可，不要写长段客套话。`;
export const MUSE_MEMORY_IMPORT_PROMPT = CUE_MEMORY_IMPORT_PROMPT;

export type CueApprovalToolName =
  | "acquireMovie"
  | "acquireSeries"
  | "replaceSource"
  | "fetchSubtitles"
  | "mountUploadedSubtitle";
export type MuseApprovalToolName = CueApprovalToolName;

export const CUE_APPROVAL_TOOL_NAMES = new Set<string>([
  "acquireMovie",
  "acquireSeries",
  "replaceSource",
  "fetchSubtitles",
  "mountUploadedSubtitle",
]);
export const MUSE_APPROVAL_TOOL_NAMES = CUE_APPROVAL_TOOL_NAMES;

export const TOOL_NAME_TO_ACTION: Record<CueApprovalToolName, CueActionType> = {
  acquireMovie: "acquire_movie",
  acquireSeries: "acquire_series",
  replaceSource: "replace_source",
  fetchSubtitles: "fetch_subtitles",
  mountUploadedSubtitle: "mount_subtitle",
};

export interface CueApprovalInput {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number | undefined;
  posterPath?: string | null | undefined;
  candidateId?: string | undefined;
  reason: string;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
  storageId?: string | undefined;
  attachmentIds?: string[] | undefined;
  episodeCode?: string | undefined;
  conditional?: boolean | undefined;
}
export type MuseApprovalInput = CueApprovalInput;

/** Scope a receipt by verified identity and operation, never by title or display copy. */
export function cueActionTarget(action: CueActionType, input: Partial<Omit<CueApprovalInput, "reason" | "mediaType">> & {
  mediaType?: CueApprovalInput["mediaType"] | undefined;
}, storage?: string | null) {
  const movie = action === "acquire_movie" || (action !== "acquire_series" && input.mediaType === "movie");
  const isMovieSubtitle = action === "fetch_subtitles" && (movie || (!input.mediaType && input.seasonNumber === undefined));
  const episode = isMovieSubtitle ? "all" : input.episodeNumber ?? input.episodeCode ?? "all";
  return JSON.stringify([action, movie ? "movie" : "tv", input.tmdbId,
    action === "acquire_series" && !input.episodeNumber ? null : input.seasonNumber ?? null,
    episode,
    (typeof input.storageId === "string" && input.storageId.trim()) || storage || null,
    ...(action === "mount_subtitle" && Array.isArray(input.attachmentIds) ? [[...new Set(input.attachmentIds)].sort()] : []),
    ...(input.conditional === true ? ["conditional"] : [])]);
}

export const SUBTITLE_EPISODE_SEASON_REQUIRED = "为剧集或动画的单集补字幕时，请同时指定季号。";

export function hasSubtitleEpisodeSeason(input: Pick<CueApprovalInput, "mediaType" | "episodeNumber" | "seasonNumber">): boolean {
  return input.mediaType === "movie" || input.episodeNumber === undefined || input.seasonNumber !== undefined;
}

export interface CueConfirmCardInput extends CueApprovalInput {
  action: CueActionType;
}
export type MuseConfirmCardInput = CueConfirmCardInput;

export const CueMessageMetadataSchema = z.object({
  createdAt: z.string().optional(),
  channel: z.enum(["web", "telegram", "wechat"]).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  cueRecall: z.array(z.object({
    kind: z.enum(["taste", "avoid", "spoiler"]), text: z.string().max(6000),
    feedback: z.object({ target: z.string().length(16), id: z.string().uuid(), useful: z.boolean().optional() }).optional(),
  })).max(5).optional(),
});
export const MuseMessageMetadataSchema = CueMessageMetadataSchema;

export type CueMessageMetadata = z.infer<typeof CueMessageMetadataSchema>;
export type MuseMessageMetadata = CueMessageMetadata;
export type CueUIMessage = UIMessage<CueMessageMetadata>;
export type MuseUIMessage = CueUIMessage;

/** Action receipts and live decisions belong to the original user turn.
 * Regenerating prose must never issue another card for a settled operation. */
export function hasCueActionReceipt(message: CueUIMessage | undefined): boolean {
  return message?.role === "assistant" && message.parts.some(p => {
    if (!p || typeof p !== "object" || !("toolCallId" in p)) return false;
    const name = p.type === "dynamic-tool" ? p.toolName : p.type.slice(5);
    if (!CUE_APPROVAL_TOOL_NAMES.has(name)) return false;
    return !!p.approval || (p.state === "output-available" && (p.output as { ok?: boolean } | null)?.ok === true);
  });
}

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
