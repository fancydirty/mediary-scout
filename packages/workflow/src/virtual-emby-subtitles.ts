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

import type { PackageTreeFile } from "./domain.js";
import { inferSeasonFileEpisodeCode } from "./runner-v2.js";

export const MAX_VIRTUAL_EMBY_SUBTITLE_BYTES = 20 * 1024 * 1024; // 20 MiB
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
]);

const EXTRA_OR_TRAILER_SEGMENT_RE =
  /(?:^|[\s._\-[\]()])(?:trailer|teaser|sample|featurette|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of|deleted[\s._-]*scenes?|bonus|extras?|specials?|preview|promo|ncop|nced|pv\d*|cm\d*|ova\d*|oad\d*)(?:$|[\s._\-[\]()])|(?:预告片?|花絮|片花|特辑|特典|幕后|删减片段|彩蛋)/i;

const SUBTITLE_SUBDIR_NAME_RE = /^(?:subs?|subtitles?|字幕)$/i;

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

function isExtraOrTrailerPath(filePath: string): boolean {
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
function isSiblingOrSubtitleSubdir(entryParent: string, videoParent: string): boolean {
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
}

/**
 * Extract trailing & bracketed language/script hints from a subtitle filename
 * without false-matching common words in movie/show titles or BCP-47 region subtags
 * (e.g. `en-GB` must parse as British English, NOT `en` + `gb` Simplified Chinese).
 */
export function parseSubtitleMetadata(fileName: string): ParsedSubtitleLang {
  const stem = stripExtension(baseNameOf(fileName));
  const lower = stem.toLowerCase();
  const isForced = /(?:^|[\s._\-[\]()])(?:forced|force|强制)(?:$|[\s._\-[\]()])/i.test(lower);

  // Collect trailing dot-separated tags AFTER the title stem (e.g. ".zh-Hans", ".chs.eng", ".en-GB"),
  // trailing underscore/dash tag (e.g. "_chs", "-eng"), plus bracketed tags (e.g. "[CHS]", "[SC]").
  // Restricting 2-letter codes (`sc`, `tc`, `en`, `ja`, `gb`) to these tag zones prevents
  // false-matching short words in movie/show titles (like "EN.2024.srt" or "GB.srt").
  const dotParts = lower.split(".");
  const trailingDotTags = dotParts.length > 1 ? dotParts.slice(1).slice(-3).join(".") : "";
  const trailingSepMatch = /(?:[_-])([a-z0-9&+-]{2,16})$/i.exec(dotParts[0] ?? "");
  const trailingSepTag = trailingSepMatch?.[1] ?? "";
  const bracketMatches = [...lower.matchAll(/[\[({（【]([^\]})）】]{1,24})[\]})）】]/g)]
    .map((m) => m[1]!.trim())
    .join(" ");
  const rawTagZone = `${trailingDotTags} ${trailingSepTag} ${bracketMatches}`.trim();

  // Normalize region-qualified BCP-47 tags as atomic tokens BEFORE independent token matching
  // so `en-gb` becomes `eng` (never triggering `gb` = GB2312 Simplified Chinese) and `zh-cn`/`zh-tw`
  // stay intact as single units.
  const normalizeRegionTags = (text: string): string =>
    text
      .replace(/(^|[\s._\-[\]()&+/])(?:en|eng)[-_](?:gb|uk|us|au|ca|nz|ie)(?=$|[\s._\-[\]()&+/])/gi, "$1eng")
      .replace(/(^|[\s._\-[\]()&+/])(?:zh|chi|zho)[-_](?:hans|cn|sg)(?=$|[\s._\-[\]()&+/])/gi, "$1zh_hans")
      .replace(/(^|[\s._\-[\]()&+/])(?:zh|chi|zho)[-_](?:hant|tw|hk|mo)(?=$|[\s._\-[\]()&+/])/gi, "$1zh_hant")
      .replace(/(^|[\s._\-[\]()&+/])(?:ja|jpn)[-_]jp(?=$|[\s._\-[\]()&+/])/gi, "$1jpn")
      .replace(/(^|[\s._\-[\]()&+/])(?:ko|kor)[-_]kr(?=$|[\s._\-[\]()&+/])/gi, "$1kor");

  const normLower = normalizeRegionTags(lower);
  const tagZone = normalizeRegionTags(rawTagZone);

  const has = (re: RegExp, target = tagZone) => re.test(target);
  const token = (pattern: string) =>
    new RegExp(`(?:^|[\\s._\\-[\\]()&+/])${pattern}(?:$|[\\s._\\-[\\]()&+/])`, "i");

  // Phase 1: Explicit tag zone ONLY (trailing dot/sep tags & bracketed tags) so movie titles
  // like "The English Patient.fr.srt" resolve their explicit `.fr` tag before title words.
  if (
    /简英|英简|chs[\s._&+-]*eng?|eng?[\s._&+-]*chs|sc[\s._&+-]*en|en[\s._&+-]*sc|zh_hans[\s._&+-]*eng?/i.test(
      tagZone,
    ) ||
    (has(token("(?:chs|zh_hans|sc|gb)")) && has(token("(?:eng|en)")))
  ) {
    return { language: "chi", title: "简英双语", rank: 0, isForced };
  }
  if (
    /简日|日简|jpsc|scjp|chs[\s._&+-]*jpn?|jpn?[\s._&+-]*chs|sc[\s._&+-]*jp|jp[\s._&+-]*sc/i.test(tagZone) ||
    (has(token("(?:chs|zh_hans|sc|gb)")) && has(token("(?:jpn|ja|jp)")))
  ) {
    return { language: "chi", title: "简日双语", rank: 1, isForced };
  }
  if (/中英|英中|双语|雙語|bilingual/i.test(tagZone)) {
    return { language: "chi", title: "中英双语", rank: 2, isForced };
  }
  if (
    /繁英|英繁|cht[\s._&+-]*eng?|eng?[\s._&+-]*cht|tc[\s._&+-]*en|en[\s._&+-]*tc|zh_hant[\s._&+-]*eng?/i.test(
      tagZone,
    ) ||
    (has(token("(?:cht|zh_hant|tc|big5)")) && has(token("(?:eng|en)")))
  ) {
    return { language: "chi", title: "繁英双语", rank: 4, isForced };
  }
  if (
    /繁日|日繁|jptc|tcjp|cht[\s._&+-]*jpn?|jpn?[\s._&+-]*cht|tc[\s._&+-]*jp|jp[\s._&+-]*tc/i.test(tagZone) ||
    (has(token("(?:cht|zh_hant|tc|big5)")) && has(token("(?:jpn|ja|jp)")))
  ) {
    return { language: "chi", title: "繁日双语", rank: 5, isForced };
  }
  if (/简中|简体|中文简体|zh_hans/i.test(tagZone) || has(token("(?:chs|sc|gb)"))) {
    return { language: "chi", title: "简体中文", rank: 3, isForced };
  }
  if (/繁中|繁体|繁體|中文繁体|中文繁體|zh_hant|big5/i.test(tagZone) || has(token("(?:cht|tc|tw|hk)"))) {
    return { language: "chi", title: "繁体中文", rank: 6, isForced };
  }
  if (/中文|中字|国语|國語|汉语|漢語|chinese/i.test(tagZone) || has(token("(?:zh|chi|zho|cn)"))) {
    return { language: "chi", title: "中文", rank: 7, isForced };
  }
  if (/英文|英语|english/i.test(tagZone) || has(token("(?:eng|en)"))) {
    return { language: "eng", title: "English", rank: 10, isForced };
  }
  if (/日文|日语|日語|japanese/i.test(tagZone) || has(token("(?:jpn|ja|jp)"))) {
    return { language: "jpn", title: "日本語", rank: 11, isForced };
  }
  if (/韩文|韩语|韓語|korean/i.test(tagZone) || has(token("(?:kor|ko|kr)"))) {
    return { language: "kor", title: "한국어", rank: 12, isForced };
  }
  if (has(token("(?:fre|fra|fr|french)"))) {
    return { language: "fre", title: "Français", rank: 13, isForced };
  }
  if (has(token("(?:ger|deu|de|german)"))) {
    return { language: "ger", title: "Deutsch", rank: 14, isForced };
  }
  if (has(token("(?:spa|es|spanish)"))) {
    return { language: "spa", title: "Español", rank: 15, isForced };
  }
  if (has(token("(?:rus|ru|russian)"))) {
    return { language: "rus", title: "Русский", rank: 16, isForced };
  }

  // Phase 2: Full-stem fallback for unambiguous CJK/fansub descriptors (never matching
  // bare English/foreign words like "English" or "French" that appear in film titles).
  if (/简英|英简|chs[\s._&+-]*eng?|eng?[\s._&+-]*chs|zh_hans[\s._&+-]*eng?/i.test(normLower)) {
    return { language: "chi", title: "简英双语", rank: 0, isForced };
  }
  if (/简日|日简|jpsc|scjp|chs[\s._&+-]*jpn?|jpn?[\s._&+-]*chs/i.test(normLower)) {
    return { language: "chi", title: "简日双语", rank: 1, isForced };
  }
  if (/中英|英中|双语|雙語/i.test(normLower)) {
    return { language: "chi", title: "中英双语", rank: 2, isForced };
  }
  if (/繁英|英繁|cht[\s._&+-]*eng?|eng?[\s._&+-]*cht|zh_hant[\s._&+-]*eng?/i.test(normLower)) {
    return { language: "chi", title: "繁英双语", rank: 4, isForced };
  }
  if (/繁日|日繁|jptc|tcjp|cht[\s._&+-]*jpn?|jpn?[\s._&+-]*cht/i.test(normLower)) {
    return { language: "chi", title: "繁日双语", rank: 5, isForced };
  }
  if (/简中|简体|中文简体|zh_hans/i.test(normLower)) {
    return { language: "chi", title: "简体中文", rank: 3, isForced };
  }
  if (/繁中|繁体|繁體|中文繁体|中文繁體|zh_hant/i.test(normLower)) {
    return { language: "chi", title: "繁体中文", rank: 6, isForced };
  }
  if (/中字|中文字幕|中文/i.test(normLower)) {
    return { language: "chi", title: "中文", rank: 7, isForced };
  }
  if (/英文字幕|英字/i.test(normLower)) {
    return { language: "eng", title: "English", rank: 10, isForced };
  }
  if (/日文字幕|日字/i.test(normLower)) {
    return { language: "jpn", title: "日本語", rank: 11, isForced };
  }
  if (/韩文字幕|韩字/i.test(normLower)) {
    return { language: "kor", title: "한국어", rank: 12, isForced };
  }

  return { language: "und", title: "外挂字幕", rank: 20, isForced };
}

/** Match `subFileName` against `videoFileName` stem and return the unmatched suffix
 *  (or null if the stem does not match). Checking the suffix lets us reject
 *  `Movie.trailer.en.srt` next to `Movie.mkv` while still allowing a film literally
 *  titled `The Special.mkv` + `The Special.zh-Hans.srt`. */
function videoStemMatchSuffix(subFileName: string, videoFileName: string): string | null {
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
  /(?:[._-](?:zh[-_]?hans|zh[-_]?hant|zh[-_]?cn|zh[-_]?tw|zh[-_]?hk|chs|cht|chi|zho|zh|sc|tc|gb|big5|eng|en(?:[-_](?:us|gb|uk))?|jpn|ja|jp|kor|ko|forced|default|sdh|hi|track\d*))+$/i;

function inferSubtitleEpisodeCode(fileName: string, seasonNumber: number): string | null {
  const direct = inferSeasonFileEpisodeCode(fileName, seasonNumber, null);
  if (direct) return direct;
  const ext = extensionOf(fileName);
  const stem = stripExtension(fileName);
  const cleanedStem = stem.replace(TRAILING_LANG_SUFFIX_RE, "").trim();
  if (cleanedStem && cleanedStem !== stem) {
    const cleaned = inferSeasonFileEpisodeCode(ext ? `${cleanedStem}.${ext}` : cleanedStem, seasonNumber, null);
    if (cleaned) return cleaned;
  }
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
}): CopyDirectoryMetadata {
  const videoFile = input.tree.find((f) => f.providerFileId === input.videoFileId);
  if (!videoFile) {
    return { container: null, videoFileName: null, subtitles: [] };
  }

  const videoFileName = baseNameOf(videoFile.path);
  const videoStemLen = stripExtension(videoFileName).trim().length;
  const videoParent = parentDirOf(videoFile.path);
  const container = inferVideoContainerFromPath(videoFileName);

  // Collect sibling main video filenames in `videoParent` so:
  //  1. Shared multi-movie folders require an explicit stem match (never attaching unrelated subtitles).
  //  2. Prefix collisions like `Alien.mkv` vs `Alien Covenant.mkv` resolve ownership to the
  //     more specific (strictly longer) matching video stem (`Alien Covenant.en.srt` -> `Alien Covenant.mkv`).
  const siblingVideoNames: string[] = [];
  for (const entry of input.tree) {
    if (!entry.providerFileId || entry.providerFileId === input.videoFileId) continue;
    if (parentDirOf(entry.path) !== videoParent) continue;
    if (!inferVideoContainerFromPath(entry.path)) continue;
    if (isExtraOrTrailerPath(entry.path)) continue;
    siblingVideoNames.push(baseNameOf(entry.path));
  }
  const hasSiblingMainMovies = input.kind === "movie" && siblingVideoNames.length > 0;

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
    const spec = getSubtitleFormatSpec(fileName);
    if (!spec) continue;
    if (Number.isFinite(entry.sizeBytes) && entry.sizeBytes > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES) {
      continue;
    }

    const stemSuffix = videoStemMatchSuffix(fileName, videoFileName);
    let stemMatched = stemSuffix !== null;
    if (stemMatched) {
      // If another sibling video in the same folder has a strictly longer stem match
      // (e.g. `Alien Covenant.mkv` vs `Alien.mkv` for `Alien Covenant.en.srt`), defer to it.
      const claimedByMoreSpecificSibling = siblingVideoNames.some((siblingName) => {
        const siblingLen = stripExtension(siblingName).trim().length;
        return siblingLen > videoStemLen && videoStemMatchSuffix(fileName, siblingName) !== null;
      });
      if (claimedByMoreSpecificSibling) {
        stemMatched = false;
      }
    }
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
      if (!hasSiblingMainMovies) {
        matchRank = 1;
      }
    } else if (input.seasonNumber !== undefined && input.episodeCode) {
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

  // Disambiguate duplicate DisplayTitles (e.g. two Chinese ASS tracks in the same folder).
  const baseLabels = capped.map((c) => {
    const extUpper = c.spec.ext.toUpperCase();
    const forcedSuffix = c.lang.isForced ? " · 强制" : "";
    return `${c.lang.title}${forcedSuffix} (${extUpper})`;
  });
  const labelTotals = new Map<string, number>();
  for (const label of baseLabels) {
    labelTotals.set(label, (labelTotals.get(label) ?? 0) + 1);
  }
  const labelSeen = new Map<string, number>();

  const subtitles: DiscoveredExternalSubtitle[] = capped.map((c, idx) => {
    const baseLabel = baseLabels[idx]!;
    const count = (labelSeen.get(baseLabel) ?? 0) + 1;
    labelSeen.set(baseLabel, count);
    const displayTitle =
      (labelTotals.get(baseLabel) ?? 0) > 1 ? `${baseLabel} #${count}` : baseLabel;
    const isDefault =
      idx === 0 && (c.lang.language === "chi" || (capped.length === 1 && c.spec.isText));

    return {
      index: idx + 1,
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
      displayTitle,
      isDefault,
      isForced: c.lang.isForced,
    };
  });

  return { container, videoFileName, subtitles };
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
   *  entry), while `activeLoaders` tracks truly unsettled promises against `maxInFlight`
   *  so non-abortable hangs can never exceed the global concurrency ceiling. */
  private readonly inFlight = new Map<string, { promise: Promise<PackageTreeFile[] | null>; abort: AbortController }>();
  private activeLoaderCount = 0;
  private readonly generation = new Map<string, number>();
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

  private bumpGeneration(key: string): void {
    this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
  }

  private store(key: string, expectedGen: number, files: PackageTreeFile[] | null): void {
    if ((this.generation.get(key) ?? 0) !== expectedGen) {
      return;
    }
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
    this.bumpGeneration(key);
    this.entries.delete(key);
    const active = this.inFlight.get(key);
    if (active) {
      active.abort.abort(new Error("Directory cache entry invalidated"));
      this.inFlight.delete(key);
    }
  }

  clear(): void {
    for (const [key, active] of this.inFlight) {
      this.bumpGeneration(key);
      active.abort.abort(new Error("Directory cache cleared"));
    }
    for (const key of this.entries.keys()) {
      this.bumpGeneration(key);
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
      const startedGen = this.generation.get(key) ?? 0;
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
        try {
          const files = await Promise.race([
            loadPromise,
            new Promise<null>((resolve) => {
              hardTimer = setTimeout(() => {
                loaderAbort.abort(new Error("Directory listing timed out"));
                resolve(null);
              }, this.inFlightTimeoutMs);
            }),
          ]);
          this.store(key, startedGen, files);
          return files;
        } catch {
          this.store(key, startedGen, null);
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
      const timer = setTimeout(() => finish(null), this.timeoutMs);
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
