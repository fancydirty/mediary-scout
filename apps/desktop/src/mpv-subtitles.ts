import type { DevicePreferences } from "./device-preferences.js";

const variants = ["hans", "hant", "zh", "bilingual", "en", "other", "unknown"] as const;
type Variant = typeof variants[number];
type Preference = DevicePreferences["subtitles"];
interface Metadata {
  language: string;
  variant?: Variant;
  isDefault?: boolean;
  isForced?: boolean;
  isHearingImpaired?: boolean;
}

export type MpvSubtitleOrigin = "cinema" | "local" | "session";

export interface MpvStructuredSubtitleRef extends Metadata {
  id: string;
  ext: string;
  displayTitle: string;
  origin?: MpvSubtitleOrigin;
  syncPending?: boolean;
}

export interface MpvLocalSubtitleFile extends Metadata {
  id?: string;
  origin?: MpvSubtitleOrigin;
  syncPending?: boolean;
  localPath: string;
  /** Main process only. A missing track must never hold up playback. */
  ready?: Promise<boolean>;
  displayTitle: string;
}

const allowedExts = new Set(["srt", "ass", "ssa", "vtt", "sup"]);
const validId = /^(?:lsub_[a-fA-F0-9]{16,64}|dsub_[A-Za-z0-9_-]{16,512})$/;

function isVariant(value: unknown): value is Variant {
  return variants.some(v => v === value);
}

function isSubtitleOrigin(value: unknown): value is MpvSubtitleOrigin {
  return value === "cinema" || value === "local" || value === "session";
}

export function sanitizePreferredSubtitleId(
  raw: unknown,
  allowed?: readonly MpvStructuredSubtitleRef[],
): string | undefined {
  if (typeof raw !== "string" || !validId.test(raw)) return undefined;
  if (allowed && !allowed.some((sub) => sub.id === raw)) return undefined;
  return raw;
}

export function sanitizeSubtitleRefs(raw: unknown): MpvStructuredSubtitleRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MpvStructuredSubtitleRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !validId.test(rec.id) || out.some(s => s.id === rec.id)) continue;
    const ext = typeof rec.ext === "string" ? rec.ext.toLowerCase().replace(/^\./, "") : "srt";
    if (!allowedExts.has(ext)) continue;
    out.push({
      id: rec.id,
      ext,
      displayTitle: typeof rec.displayTitle === "string" ? rec.displayTitle.slice(0, 120) : "",
      language: typeof rec.language === "string" ? rec.language.slice(0, 24) : "und",
      ...(isVariant(rec.variant) ? { variant: rec.variant } : {}),
      ...(isSubtitleOrigin(rec.origin) ? { origin: rec.origin } : {}),
      ...(typeof rec.syncPending === "boolean" ? { syncPending: rec.syncPending } : {}),
      ...(typeof rec.isDefault === "boolean" ? { isDefault: rec.isDefault } : {}),
      ...(typeof rec.isForced === "boolean" ? { isForced: rec.isForced } : {}),
      ...(typeof rec.isHearingImpaired === "boolean" ? { isHearingImpaired: rec.isHearingImpaired } : {}),
    });
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
}

export const CHINESE_SUBTITLE_LANGUAGES = ["zh", "chi", "zho", "cmn", "yue", "chs", "cht"];

function variantOf(track: Metadata): Variant {
  if (track.variant && track.variant !== "unknown") return track.variant;
  const [lang = "", script] = track.language.trim().toLowerCase().split(/[-_]/);
  if (lang === "en" || lang === "eng") return "en";
  if (!CHINESE_SUBTITLE_LANGUAGES.includes(lang)) return lang && lang !== "und" ? "other" : "unknown";
  // A language alone (including Cantonese) does not identify a script.
  if (lang === "chs" || script === "hans") return "hans";
  if (lang === "cht" || script === "hant") return "hant";
  return "zh";
}

interface EmbeddedSubtitle extends Metadata {
  sid: number;
  identity: string;
  selected: boolean;
  containerDefault: boolean;
}

// Only compare the exact container metadata within a retry of the same
// episode. Never derive language or subtitle type from the title or filename.
function embeddedIdentity(track: Record<string, unknown>): string {
  return JSON.stringify([track.lang, track.title, track.codec, !!track.forced, !!track["hearing-impaired"]]);
}

/** An empty list during unload is not an explicit "off" selection. */
export function selectedMpvSubtitle(tracks: unknown): string | null | undefined {
  if (!Array.isArray(tracks)) return undefined;
  const subs = tracks.filter(t => t?.type === "sub");
  if (!subs.length) return undefined;
  const t = subs.find(t => t.selected === true && t["main-selection"] !== 1);
  if (!t) return null;
  if (!t.external) return embeddedIdentity(t);
  return typeof t["external-filename"] === "string" ? t["external-filename"] : undefined;
}

export function embeddedSubtitles(tracks: unknown): EmbeddedSubtitle[] {
  if (!Array.isArray(tracks)) return [];
  return tracks.flatMap((t): EmbeddedSubtitle[] => {
    if (t?.type !== "sub" || !Number.isSafeInteger(t.id) || t.id <= 0 || t.external) return [];
    return [{
      sid: t.id,
      identity: embeddedIdentity(t),
      language: typeof t.lang === "string" ? t.lang : "und",
      selected: t.selected === true && t["main-selection"] !== 1,
      containerDefault: t.default === true,
      isForced: t.forced === true,
      isHearingImpaired: t["hearing-impaired"] === true,
    }];
  });
}

type Candidate = (Metadata & { id?: string }) | EmbeddedSubtitle;
function rank(track: Candidate, preference: Preference): number[] {
  const variant = variantOf(track);
  const chinese = variant === "hans" || variant === "hant" || variant === "zh" || variant === "bilingual";
  const embedded = "sid" in track;
  const languageFirst = preference === "zh" || preference === "hans" ||
    preference === "hant" || preference === "bilingual";
  // Only isDefault comes from the user's library. Container flags are hints.
  return [
    Number(preference === "embedded" && embedded),
    Number(preference === "preferred" && !!track.isDefault),
    Number(languageFirst && chinese),
    Number(!track.isForced),
    Number(languageFirst && preference !== "zh" && variant === preference),
    Number(!!track.isDefault),
    Number(!track.isHearingImpaired),
    Number(embedded && track.selected),
    Number(embedded && track.containerDefault),
    Number(chinese),
    Number(embedded),
    Number(variant !== "unknown"),
  ];
}

export function orderMpvSubtitles<T extends Candidate>(
  subtitles: readonly T[],
  preference: Preference,
  preferredSubtitleId?: string,
): T[] {
  const explicit = preferredSubtitleId
    ? subtitles.find((sub) => "id" in sub && sub.id === preferredSubtitleId)
    : undefined;
  const sorted = [...subtitles].sort((a, b) => {
    const left = rank(a, preference);
    const right = rank(b, preference);
    for (let i = 0; i < left.length; i++) {
      const diff = right[i]! - left[i]!;
      if (diff) return diff;
    }
    return 0;
  });
  if (!explicit) return sorted;
  return [explicit, ...sorted.filter((item) => item !== explicit)];
}
