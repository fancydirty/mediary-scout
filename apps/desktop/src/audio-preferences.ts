import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface AudioTitleIdentity {
  tmdbId?: number | undefined;
  mediaType?: "movie" | "tv" | "anime" | undefined;
}

export interface SavedAudioPreference {
  lang: string;
  title: string;
  dub: boolean;
  commentary: boolean;
  channels?: number | undefined;
  updatedAt: number;
}

export type AudioPreferenceInput = Omit<SavedAudioPreference, "updatedAt">;

export interface AudioPreferenceStore {
  get(track: AudioTitleIdentity): SavedAudioPreference | undefined;
  set(track: AudioTitleIdentity, preference: AudioPreferenceInput): void;
}

const MAX_SAVED_TITLES = 512;

const LANGUAGE_ALIASES: Record<string, string> = {
  en: "en",
  eng: "en",
  english: "en",
  zh: "zh",
  chi: "zh",
  zho: "zh",
  cmn: "zh",
  chs: "zh",
  cht: "zh",
  yue: "zh",
  nan: "zh",
  wuu: "zh",
  chinese: "zh",
  mandarin: "zh",
  cantonese: "zh",
  ja: "ja",
  jpn: "ja",
  japanese: "ja",
  ko: "ko",
  kor: "ko",
  korean: "ko",
  fr: "fr",
  fre: "fr",
  fra: "fr",
  de: "de",
  ger: "de",
  deu: "de",
  es: "es",
  spa: "es",
  ru: "ru",
  rus: "ru",
  it: "it",
  ita: "it",
  pt: "pt",
  por: "pt",
  th: "th",
  tha: "th",
  hi: "hi",
  hin: "hi",
};

const UNKNOWN_LANGUAGE_TAGS = new Set(["", "und", "unk", "unknown", "mul", "zxx", "mis"]);

const EXPLICIT_ORIGINAL_RE = /原声|原音|\boriginal(?:\s+audio|\s+language)?\b/i;
const EXPLICIT_HARD_DUB_RE = /国配|台配|粤配|日配|韩配|俄配|法配|德配|西配|译制/;
const EXPLICIT_DUB_RE =
  /国配|台配|粤配|日配|韩配|俄配|法配|德配|西配|国语配音|普通话配音|粤语配音|台语配音|中文配音|译制|配音|\bdub(?:bed|bing)?\b/i;
const COMMENTARY_OR_AD_RE =
  /\bcommentary\b|director'?s?\s+comment|评论音轨|导演评论|导评|讲评|口述影像|\baudio\s+description\b/i;

function normalizeAudioTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 96);
}

export function isExplicitDubTitle(rawTitle: unknown): boolean {
  if (typeof rawTitle !== "string" || !rawTitle.trim()) return false;
  if (EXPLICIT_ORIGINAL_RE.test(rawTitle) && !EXPLICIT_HARD_DUB_RE.test(rawTitle)) return false;
  return EXPLICIT_DUB_RE.test(rawTitle);
}

export function isCommentaryAudioTitle(rawTitle: unknown): boolean {
  return typeof rawTitle === "string" && COMMENTARY_OR_AD_RE.test(rawTitle);
}

function inferLanguageFromTitle(rawTitle: unknown): string {
  if (typeof rawTitle !== "string" || !rawTitle.trim()) return "";
  if (/国语|普通话|国配|粤语|粤配|台语|台配|沪语|闽南语|汉语|华语|中文|\b(?:mandarin|cantonese|chinese)\b/i.test(rawTitle)) {
    return "zh";
  }
  if (/英语|英文|英配|\benglish\b/i.test(rawTitle)) return "en";
  if (/日语|日文|日配|\bjapanese\b/i.test(rawTitle)) return "ja";
  if (/韩语|韩文|韩配|\bkorean\b/i.test(rawTitle)) return "ko";
  if (/法语|法文|法配|\bfrench\b/i.test(rawTitle)) return "fr";
  if (/德语|德文|德配|\bgerman\b/i.test(rawTitle)) return "de";
  if (/西班牙语|西语|西配|\bspanish\b/i.test(rawTitle)) return "es";
  if (/俄语|俄文|俄配|\brussian\b/i.test(rawTitle)) return "ru";
  return "";
}

export function normalizeAudioLanguage(rawLang: unknown, rawTitle?: unknown): string {
  if (typeof rawLang === "string") {
    const cleaned = rawLang.trim().toLowerCase();
    const primary = cleaned.split(/[-_.\s]/)[0] ?? "";
    if (!UNKNOWN_LANGUAGE_TAGS.has(primary)) {
      const mapped = LANGUAGE_ALIASES[primary] ?? LANGUAGE_ALIASES[cleaned];
      if (mapped) return mapped;
      if (/^[a-z]{2,3}$/.test(primary)) return primary;
    }
  }
  return inferLanguageFromTitle(rawTitle);
}

interface ParsedMpvAudioTrack {
  id: number;
  normLang: string;
  normTitle: string;
  rawTitle: string;
  dub: boolean;
  original: boolean;
  commentary: boolean;
  channels: number;
  selected: boolean;
  isDefault: boolean;
}

function parseMpvAudioTracks(rawTracks: unknown): ParsedMpvAudioTrack[] {
  if (!Array.isArray(rawTracks)) return [];
  const out: ParsedMpvAudioTrack[] = [];
  for (const item of rawTracks) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    if (t.type !== "audio" || typeof t.id !== "number" || !Number.isSafeInteger(t.id) || t.id <= 0) continue;
    const rawTitle = typeof t.title === "string" ? t.title : "";
    const ch = t["demux-channel-count"];
    const channels = typeof ch === "number" && Number.isSafeInteger(ch) && ch > 0 ? ch : 0;
    const dub = isExplicitDubTitle(rawTitle);
    out.push({
      id: t.id,
      normLang: normalizeAudioLanguage(t.lang, rawTitle),
      normTitle: normalizeAudioTitle(rawTitle),
      rawTitle,
      dub,
      original: !dub && EXPLICIT_ORIGINAL_RE.test(rawTitle),
      commentary: isCommentaryAudioTitle(rawTitle),
      channels,
      selected: t.selected === true,
      isDefault: t.default === true,
    });
  }
  return out;
}

export function extractAudioPreference(rawTrack: unknown): AudioPreferenceInput | undefined {
  const [parsed] = parseMpvAudioTracks([rawTrack]);
  if (!parsed) return undefined;
  if (!parsed.normLang && !parsed.normTitle) return undefined;
  return {
    lang: parsed.normLang,
    title: parsed.normTitle,
    dub: parsed.dub,
    commentary: parsed.commentary,
    ...(parsed.channels > 0 ? { channels: parsed.channels } : {}),
  };
}

function compareBooleanRank(a: readonly boolean[], b: readonly boolean[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Resolve the target `mpv` audio track ID (`aid`) for a loaded file:
 *  1. If a per-title durable preference (or active in-window preference) exists and matches
 *     at least one track in this file, select the best matching track across ISO-639 variants
 *     (`en`/`eng`, `zh`/`chi`/`zho`/`cmn`, `ja`/`jpn`, `ko`/`kor`).
 *  2. Otherwise, if the file's default/selected track #1 is explicitly labeled as a dub
 *     (`国配`/`台配`/`粤配`/`配音`/`Dub`) and an original-language non-dub track exists,
 *     gently prefer the original-language main audio track without writing fake manual state.
 */
export function choosePreferredAudioTrack(
  rawTracks: unknown,
  saved?: AudioPreferenceInput,
  phase: "preload" | "loaded" = "loaded",
): { aid: number; selectedAid: number | undefined } | undefined {
  const tracks = parseMpvAudioTracks(rawTracks);
  if (tracks.length === 0) return undefined;
  const current = tracks.find(t => t.selected) ?? tracks.find(t => t.isDefault) ?? tracks[0]!;
  const selectedAid = tracks.find(t => t.selected)?.id;
  if (tracks.length === 1) {
    if (phase === "preload") return;
    return { aid: tracks[0]!.id, selectedAid };
  }

  if (saved && (saved.lang || saved.title)) {
    let candidates = saved.lang ? tracks.filter(t => t.normLang === saved.lang) : [];
    if (candidates.length === 0 && saved.title) {
      candidates = tracks.filter(t => t.normTitle === saved.title);
    }
    if (candidates.length > 0) {
      const sorted = [...candidates].sort((a, b) => {
        const rank = compareBooleanRank(
          [
            a.commentary === saved.commentary,
            a.dub === saved.dub,
            saved.title !== "" && a.normTitle === saved.title,
            saved.channels !== undefined && a.channels === saved.channels,
          ],
          [
            b.commentary === saved.commentary,
            b.dub === saved.dub,
            saved.title !== "" && b.normTitle === saved.title,
            saved.channels !== undefined && b.channels === saved.channels,
          ],
        );
        if (rank !== 0) return rank;
        if (a.channels !== b.channels) return b.channels - a.channels;
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.id - b.id;
      });
      return { aid: sorted[0]!.id, selectedAid };
    }
  }

  // The bundled player starts with --no-config and no --alang. mpv uses
  // system languages only for subtitles. Defer ambiguous defaults, including
  // alternate players with multiple default tracks, to actual selection.
  const explicitDefault = current.isDefault && tracks.filter(t => t.isDefault).length === 1;
  if (current.dub && (phase === "loaded" || current.selected || explicitDefault)) {
    const originals = tracks.filter(t =>
      !t.dub &&
      !t.commentary &&
      (t.original || (t.normLang !== "" && t.normLang !== current.normLang)),
    );
    if (originals.length > 0) {
      const sorted = [...originals].sort((a, b) => {
        if (a.original !== b.original) return a.original ? -1 : 1;
        if (a.channels !== b.channels) return b.channels - a.channels;
        return a.id - b.id;
      });
      return { aid: sorted[0]!.id, selectedAid };
    }
  }

  if (phase === "preload") return;
  return { aid: current.id, selectedAid };
}

export function audioTitleKey(track: AudioTitleIdentity): string | undefined {
  if (typeof track.tmdbId !== "number" || !Number.isSafeInteger(track.tmdbId) || track.tmdbId <= 0) {
    return undefined;
  }
  if (track.mediaType !== "movie" && track.mediaType !== "tv" && track.mediaType !== "anime") {
    return undefined;
  }
  return `${track.mediaType}:${track.tmdbId}`;
}

export function sanitizeAudioPartitionTag(rawPartition: string | undefined): string | undefined {
  if (!rawPartition) return undefined;
  if (rawPartition === "solo" || rawPartition === "public") return "solo";
  const stripped = rawPartition.startsWith("cinema_") ? rawPartition.slice("cinema_".length) : rawPartition;
  if (/^[a-f0-9]{32}$/.test(stripped)) return stripped;
  return undefined;
}

function partitionAudioFile(rootDir: string, tag: string): string {
  return path.join(rootDir, `audio-preferences-${tag}.json`);
}

function parseStoredMap(raw: unknown): Map<string, SavedAudioPreference> {
  const map = new Map<string, SavedAudioPreference>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  const entries = (raw as { entries?: unknown }).entries;
  const source = entries && typeof entries === "object" && !Array.isArray(entries)
    ? (entries as Record<string, unknown>)
    : (raw as Record<string, unknown>);
  for (const [key, val] of Object.entries(source)) {
    if (!/^(?:movie|tv|anime):[1-9]\d*$/.test(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const lang = typeof item.lang === "string" ? normalizeAudioLanguage(item.lang) : "";
    const title = normalizeAudioTitle(item.title);
    if (!lang && !title) continue;
    const channels = typeof item.channels === "number" && Number.isSafeInteger(item.channels) && item.channels > 0
      ? item.channels
      : undefined;
    const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) && item.updatedAt > 0
      ? item.updatedAt
      : 1;
    map.set(key, {
      lang,
      title,
      dub: item.dub === true,
      commentary: item.commentary === true,
      ...(channels !== undefined ? { channels } : {}),
      updatedAt,
    });
  }
  return map;
}

function trimAndSerialize(map: Map<string, SavedAudioPreference>): string {
  if (map.size > MAX_SAVED_TITLES) {
    const ordered = [...map.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_SAVED_TITLES);
    map.clear();
    for (const [k, v] of ordered) map.set(k, v);
  }
  return `${JSON.stringify({ v: 1, entries: Object.fromEntries(map) })}\n`;
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // preserve original write error
    }
    throw error;
  }
}

export class FileAudioPreferenceStore implements AudioPreferenceStore {
  private readonly cache = new Map<string, Map<string, SavedAudioPreference>>();

  constructor(
    private readonly rootDir: string,
    private readonly resolvePartition: () => string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  private loadPartition(tag: string): Map<string, SavedAudioPreference> {
    const cached = this.cache.get(tag);
    if (cached) return cached;
    const file = partitionAudioFile(this.rootDir, tag);
    let parsed: Map<string, SavedAudioPreference>;
    try {
      parsed = parseStoredMap(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof SyntaxError || code === "ENOENT") {
        parsed = new Map();
      } else {
        throw error;
      }
    }
    this.cache.set(tag, parsed);
    return parsed;
  }

  get(track: AudioTitleIdentity): SavedAudioPreference | undefined {
    const titleKey = audioTitleKey(track);
    const tag = sanitizeAudioPartitionTag(this.resolvePartition());
    if (!titleKey || !tag) return undefined;
    try {
      return this.loadPartition(tag).get(titleKey);
    } catch {
      return undefined;
    }
  }

  set(track: AudioTitleIdentity, preference: AudioPreferenceInput): void {
    const titleKey = audioTitleKey(track);
    const tag = sanitizeAudioPartitionTag(this.resolvePartition());
    if (!titleKey || !tag || (!preference.lang && !preference.title)) return;
    try {
      const map = this.loadPartition(tag);
      map.set(titleKey, {
        lang: normalizeAudioLanguage(preference.lang, preference.title),
        title: normalizeAudioTitle(preference.title),
        dub: preference.dub === true,
        commentary: preference.commentary === true,
        ...(preference.channels && preference.channels > 0 ? { channels: preference.channels } : {}),
        updatedAt: this.now(),
      });
      const serialized = trimAndSerialize(map);
      writeAtomic(partitionAudioFile(this.rootDir, tag), serialized);
    } catch {
      // Best-effort local preference persistence; never disrupt active playback.
    }
  }

  destroyPartition(rawPartitionId: string): void {
    const tag = sanitizeAudioPartitionTag(rawPartitionId);
    if (!tag || tag === "solo") return;
    this.cache.delete(tag);
    try {
      rmSync(partitionAudioFile(this.rootDir, tag), { force: true });
    } catch {
      // ignore missing file
    }
  }
}
