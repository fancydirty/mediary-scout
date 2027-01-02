/**
 * External subtitle & real container discovery for Virtual Emby.
 *
 * Reads the cloud drive directory containing a playable video copy via the
 * existing read-only `listTree` port (cached with singleflight + bounded TTL),
 * verifies the copy's exact `fileId` lives in that directory, infers the real
 * video container extension (never fabricating codecs/resolutions), and matches
 * sibling external subtitle files (`.srt`, `.ass`, `.ssa`, `.vtt`, `.sup`)
 * for Emby `MediaSources[].MediaStreams` delivery.
 */

import type { LocalSubtitle, PackageTreeFile } from "./domain.js";
import type { EpisodeCopyBindingSource } from "./episode-binding.js";
import { MAX_SINGLE_SUBTITLE_BYTES } from "./sync/subtitle-limits.js";

export const LOCAL_SUBTITLE_FILE_ID_PREFIX = "local:";
export const MAX_VIRTUAL_EMBY_SUBTITLE_BYTES = MAX_SINGLE_SUBTITLE_BYTES; // 20 MiB
const MAX_SUBTITLES_PER_MEDIA_SOURCE = 24;
const DEFAULT_TREE_POSITIVE_TTL_MS = 10 * 60 * 1000; // 10 min
const DEFAULT_TREE_NEGATIVE_TTL_MS = 2 * 60 * 1000; // 2 min
const DEFAULT_TREE_TIMEOUT_MS = 4_000;
const DEFAULT_TREE_MAX_ENTRIES = 256;

export type VirtualEmbySubtitleCodec = "subrip" | "ass" | "ssa" | "vtt" | "pgssub";

export interface SubtitleFormatSpec {
  codec: VirtualEmbySubtitleCodec;
  ext: "srt" | "ass" | "ssa" | "vtt" | "sup";
  isText: boolean;
  contentType: string;
}

const SUBTITLE_FORMAT_BY_EXT = new Map<string, SubtitleFormatSpec>([
  ["srt", { codec: "subrip", ext: "srt", isText: true, contentType: "text/plain; charset=utf-8" }],
  ["ass", { codec: "ass", ext: "ass", isText: true, contentType: "text/x-ssa; charset=utf-8" }],
  ["ssa", { codec: "ssa", ext: "ssa", isText: true, contentType: "text/x-ssa; charset=utf-8" }],
  ["vtt", { codec: "vtt", ext: "vtt", isText: true, contentType: "text/vtt; charset=utf-8" }],
  ["sup", { codec: "pgssub", ext: "sup", isText: false, contentType: "application/octet-stream" }],
]);

const VIDEO_CONTAINER_BY_EXT = new Map<string, string>([
  ["mkv", "mkv"],
  ["mp4", "mp4"],
  ["m4v", "mp4"],
  ["ts", "ts"],
  ["m2ts", "ts"],
  ["mov", "mov"],
  ["webm", "webm"],
  ["avi", "avi"],
  ["flv", "flv"],
  ["wmv", "wmv"],
  ["rmvb", "rmvb"],
  ["mpg", "mpeg"],
  ["mpeg", "mpeg"],
]);

const EXTRA_OR_TRAILER_SEGMENT_RE =
  /(?:^|[\s._\-[\]()])(?:trailer|teaser|sample|featurette|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of|deleted[\s._-]*scenes?|bonus|extras?|specials?|preview|promo|ncop|nced|pv\d*|cm\d*|ova\d*|oad\d*)(?:$|[\s._\-[\]()])|(?:预告片?|花絮|片花|特辑|特典|幕后|删减片段|彩蛋)/i;

const SUBTITLE_SUBDIR_NAME_RE = /^(?:subs?|subtitles?|字幕)$/i;

const MODIFIER_TAG_RE = /^(?:forced|force|default|sdh|hi|cc|hearing[-_]?impaired|track\d*|v\d+|强制)$/i;

export interface DiscoveredExternalSubtitle {
  /** Deterministic 1-based Emby MediaStream Index. */
  index: number;
  fileId: string;
  fileName: string;
  path: string;
  sizeBytes: number;
  codec: VirtualEmbySubtitleCodec;
  ext: SubtitleFormatSpec["ext"];
  isText: boolean;
  contentType: string;
  language: string;
  title: string;
  displayTitle: string;
  isDefault: boolean;
  isForced: boolean;
  isHearingImpaired: boolean;
  /** Whether this track is served from local persistent storage ("local") or cloud drive ("drive"). */
  source?: "local" | "drive";
  /** Present when `source === "local"`: points to `local_subtitles.id`. */
  localSubtitleId?: string;
}

export interface CopyDirectoryMetadata {
  /** Real container inferred strictly from the video file's extension, or null if unknown. */
  container: string | null;
  videoFileName: string | null;
  subtitles: DiscoveredExternalSubtitle[];
}

function baseNameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function parentDirOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(0, idx) : "";
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot >= fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

function stripExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

export function inferVideoContainerFromPath(filePath: string | undefined): string | null {
  if (!filePath) return null;
  const ext = extensionOf(baseNameOf(filePath));
  return ext ? (VIDEO_CONTAINER_BY_EXT.get(ext) ?? null) : null;
}

export function getSubtitleFormatSpec(fileNameOrExt: string): SubtitleFormatSpec | null {
  const normalized = fileNameOrExt.includes(".")
    ? extensionOf(baseNameOf(fileNameOrExt))
    : fileNameOrExt.toLowerCase();
  return SUBTITLE_FORMAT_BY_EXT.get(normalized) ?? null;
}

export function isExtraOrTrailerPath(filePath: string): boolean {
  const segments = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const raw = i === segments.length - 1 ? stripExtension(segments[i]!) : segments[i]!;
    if (EXTRA_OR_TRAILER_SEGMENT_RE.test(raw)) {
      return true;
    }
  }
  return false;
}

/** True when `entryParent` is either the video's exact directory OR an immediate
 *  dedicated subtitle subfolder (`Subs` / `Subtitles` / `字幕`) beneath it. */
export function isSiblingOrSubtitleSubdir(entryParent: string, videoParent: string): boolean {
  if (entryParent === videoParent) return true;
  const prefix = videoParent ? `${videoParent}/` : "";
  if (prefix && !entryParent.startsWith(prefix)) return false;
  const remainder = entryParent.slice(prefix.length);
  if (!remainder || remainder.includes("/")) return false;
  return SUBTITLE_SUBDIR_NAME_RE.test(remainder);
}

interface ParsedSubtitleLang {
  language: string;
  title: string;
  rank: number;
  isForced: boolean;
  isHearingImpaired: boolean;
}

type LangMatch = { language: string; title: string; rank: number };

function normalizeRegionTags(text: string): string {
  return text
    .replace(/(^|[\s._\-[\]()&+/])(?:en|eng)[-_](?:gb|uk|us|au|ca|nz|ie)(?=$|[\s._\-[\]()&+/])/gi, "$1eng")
    .replace(/(^|[\s._\-[\]()&+/])(?:zh|chi|zho)[-_](?:hans|cn|sg)(?=$|[\s._\-[\]()&+/])/gi, "$1zh_hans")
    .replace(/(^|[\s._\-[\]()&+/])(?:zh|chi|zho)[-_](?:hant|tw|hk|mo)(?=$|[\s._\-[\]()&+/])/gi, "$1zh_hant")
    .replace(/(^|[\s._\-[\]()&+/])(?:ja|jpn)[-_]jp(?=$|[\s._\-[\]()&+/])/gi, "$1jpn")
    .replace(/(^|[\s._\-[\]()&+/])(?:ko|kor)[-_]kr(?=$|[\s._\-[\]()&+/])/gi, "$1kor");
}

function matchTagZoneLanguage(zone: string, mode: "any" | "bilingual" = "any"): LangMatch | null {
  const norm = normalizeRegionTags(zone).trim();
  if (!norm) return null;
  const token = (pattern: string) =>
    new RegExp(`(?:^|[\\s._\\-[\\]()&+/])${pattern}(?:$|[\\s._\\-[\\]()&+/])`, "i");
  const has = (re: RegExp) => re.test(norm);

  if (
    /简英|英简|chs[\s._&+-]*eng?|eng?[\s._&+-]*chs|sc[\s._&+-]*en|en[\s._&+-]*sc|zh_hans[\s._&+-]*eng?/i.test(
      norm,
    ) ||
    (has(token("(?:chs|zh_hans|sc|gb)")) && has(token("(?:eng|en)")))
  ) {
    return { language: "chi", title: "简英双语", rank: 0 };
  }
  if (
    /简日|日简|jpsc|scjp|chs[\s._&+-]*jpn?|jpn?[\s._&+-]*chs|sc[\s._&+-]*jp|jp[\s._&+-]*sc/i.test(norm) ||
    (has(token("(?:chs|zh_hans|sc|gb)")) && has(token("(?:jpn|ja|jp)")))
  ) {
    return { language: "chi", title: "简日双语", rank: 1 };
  }
  if (/中英|英中|双语|雙語|bilingual/i.test(norm) || /^(?:zh\.eng?|eng?\.zh)$/i.test(norm)) {
    return { language: "chi", title: "中英双语", rank: 2 };
  }
  if (
    /繁英|英繁|cht[\s._&+-]*eng?|eng?[\s._&+-]*cht|tc[\s._&+-]*en|en[\s._&+-]*tc|zh_hant[\s._&+-]*eng?/i.test(
      norm,
    ) ||
    (has(token("(?:cht|zh_hant|tc|big5)")) && has(token("(?:eng|en)")))
  ) {
    return { language: "chi", title: "繁英双语", rank: 4 };
  }
  if (
    /繁日|日繁|jptc|tcjp|cht[\s._&+-]*jpn?|jpn?[\s._&+-]*cht|tc[\s._&+-]*jp|jp[\s._&+-]*tc/i.test(norm) ||
    (has(token("(?:cht|zh_hant|tc|big5)")) && has(token("(?:jpn|ja|jp)")))
  ) {
    return { language: "chi", title: "繁日双语", rank: 5 };
  }
  if (mode === "bilingual") return null;
  if (/简中|简体|中文简体|zh_hans/i.test(norm) || has(token("(?:chs|sc|gb)"))) {
    return { language: "chi", title: "简体中文", rank: 3 };
  }
  if (/繁中|繁体|繁體|中文繁体|中文繁體|zh_hant|big5/i.test(norm) || has(token("(?:cht|tc|tw|hk)"))) {
    return { language: "chi", title: "繁体中文", rank: 6 };
  }
  if (/中文|中字|国语|國語|汉语|漢語|chinese/i.test(norm) || has(token("(?:zh|chi|zho|cn)"))) {
    return { language: "chi", title: "中文", rank: 7 };
  }
  if (/英文|英语|english/i.test(norm) || has(token("(?:eng|en)"))) {
    return { language: "eng", title: "English", rank: 10 };
  }
  if (/日文|日语|日語|japanese/i.test(norm) || has(token("(?:jpn|ja|jp)"))) {
    return { language: "jpn", title: "日本語", rank: 11 };
  }
  if (/韩文|韩语|韓語|korean/i.test(norm) || has(token("(?:kor|ko|kr)"))) {
    return { language: "kor", title: "한국어", rank: 12 };
  }
  if (has(token("(?:fre|fra|fr|french)"))) {
    return { language: "fre", title: "Français", rank: 13 };
  }
  if (has(token("(?:ger|deu|de|german)"))) {
    return { language: "ger", title: "Deutsch", rank: 14 };
  }
  if (has(token("(?:spa|es|spanish)"))) {
    return { language: "spa", title: "Español", rank: 15 };
  }
  if (has(token("(?:rus|ru|russian)"))) {
    return { language: "rus", title: "Русский", rank: 16 };
  }
  if (has(token("(?:ita|it|italian)"))) {
    return { language: "ita", title: "Italiano", rank: 17 };
  }
  if (has(token("(?:dut|nld|nl|dutch)"))) {
    return { language: "dut", title: "Nederlands", rank: 18 };
  }
  if (has(token("(?:pol|pl|polish)"))) {
    return { language: "pol", title: "Polski", rank: 19 };
  }
  if (has(token("(?:por|pt|portuguese)"))) {
    return { language: "por", title: "Português", rank: 20 };
  }
  return null;
}

/**
 * Extract trailing & bracketed language/script hints from a subtitle filename
 * right-to-left so explicit final tags (e.g. `The.English.Patient.fr.srt`, `Subs/en.srt`,
 * `Movie.en-GB.srt`, `Movie.en.SDH.srt`) always win over title words.
 */
export function parseSubtitleMetadata(fileName: string): ParsedSubtitleLang {
  const stem = stripExtension(baseNameOf(fileName)).trim();
  const lower = stem.toLowerCase();
  const isForced = /(?:^|[\s._\-[\]()])(?:forced|force|强制)(?:$|[\s._\-[\]()])/i.test(lower);
  const isHearingImpaired = /(?:^|[\s._\-[\]()])(?:sdh|cc|hearing[-_]?impaired)(?:$|[\s._\-[\]()])/i.test(lower);

  const finish = (match: LangMatch | null): ParsedSubtitleLang =>
    match
      ? { ...match, isForced, isHearingImpaired }
      : { language: "und", title: "外挂字幕", rank: 21, isForced, isHearingImpaired };

  // 1. Standalone language-only stem (e.g. `Subs/en.srt`, `Subs/zh-Hans.ass`, `Subs/chs.srt`)
  const dotParts = lower.split(".").filter((p) => p.length > 0);
  if (dotParts.length === 1 && !/[\s[\]()]/.test(lower)) {
    const whole = matchTagZoneLanguage(lower);
    if (whole) return finish(whole);
  }

  // 2. Trailing dot-separated tags walked right-to-left (skipping modifier tags like `.forced`/`.sdh`).
  //    We inspect ONLY the consecutive language/modifier suffix at the end of the filename so
  //    title words like `The.English.Patient.fr.srt` never override `.fr`.
  if (dotParts.length > 1) {
    let rightmost: { token: string; match: LangMatch } | undefined;
    for (let i = dotParts.length - 1; i >= 1; i -= 1) {
      const seg = dotParts[i]!;
      if (MODIFIER_TAG_RE.test(seg)) continue;
      const match = matchTagZoneLanguage(seg);
      if (!match) break;
      if (rightmost) {
        // A title word like "It" can look like a language. Only a bilingual pair overrides the suffix.
        const bilingual = matchTagZoneLanguage(`${seg}.${rightmost.token}`, "bilingual");
        return finish(bilingual ?? rightmost.match);
      }
      rightmost = { token: seg, match };
    }
    if (rightmost) return finish(rightmost.match);
  }

  // 3. Trailing `_tag` / `-tag` right before extension (e.g. `Movie_chs.srt`, `Movie-en-GB.srt`)
  const lastDotSegment = dotParts[dotParts.length - 1] ?? lower;
  const sepMatch = /(?:[_-])((?:[a-z]{2,4}[-_][a-z]{2,4})|[a-z0-9&+]{2,12})$/i.exec(lastDotSegment);
  if (sepMatch?.[1] && !MODIFIER_TAG_RE.test(sepMatch[1])) {
    const matched = matchTagZoneLanguage(sepMatch[1]);
    if (matched) return finish(matched);
  }

  // 4. Bracketed tags walked right-to-left (e.g. `[Nekomoe][Show][01][CHS]`, `(简日)`)
  const brackets = [...lower.matchAll(/[\[({（【]([^\]})）】]{1,24})[\]})）】]/g)].map((m) => m[1]!.trim());
  for (let i = brackets.length - 1; i >= 0; i -= 1) {
    const matched = matchTagZoneLanguage(brackets[i]!);
    if (matched) return finish(matched);
  }

  // 5. Full-stem fallback for unambiguous CJK/fansub descriptors (never matching
  //    bare English/foreign words like "English" or "French" that appear in film titles).
  const normLower = normalizeRegionTags(lower);
  if (/简英|英简|chs[\s._&+-]*eng?|eng?[\s._&+-]*chs|zh_hans[\s._&+-]*eng?/i.test(normLower)) {
    return finish({ language: "chi", title: "简英双语", rank: 0 });
  }
  if (/简日|日简|jpsc|scjp|chs[\s._&+-]*jpn?|jpn?[\s._&+-]*chs/i.test(normLower)) {
    return finish({ language: "chi", title: "简日双语", rank: 1 });
  }
  if (/中英|英中|双语|雙語/i.test(normLower)) {
    return finish({ language: "chi", title: "中英双语", rank: 2 });
  }
  if (/繁英|英繁|cht[\s._&+-]*eng?|eng?[\s._&+-]*cht|zh_hant[\s._&+-]*eng?/i.test(normLower)) {
    return finish({ language: "chi", title: "繁英双语", rank: 4 });
  }
  if (/繁日|日繁|jptc|tcjp|cht[\s._&+-]*jpn?|jpn?[\s._&+-]*cht/i.test(normLower)) {
    return finish({ language: "chi", title: "繁日双语", rank: 5 });
  }
  if (/简中|简体|中文简体|zh_hans/i.test(normLower)) {
    return finish({ language: "chi", title: "简体中文", rank: 3 });
  }
  if (/繁中|繁体|繁體|中文繁体|中文繁體|zh_hant/i.test(normLower)) {
    return finish({ language: "chi", title: "繁体中文", rank: 6 });
  }
  if (/中字|中文字幕|中文/i.test(normLower)) {
    return finish({ language: "chi", title: "中文", rank: 7 });
  }
  if (/英文字幕|英字/i.test(normLower)) {
    return finish({ language: "eng", title: "English", rank: 10 });
  }
  if (/日文字幕|日字/i.test(normLower)) {
    return finish({ language: "jpn", title: "日本語", rank: 11 });
  }
  if (/韩文字幕|韩字/i.test(normLower)) {
    return finish({ language: "kor", title: "한국어", rank: 12 });
  }

  return finish(null);
}

/** Match `subFileName` against `videoFileName` stem and return the unmatched suffix
 *  (or null if the stem does not match). Checking the suffix lets us reject
 *  `Movie.trailer.en.srt` next to `Movie.mkv` while still allowing a film literally
 *  titled `The Special.mkv` + `The Special.zh-Hans.srt`. */
export function videoStemMatchSuffix(subFileName: string, videoFileName: string): string | null {
  const videoStem = stripExtension(baseNameOf(videoFileName)).trim().toLowerCase();
  const subStem = stripExtension(baseNameOf(subFileName)).trim().toLowerCase();
  if (!videoStem || !subStem) return null;
  if (subStem === videoStem) return "";
  if (!subStem.startsWith(videoStem)) return null;
  const nextChar = subStem[videoStem.length] ?? "";
  if (
    nextChar === "." ||
    nextChar === "_" ||
    nextChar === "-" ||
    nextChar === " " ||
    nextChar === "[" ||
    nextChar === "("
  ) {
    return subStem.slice(videoStem.length);
  }
  return null;
}

const TRAILING_LANG_SUFFIX_RE =
  /(?:[._-](?:zh[-_]?hans|zh[-_]?hant|zh[-_]?cn|zh[-_]?tw|zh[-_]?hk|chs|cht|chi|zho|zh|sc|tc|gb|big5|eng|en(?:[-_](?:us|gb|uk))?|jpn|ja|jp|kor|ko|forced|default|sdh|hi|cc|track\d*))+$/i;

export function explicitSeasonEpisodeCode(fileName: string | undefined, seasonNumber: number): string | null {
  if (!fileName) return null;
  const match = /(?:^|[^A-Za-z0-9])S(\d{1,2})E(\d{1,4})(?=$|[^A-Za-z0-9])/i.exec(baseNameOf(fileName));
  if (!match || Number(match[1]) !== seasonNumber || Number(match[2]) <= 0) return null;
  return `S${String(seasonNumber).padStart(2, "0")}E${String(Number(match[2])).padStart(2, "0")}`;
}

export function inferSubtitleEpisodeCode(fileName: string, seasonNumber: number): string | null {
  const stem = stripExtension(baseNameOf(fileName));
  const direct = explicitSeasonEpisodeCode(fileName, seasonNumber);
  if (direct) return direct;
  const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}`;
  // Anime fansub fallback when the title itself contains a number (e.g. "[Sub][86 - Eighty Six][01][1080p].ass"):
  // match a standalone bracketed episode number `[01]` / `[01v2]` / `【01】` or ` - 01 `.
  const bracketNums: number[] = [];
  for (const m of stem.matchAll(/[\[【]\s*0*(\d{1,3})(?:v\d)?\s*[\]】]/gi)) {
    const n = Number(m[1]);
    if (n > 0 && n !== 480 && n !== 720) {
      bracketNums.push(n);
    }
  }
  if (bracketNums.length === 1) {
    return `${seasonPrefix}E${String(bracketNums[0]!).padStart(2, "0")}`;
  }
  const dashNums: number[] = [];
  for (const m of stem.matchAll(/\s-\s0*(\d{1,3})(?:v\d)?(?=$|[\s.[\](（【])/gi)) {
    const n = Number(m[1]);
    if (n > 0 && n !== 480 && n !== 720) {
      dashNums.push(n);
    }
  }
  if (dashNums.length === 1) {
    return `${seasonPrefix}E${String(dashNums[0]!).padStart(2, "0")}`;
  }
  return null;
}

/**
 * Discover real container + matching external subtitle tracks from a cloud drive
 * directory listing. Strictly requires `videoFileId` to exist inside `tree` so
 * mismatched/cross-drive directory IDs can never leak unrelated files.
 */
export function discoverCopyDirectoryMetadata(input: {
  tree: readonly PackageTreeFile[];
  videoFileId: string;
  kind: "movie" | "episode";
  seasonNumber?: number;
  episodeCode?: string;
  boundSubtitleFileIds?: readonly string[];
  bindingSource?: EpisodeCopyBindingSource | null;
}): CopyDirectoryMetadata {
  const videoFile = input.tree.find((f) => f.providerFileId === input.videoFileId);
  if (!videoFile) {
    return { container: null, videoFileName: null, subtitles: [] };
  }

  const videoFileName = baseNameOf(videoFile.path);
  const videoStemLen = stripExtension(videoFileName).trim().length;
  const videoParent = parentDirOf(videoFile.path);
  const container = inferVideoContainerFromPath(videoFileName);

  // Collect ALL sibling video filenames in `videoParent` conservatively (including
  // ambiguous titles such as `The Special.mkv`) so:
  //  1. Multi-video movie folders require an explicit stem match (never attaching unrelated subtitles).
  //  2. Prefix collisions (`Alien.mkv` vs `Alien Covenant.mkv`, or `Show.S01E01.mkv` vs
  //     `Show.S01E01.DirectorsCut.mkv`) resolve strictly to the longer matching sibling stem.
  const siblingVideoNames: string[] = [];
  for (const entry of input.tree) {
    if (!entry.providerFileId || entry.providerFileId === input.videoFileId) continue;
    if (parentDirOf(entry.path) !== videoParent) continue;
    if (!inferVideoContainerFromPath(entry.path)) continue;
    siblingVideoNames.push(baseNameOf(entry.path));
  }
  const hasSiblingVideos = input.kind === "movie" && siblingVideoNames.length > 0;

  interface RawCandidate {
    file: PackageTreeFile;
    fileName: string;
    spec: SubtitleFormatSpec;
    lang: ParsedSubtitleLang;
    matchRank: number;
  }

  const seenIds = new Set<string>();
  const matched: RawCandidate[] = [];

  for (const entry of input.tree) {
    if (!entry.providerFileId || entry.providerFileId === input.videoFileId) continue;
    if (seenIds.has(entry.providerFileId)) continue;
    const entryParent = parentDirOf(entry.path);
    if (!isSiblingOrSubtitleSubdir(entryParent, videoParent)) continue;
    const fileName = baseNameOf(entry.path);
    const ext = extensionOf(fileName);
    const spec = ext ? getSubtitleFormatSpec(ext) : null;
    if (!spec) continue;
    if (Number.isFinite(entry.sizeBytes) && entry.sizeBytes > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
      continue;
    }
    const isBound = input.boundSubtitleFileIds?.includes(entry.providerFileId) === true;
    if (isBound) {
      seenIds.add(entry.providerFileId);
      matched.push({ file: entry, fileName, spec, lang: parseSubtitleMetadata(fileName), matchRank: -1 });
      continue;
    }

    const stemSuffix = videoStemMatchSuffix(fileName, videoFileName);
    const stemMatched = stemSuffix !== null;

    // If ANY sibling video in the same folder explicitly owns this subtitle by stem
    // (either when this video doesn't stem-match, OR when a sibling has a strictly longer
    // stem match like `Alien Covenant.mkv` / `Show.S01E01.DirectorsCut.mkv`), reject it
    // outright rather than falling through to episode-code or single-movie fallback.
    const claimedBySibling = siblingVideoNames.some((siblingName) => {
      if (videoStemMatchSuffix(fileName, siblingName) === null) return false;
      if (!stemMatched) return true;
      return stripExtension(siblingName).trim().length > videoStemLen;
    });
    if (claimedBySibling) continue;

    if (stemMatched) {
      // Even when the video stem matches as a prefix, reject extra/trailer markers in the
      // trailing suffix (e.g. `Movie.trailer.en.srt` next to `Movie.mkv`).
      if (stemSuffix && EXTRA_OR_TRAILER_SEGMENT_RE.test(stemSuffix)) {
        continue;
      }
    } else if (isExtraOrTrailerPath(entry.path)) {
      continue;
    }

    let matchRank: number | null = null;
    if (stemMatched) {
      matchRank = 0;
    } else if (input.kind === "movie") {
      if (!hasSiblingVideos) {
        matchRank = 1;
      }
    } else if (input.seasonNumber !== undefined && input.episodeCode && input.bindingSource !== "agent" && input.bindingSource !== "directory_mapper") {
      const subEpCode = inferSubtitleEpisodeCode(fileName, input.seasonNumber);
      if (subEpCode === input.episodeCode) {
        matchRank = 1;
      }
    }

    if (matchRank === null) continue;
    seenIds.add(entry.providerFileId);
    matched.push({
      file: entry,
      fileName,
      spec,
      lang: parseSubtitleMetadata(fileName),
      matchRank,
    });
  }

  matched.sort((a, b) => {
    if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
    if (a.lang.rank !== b.lang.rank) return a.lang.rank - b.lang.rank;
    const textA = a.spec.isText ? 0 : 1;
    const textB = b.spec.isText ? 0 : 1;
    if (textA !== textB) return textA - textB;
    const nameCmp = a.fileName.localeCompare(b.fileName);
    if (nameCmp !== 0) return nameCmp;
    return a.file.providerFileId.localeCompare(b.file.providerFileId);
  });

  const capped = matched.slice(0, MAX_SUBTITLES_PER_MEDIA_SOURCE);
  const subtitles = finalizeSubtitleTracks(
    capped.map((c) => ({
      fileId: c.file.providerFileId,
      fileName: c.fileName,
      path: c.file.path,
      sizeBytes: Number.isFinite(c.file.sizeBytes) && c.file.sizeBytes > 0 ? c.file.sizeBytes : 0,
      codec: c.spec.codec,
      ext: c.spec.ext,
      isText: c.spec.isText,
      contentType: c.spec.contentType,
      language: c.lang.language,
      title: c.lang.title,
      isForced: c.lang.isForced,
      isHearingImpaired: c.lang.isHearingImpaired,
      source: "drive" as const,
    })),
  );

  return { container, videoFileName, subtitles };
}

interface UnfinalizedSubtitleTrack {
  fileId: string;
  fileName: string;
  path: string;
  sizeBytes: number;
  codec: VirtualEmbySubtitleCodec;
  ext: SubtitleFormatSpec["ext"];
  isText: boolean;
  contentType: string;
  language: string;
  title: string;
  isForced: boolean;
  isHearingImpaired: boolean;
  source: "local" | "drive";
  localSubtitleId?: string;
}

/** Shared finalization for both drive-only discovery and local+drive merges:
 *  caps at `MAX_SUBTITLES_PER_MEDIA_SOURCE`, disambiguates duplicate DisplayTitles
 *  (`#1`, `#2`), assigns contiguous 1-based Emby stream indices, and marks at most
 *  one default track. */
function finalizeSubtitleTracks(
  sortedTracks: readonly UnfinalizedSubtitleTrack[],
  preferredLocalSubtitleId?: string,
): DiscoveredExternalSubtitle[] {
  const capped = sortedTracks.slice(0, MAX_SUBTITLES_PER_MEDIA_SOURCE);
  const baseLabels = capped.map((c) => {
    const extUpper = c.ext.toUpperCase();
    const forcedSuffix = c.isForced ? " · 强制" : "";
    return `${c.title}${forcedSuffix} (${extUpper})`;
  });
  const labelTotals = new Map<string, number>();
  for (const label of baseLabels) {
    labelTotals.set(label, (labelTotals.get(label) ?? 0) + 1);
  }
  const labelSeen = new Map<string, number>();
  const hasExplicitDefault = Boolean(
    preferredLocalSubtitleId &&
      capped.some((c) => c.source === "local" && c.localSubtitleId === preferredLocalSubtitleId),
  );

  return capped.map((c, idx) => {
    const baseLabel = baseLabels[idx]!;
    const count = (labelSeen.get(baseLabel) ?? 0) + 1;
    labelSeen.set(baseLabel, count);
    const displayTitle =
      (labelTotals.get(baseLabel) ?? 0) > 1 ? `${baseLabel} #${count}` : baseLabel;
    const isDefault = hasExplicitDefault
      ? c.source === "local" && c.localSubtitleId === preferredLocalSubtitleId
      : idx === 0 && (c.language === "chi" || (capped.length === 1 && c.isText));
    return {
      index: idx + 1,
      fileId: c.fileId,
      fileName: c.fileName,
      path: c.path,
      sizeBytes: c.sizeBytes,
      codec: c.codec,
      ext: c.ext,
      isText: c.isText,
      contentType: c.contentType,
      language: c.language,
      title: c.title,
      displayTitle,
      isDefault,
      isForced: c.isForced,
      isHearingImpaired: c.isHearingImpaired,
      source: c.source,
      ...(c.localSubtitleId ? { localSubtitleId: c.localSubtitleId } : {}),
    };
  });
}

function rankForSubtitleLabel(language: string, title: string, fileName: string): number {
  const parsed = parseSubtitleMetadata(fileName);
  if (parsed.language === language && parsed.title === title) {
    return parsed.rank;
  }
  if (language === "chi") {
    if (title.includes("简英")) return 0;
    if (title.includes("简日")) return 1;
    if (title.includes("双语") || title.includes("雙語")) return 2;
    if (title.includes("简体")) return 3;
    if (title.includes("繁英")) return 4;
    if (title.includes("繁日")) return 5;
    if (title.includes("繁体")) return 6;
    return 7;
  }
  if (language === "eng") return 10;
  if (language === "jpn") return 11;
  if (language === "kor") return 12;
  return parsed.rank;
}

/**
 * Merge locally-stored persistent-volume subtitles with cloud-drive sibling
 * subtitles into one deterministically indexed Emby `MediaStreams` subtitle list.
 *
 * When `localSubtitles` is empty, returns `driveSubtitles` unchanged so drive-only
 * ordering and indices stay 100% deterministic. When both exist, ranks Chinese/text
 * tracks first (breaking ties in favor of 0ms local disk tracks over drive proxies),
 * deduplicates duplicate display titles (`#1`, `#2`), and assigns contiguous 1-based
 * Emby stream indices.
 */
export function mergeExternalSubtitles(input: {
  localSubtitles: readonly LocalSubtitle[];
  driveSubtitles: readonly DiscoveredExternalSubtitle[];
  preferredLocalSubtitleId?: string;
}): DiscoveredExternalSubtitle[] {
  if (input.localSubtitles.length === 0) {
    return [...input.driveSubtitles];
  }

  interface MergeItem {
    rank: number;
    isText: boolean;
    isLocal: boolean;
    fileName: string;
    fileId: string;
    path: string;
    sizeBytes: number;
    codec: VirtualEmbySubtitleCodec;
    ext: SubtitleFormatSpec["ext"];
    contentType: string;
    language: string;
    title: string;
    isForced: boolean;
    isHearingImpaired: boolean;
    localSubtitleId?: string;
  }

  const items: MergeItem[] = [];
  for (const sub of input.localSubtitles) {
    const spec = getSubtitleFormatSpec(sub.ext);
    if (!spec) continue;
    items.push({
      rank: rankForSubtitleLabel(sub.language, sub.title, sub.fileName),
      isText: spec.isText,
      isLocal: true,
      fileName: sub.fileName,
      fileId: `${LOCAL_SUBTITLE_FILE_ID_PREFIX}${sub.id}`,
      path: sub.fileName,
      sizeBytes: Number.isFinite(sub.sizeBytes) && sub.sizeBytes > 0 ? sub.sizeBytes : 0,
      codec: spec.codec,
      ext: spec.ext,
      contentType: spec.contentType,
      language: sub.language,
      title: sub.title,
      isForced: sub.isForced,
      isHearingImpaired: sub.isHearingImpaired,
      localSubtitleId: sub.id,
    });
  }
  for (const sub of input.driveSubtitles) {
    items.push({
      rank: rankForSubtitleLabel(sub.language, sub.title, sub.fileName),
      isText: sub.isText,
      isLocal: false,
      fileName: sub.fileName,
      fileId: sub.fileId,
      path: sub.path,
      sizeBytes: sub.sizeBytes,
      codec: sub.codec,
      ext: sub.ext,
      contentType: sub.contentType,
      language: sub.language,
      title: sub.title,
      isForced: sub.isForced,
      isHearingImpaired: sub.isHearingImpaired,
    });
  }

  items.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const textA = a.isText ? 0 : 1;
    const textB = b.isText ? 0 : 1;
    if (textA !== textB) return textA - textB;
    const localA = a.isLocal ? 0 : 1;
    const localB = b.isLocal ? 0 : 1;
    if (localA !== localB) return localA - localB;
    const nameCmp = a.fileName.localeCompare(b.fileName);
    if (nameCmp !== 0) return nameCmp;
    return a.fileId.localeCompare(b.fileId);
  });

  return finalizeSubtitleTracks(
    items.map((c) => ({
      fileId: c.fileId,
      fileName: c.fileName,
      path: c.path,
      sizeBytes: c.sizeBytes,
      codec: c.codec,
      ext: c.ext,
      isText: c.isText,
      contentType: c.contentType,
      language: c.language,
      title: c.title,
      isForced: c.isForced,
      isHearingImpaired: c.isHearingImpaired,
      source: c.isLocal ? ("local" as const) : ("drive" as const),
      ...(c.localSubtitleId ? { localSubtitleId: c.localSubtitleId } : {}),
    })),
    input.preferredLocalSubtitleId,
  );
}

// ── Singleflight Bounded Directory Tree Cache ────────────────────────────────

interface CachedTreeEntry {
  files: PackageTreeFile[] | null;
  expiresAtMs: number;
}

export class DriveDirectoryTreeCache {
  private readonly entries = new Map<string, CachedTreeEntry>();
  /** Active in-flight loader promises stay deduplicated until they settle or hit
   *  `inFlightTimeoutMs` (which aborts the loader signal and writes a negative cache
   *  entry), while `activeLoaderCount` tracks truly unsettled promises against
   *  `maxInFlight` so non-abortable hangs can never exceed the concurrency ceiling. */
  private readonly inFlight = new Map<string, { promise: Promise<PackageTreeFile[] | null>; abort: AbortController }>();
  private activeLoaderCount = 0;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly timeoutMs: number;
  private readonly inFlightTimeoutMs: number;
  private readonly maxEntries: number;
  private readonly maxInFlight: number;
  private readonly now: () => number;

  constructor(options?: {
    positiveTtlMs?: number;
    negativeTtlMs?: number;
    timeoutMs?: number;
    inFlightTimeoutMs?: number;
    maxEntries?: number;
    maxInFlight?: number;
    now?: () => number;
  }) {
    const clampPositiveInt = (value: number | undefined, fallback: number): number => {
      if (value === undefined || !Number.isFinite(value)) return fallback;
      return Math.max(1, Math.floor(value));
    };
    this.positiveTtlMs = clampPositiveInt(options?.positiveTtlMs, DEFAULT_TREE_POSITIVE_TTL_MS);
    this.negativeTtlMs = clampPositiveInt(options?.negativeTtlMs, DEFAULT_TREE_NEGATIVE_TTL_MS);
    this.timeoutMs = clampPositiveInt(options?.timeoutMs, DEFAULT_TREE_TIMEOUT_MS);
    this.inFlightTimeoutMs = Math.max(
      this.timeoutMs,
      clampPositiveInt(options?.inFlightTimeoutMs, Math.max(this.timeoutMs * 4, 30_000)),
    );
    this.maxEntries = clampPositiveInt(options?.maxEntries, DEFAULT_TREE_MAX_ENTRIES);
    this.maxInFlight = clampPositiveInt(options?.maxInFlight, Math.min(64, this.maxEntries));
    this.now = options?.now ?? (() => Date.now());
  }

  private cacheKey(storageId: string, directoryId: string): string {
    return `${storageId}::${directoryId}`;
  }

  /** Non-mutating lookup for an unexpired cached entry (positive or negative). */
  peek(storageId: string, directoryId: string): { hit: true; files: PackageTreeFile[] | null } | { hit: false } {
    const key = this.cacheKey(storageId, directoryId);
    const cached = this.entries.get(key);
    if (!cached) return { hit: false };
    if (cached.expiresAtMs <= this.now()) {
      this.entries.delete(key);
      return { hit: false };
    }
    return { hit: true, files: cached.files };
  }

  hasInFlight(storageId: string, directoryId: string): boolean {
    return this.inFlight.has(this.cacheKey(storageId, directoryId));
  }

  private store(key: string, files: PackageTreeFile[] | null): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    const ttl = files !== null ? this.positiveTtlMs : this.negativeTtlMs;
    this.entries.set(key, { files, expiresAtMs: this.now() + ttl });
  }

  invalidateDirectory(storageId: string, directoryId: string): void {
    const key = this.cacheKey(storageId, directoryId);
    this.entries.delete(key);
    const active = this.inFlight.get(key);
    if (active) {
      active.abort.abort(new Error("Directory cache entry invalidated"));
      this.inFlight.delete(key);
    }
  }

  clear(): void {
    for (const active of this.inFlight.values()) {
      active.abort.abort(new Error("Directory cache cleared"));
    }
    this.entries.clear();
    this.inFlight.clear();
  }

  /**
   * Resolve a directory tree through the singleflight TTL cache.
   * Never throws: on upstream errors or timeout, returns `null` so video playback
   * proceeds unaffected without external subtitle tracks.
   */
  async getOrList(
    storageId: string,
    directoryId: string,
    loader: (signal: AbortSignal) => Promise<PackageTreeFile[]>,
    signal?: AbortSignal,
    waitMs = this.timeoutMs,
  ): Promise<PackageTreeFile[] | null> {
    if (!directoryId.trim()) return null;
    if (signal?.aborted) return null;

    const key = this.cacheKey(storageId, directoryId);
    const nowMs = this.now();
    const cached = this.entries.get(key);
    if (cached) {
      if (cached.expiresAtMs > nowMs) {
        // Refresh insertion order (LRU).
        this.entries.delete(key);
        this.entries.set(key, cached);
        return cached.files;
      }
      this.entries.delete(key);
    }

    let shared = this.inFlight.get(key)?.promise;
    if (!shared) {
      if (this.inFlight.size >= this.maxInFlight || this.activeLoaderCount >= this.maxInFlight) {
        return null;
      }
      const loaderAbort = new AbortController();
      const entry: { promise: Promise<PackageTreeFile[] | null>; abort: AbortController } = {
        promise: Promise.resolve(null),
        abort: loaderAbort,
      };
      this.activeLoaderCount += 1;
      const loadPromise = Promise.resolve()
        .then(() => loader(loaderAbort.signal))
        .finally(() => {
          this.activeLoaderCount = Math.max(0, this.activeLoaderCount - 1);
        });
      loadPromise.catch(() => undefined);

      entry.promise = (async (): Promise<PackageTreeFile[] | null> => {
        let hardTimer: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;
        try {
          const files = await Promise.race([
            loadPromise,
            new Promise<null>((resolve) => {
              hardTimer = setTimeout(() => {
                timedOut = true;
                loaderAbort.abort(new Error("Directory listing timed out"));
                resolve(null);
              }, this.inFlightTimeoutMs);
            }),
          ]);
          // If invalidated/cleared while in flight, neither store nor return stale results.
          if (loaderAbort.signal.aborted && !timedOut) {
            return null;
          }
          this.store(key, files);
          return files;
        } catch {
          if (!loaderAbort.signal.aborted || timedOut) {
            this.store(key, null);
          }
          return null;
        } finally {
          if (hardTimer !== null) clearTimeout(hardTimer);
          if (this.inFlight.get(key) === entry) {
            this.inFlight.delete(key);
          }
        }
      })();
      this.inFlight.set(key, entry);
      shared = entry.promise;
    }

    return new Promise<PackageTreeFile[] | null>((resolve) => {
      let settled = false;
      const finish = (value: PackageTreeFile[] | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve(value);
      };
      const onAbort = () => finish(null);
      // Only this caller's wait changes. The shared loader retains its hard deadline.
      const timer = setTimeout(() => finish(null), Math.min(waitMs, this.inFlightTimeoutMs));
      if (signal) {
        if (signal.aborted) {
          finish(null);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      shared.then(
        (result) => finish(result),
        () => finish(null),
      );
    });
  }
}
