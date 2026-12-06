/**
 * Shared transport-agnostic types for bidirectional Muse external channels
 * (Telegram Bot & WeChat iLink).
 */

export type ExternalChannelKind = "telegram" | "wechat";

export interface ChannelMediaChoice {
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

export interface ChannelPendingConfirmationPayload {
  confirmId: string;
  action: "acquire_movie" | "acquire_series" | "replace_source" | "fetch_subtitles";
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  year?: number | undefined;
  posterPath?: string | null | undefined;
  candidateId?: string | undefined;
  reason?: string | undefined;
  storageId?: string | undefined;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
}

export interface ChannelTurnInput {
  channel: ExternalChannelKind;
  externalUserId: string;
  externalMessageId: string;
  text: string;
  /** Optional structured selection from interactive choice buttons (`pick:<idx>:<tmdbId>:<mediaType>`). */
  selectedChoice?: { index?: number | undefined; tmdbId: number; mediaType: "movie" | "tv" } | undefined;
}

export interface ChannelTurnReply {
  text: string;
  choices?: ChannelMediaChoice[] | undefined;
  pendingConfirmation?: ChannelPendingConfirmationPayload | undefined;
  /** True when the turn was a duplicate redelivery of an already-processed message ID. */
  deduplicated?: boolean | undefined;
}

export interface ChannelConfirmCallbackInput {
  confirmId: string;
  decision: "ok" | "no";
  externalUserId: string;
}

export interface ChannelConfirmCallbackResult {
  ok: boolean;
  message: string;
  expired?: boolean | undefined;
  alreadyConsumed?: boolean | undefined;
}
