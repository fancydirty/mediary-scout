import { z } from "zod";

export const CONNECTOR_CHANNELS = ["115", "quark", "uc", "guangya", "123", "tianyi", "magnet"] as const;
export const ConnectorChannelSchema = z.enum(CONNECTOR_CHANNELS);
export type ConnectorChannel = z.infer<typeof ConnectorChannelSchema>;
export const ShareBrandSchema = ConnectorChannelSchema.exclude(["magnet"]);
export type ShareBrand = z.infer<typeof ShareBrandSchema>;

// Unicode mode matches only lone surrogate code units, not valid astral characters.
const jsonbString = z.string().refine((value) => !/[\u0000\uD800-\uDFFF]/u.test(value));
const channels = z.array(ConnectorChannelSchema);
const mediaType = z.enum(["movie", "tv", "anime"]);
const queryField = z.enum(["tmdbId", "imdbId", "year", "season", "episode"]);
/** Opt-in extensions. A strict v1 media endpoint never receives an undeclared episode field. */
export const ConnectorQuerySchema = z.strictObject({
  types: z.array(mediaType).min(1).max(3).optional(),
  requires: z.array(queryField).max(5).optional(),
  episode: z.boolean().optional(),
}).refine(q => !q.requires?.includes("episode") || q.episode !== false);
export type ConnectorQuery = z.infer<typeof ConnectorQuerySchema>;
export type ConnectorQueryField = z.infer<typeof queryField>;
const semver = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
export const ConnectorManifestSchema = z.object({
  protocol: z.literal("mediary-connector"),
  protocolVersion: z.literal(1),
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).optional(),
  name: jsonbString.min(1).max(64).refine((name) => name.trim().length > 0 && !/[\p{Cc}\p{Bidi_Control}]/u.test(name)),
  version: z.string().max(128).regex(semver),
  capabilities: z.object({
    media: channels, subtitles: z.enum(["none", "text-v1"]),
    mediaQuery: ConnectorQuerySchema.optional(), subtitleQuery: ConnectorQuerySchema.optional(),
  }),
});
export type ConnectorManifest = z.infer<typeof ConnectorManifestSchema>;

export const VerifiedMediaContextSchema = z.object({
  tmdbId: z.int().positive(),
  imdbId: z.string().regex(/^tt[0-9]{7,12}$/).optional(),
  mediaType,
  season: z.int().nonnegative().optional(),
  year: z.int().positive().optional(),
});
export type VerifiedMediaContext = z.infer<typeof VerifiedMediaContextSchema>;

const searchContext = {
  keyword: jsonbString.min(1).max(256).refine(value => !!value.trim()),
  mediaContext: VerifiedMediaContextSchema.optional(),
};
export const ConnectorSearchRequestSchema = z.object({
  ...searchContext, channels: channels.optional(), episode: z.int().positive().optional(),
}).refine(({ mediaContext, episode }) => episode === undefined ||
  (mediaContext?.mediaType !== "movie" && mediaContext?.season !== undefined));
export type ConnectorSearchRequest = z.infer<typeof ConnectorSearchRequestSchema>;

export const ConnectorFaultCodeSchema = z.enum(["upstream", "timeout", "rate_limited", "auth", "protocol", "unsupported_context", "no_source", "truncated"]);
export type ConnectorFaultCode = z.infer<typeof ConnectorFaultCodeSchema>;

const mediaHitFields = {
  title: jsonbString.refine(value => value.trim().length > 0),
  upstream: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
  sizeBytes: z.int().nonnegative().optional(),
  postedAt: jsonbString.optional(),
};
export const ConnectorMediaHitSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("share"), brand: ShareBrandSchema, url: jsonbString, password: jsonbString.optional(), ...mediaHitFields }),
  z.object({ kind: z.literal("magnet"), infoHash: jsonbString, seeders: z.int().nonnegative().optional(), ...mediaHitFields }),
]);
export type ConnectorMediaHit = z.infer<typeof ConnectorMediaHitSchema>;

function replySchema<T extends z.ZodType>(hit: T, maxHits: number) {
  const results = z.array(z.unknown()).transform((items) => {
    const valid: z.output<T>[] = [];
    for (const item of items) {
      const parsed = hit.safeParse(item);
      if (!parsed.success) continue;
      valid.push(parsed.data);
      if (valid.length === maxHits) break;
    }
    return valid;
  });
  return z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), results }),
    z.object({ status: z.literal("degraded"), results, reason: ConnectorFaultCodeSchema }),
    z.object({ status: z.literal("fault"), results: z.tuple([]), reason: ConnectorFaultCodeSchema }),
  ]);
}

export const ConnectorMediaReplySchema = replySchema(ConnectorMediaHitSchema, 500);
export type ConnectorMediaReply = z.infer<typeof ConnectorMediaReplySchema>;

export const ConnectorSubtitleSearchRequestSchema = z.object({ ...searchContext, episode: z.int().positive().optional() });
export type ConnectorSubtitleSearchRequest = z.infer<typeof ConnectorSubtitleSearchRequestSchema>;

export const ConnectorSubtitleRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const ConnectorSubtitleHitSchema = z.object({
  ref: ConnectorSubtitleRefSchema,
  title: jsonbString,
  lang: jsonbString,
  releaseSite: jsonbString.optional(),
  voteScore: z.number().optional(),
});
export type ConnectorSubtitleHit = z.infer<typeof ConnectorSubtitleHitSchema>;
export const ConnectorSubtitleReplySchema = replySchema(ConnectorSubtitleHitSchema, 30);
export type ConnectorSubtitleReply = z.infer<typeof ConnectorSubtitleReplySchema>;
export const ConnectorSubtitleFetchRequestSchema = z.object({ ref: ConnectorSubtitleRefSchema });
export type ConnectorSubtitleFetchRequest = z.infer<typeof ConnectorSubtitleFetchRequestSchema>;

export const CONNECTOR_SUBTITLE_TEXT_MAX_BYTES = 4 * 1024 * 1024;
export const ConnectorSubtitleFileSchema = z.object({
  filename: z.string().min(1).max(255).refine((name) =>
    !/[/\\:<>"|?*\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/u.test(name) && /[^.]\.(srt|ass|ssa|vtt)$/i.test(name)),
  text: z.string().max(CONNECTOR_SUBTITLE_TEXT_MAX_BYTES),
}).refine(({ filename, text }) => {
  if (/[\uD800-\uDFFF]/u.test(text) || Buffer.byteLength(text) > CONNECTOR_SUBTITLE_TEXT_MAX_BYTES || text.includes("\0")) return false;
  const start = text.trimStart();
  if (/^[<{\[]/.test(start) && !/^\[(?:Script Info|Events|V4\+? Styles)\]/i.test(start)) return false;
  if (/\.(ass|ssa)$/i.test(filename)) {
    const events = /^\[Events\][ \t]*\r?\n/im.exec(text);
    if (!events) return false;
    const afterEvents = text.slice(events.index + events[0].length);
    const endOfSection = /^[ \t]*\[/m.exec(afterEvents)?.index;
    return /^Dialogue:[ \t]*[^,\r\n]*,[ \t]*\d+:\d{2}:\d{2}\.\d{2}[ \t]*,[ \t]*\d+:\d{2}:\d{2}\.\d{2}[ \t]*,(?:[^,\r\n]*,){6}/im.test(afterEvents.slice(0, endOfSection));
  }
  const hasWebVttHeader = /^WEBVTT(?:[ \t][^\r\n]*)?(?:\r\n|\r|\n|$)/;
  if (/\.vtt$/i.test(filename)) {
    const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    return hasWebVttHeader.test(normalized) &&
      /^\d{2}:\d{2}(?::\d{2})?\.\d{3}[ \t]+-->[ \t]+\d{2}:\d{2}(?::\d{2})?\.\d{3}/m.test(normalized);
  }
  // Timestamp shapes overlap; do not accept a WebVTT file disguised as SRT.
  if (hasWebVttHeader.test(start)) return false;
  return /^[ \t]*(?:\d+:)?\d{2}:\d{2}[,.]\d{3}[ \t]+-->[ \t]+(?:\d+:)?\d{2}:\d{2}[,.]\d{3}/m.test(text);
}, "Invalid UTF-8 subtitle content");
export type ConnectorSubtitleFile = z.infer<typeof ConnectorSubtitleFileSchema>;
