/**
 * Multi-encoding subtitle byte decoder using `chardet@2.2.0` (MIT) + Node 22 native `TextDecoder`.
 *
 * Order of precedence (critical — prevents filename tags from corrupting real encodings):
 *  1. Explicit BOM (UTF-16LE / UTF-16BE / UTF-8)
 *  2. Strict fatal UTF-8
 *  3. BOM-less UTF-16LE / UTF-16BE null-byte cadence
 *  4. `chardet.analyse()` statistical probing FIRST (bounded to first 64 KB)
 *     - Filename language hints (`cht/chs/jp/kr/简中/繁中...`) act strictly as a TIEBREAKER
 *       when `chardet` candidates are close (within 15 confidence points) or low-confidence (<35),
 *       or when the input is too short (<24 bytes) for statistical analysis.
 *     - A clear `chardet` winner (e.g. GB18030: 100 vs Big5: 10 on `movie.cht.srt`) ALWAYS wins,
 *       preventing silent mojibake on GBK-encoded Traditional Chinese Assrt files.
 *  5. Safe `gb18030` fallback for Chinese subtitle archives.
 */

import chardet from "chardet";
import {
  repairSubtitleMojibake,
  repairSubtitleMojibakeDetailed,
  type SubtitleMojibakeKind,
  type SubtitleMojibakeRepairResult,
  type SubtitleMojibakeRepairStats,
} from "./subtitle-mojibake.js";

export {
  repairSubtitleMojibake,
  repairSubtitleMojibakeDetailed,
  type SubtitleMojibakeKind,
  type SubtitleMojibakeRepairResult,
  type SubtitleMojibakeRepairStats,
};

const CHARDET_TO_WHATWG: Record<string, string> = {
  "utf-8": "utf-8",
  "utf-16le": "utf-16le",
  "utf-16be": "utf-16be",
  "gb18030": "gb18030",
  "gbk": "gb18030",
  "gb2312": "gb18030",
  "hz-gb-2312": "gb18030",
  "big5": "big5",
  "big5-hkscs": "big5",
  "shift_jis": "shift_jis",
  "shift-jis": "shift_jis",
  "euc-jp": "euc-jp",
  "iso-2022-jp": "iso-2022-jp",
  "euc-kr": "euc-kr",
  "windows-1252": "windows-1252",
  "iso-8859-1": "windows-1252",
  "windows-1250": "windows-1250",
  "windows-1251": "windows-1251",
  "koi8-r": "koi8-r",
  "iso-8859-2": "iso-8859-2",
  "iso-8859-5": "iso-8859-5",
  "iso-8859-6": "iso-8859-6",
  "iso-8859-7": "iso-8859-7",
  "iso-8859-8": "iso-8859-8",
  "iso-8859-9": "windows-1254",
  "windows-1254": "windows-1254",
  "windows-1255": "windows-1255",
  "windows-1256": "windows-1256",
  "windows-1258": "windows-1258",
  "windows-874": "windows-874",
  "tis-620": "windows-874",
};

const TRADITIONAL_HINT_RE =
  /(?:^|[._\-\s[\](])(?:cht|tc|big5|zh[-_]?tw|zh[-_]?hk)(?:$|[._\-\s[\])])|(?:繁中|繁体中文|繁體中文|繁体|繁體|港台|港版|台版)/i;
const SIMPLIFIED_HINT_RE =
  /(?:^|[._\-\s[\](])(?:chs|sc|gb|gbk|gb18030|zh[-_]?cn)(?:$|[._\-\s[\])])|(?:简中|简体中文|簡體中文|简体|簡體)/i;
const JAPANESE_HINT_RE =
  /(?:^|[._\-\s[\](])(?:jp|jpn|ja|sjis|shift_jis)(?:$|[._\-\s[\])])|(?:日语|日語|日文)/i;
const KOREAN_HINT_RE =
  /(?:^|[._\-\s[\](])(?:kr|kor|ko|euc-kr)(?:$|[._\-\s[\])])|(?:韩语|韓語|韩文|韓文)/i;

function resolveFilenameHintLabel(fileNameHint?: string): string | null {
  if (!fileNameHint) return null;
  const isTrad = TRADITIONAL_HINT_RE.test(fileNameHint);
  const isSimp = SIMPLIFIED_HINT_RE.test(fileNameHint);
  if (isSimp && !isTrad) return "gb18030";
  if (isTrad && !isSimp) return "big5";
  if (JAPANESE_HINT_RE.test(fileNameHint) && !isSimp && !isTrad) return "shift_jis";
  if (KOREAN_HINT_RE.test(fileNameHint) && !isSimp && !isTrad) return "euc-kr";
  return null;
}

function detectBomlessUtf16(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  const sampleLen = Math.min(bytes.byteLength, 2048);
  if (sampleLen < 16) return null;
  let evenNulls = 0;
  let oddNulls = 0;
  const pairs = Math.floor(sampleLen / 2);
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0x00) evenNulls += 1;
    if (bytes[i + 1] === 0x00) oddNulls += 1;
  }
  const evenRatio = evenNulls / pairs;
  const oddRatio = oddNulls / pairs;
  if (oddRatio >= 0.2 && evenRatio < 0.05) return "utf-16le";
  if (evenRatio >= 0.2 && oddRatio < 0.05) return "utf-16be";
  return null;
}

function mapCharsetLabel(rawName: string): string | null {
  const key = rawName.trim().toLowerCase();
  return CHARDET_TO_WHATWG[key] ?? null;
}

function tryFatalDecode(bytes: Uint8Array, label: string, stream = false): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes, { stream }).replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
}

function hasIso2022JpEscape(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength - 2; i++) {
    if (bytes[i] !== 0x1b) continue;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    if (b1 === 0x24 && (b2 === 0x40 || b2 === 0x42 || b2 === 0x28)) return true;
    if (b1 === 0x28 && (b2 === 0x42 || b2 === 0x4a || b2 === 0x49)) return true;
  }
  return false;
}

function alignSampleToNewline(body: Uint8Array, maxBytes: number): { sample: Uint8Array; truncated: boolean } {
  if (body.byteLength <= maxBytes) return { sample: body, truncated: false };
  const slice = body.subarray(0, maxBytes);
  // Trim to the last LF when available so chardet sees complete lines
  for (let i = slice.byteLength - 1; i >= Math.max(0, slice.byteLength - 256); i--) {
    if (slice[i] === 0x0a) {
      return { sample: slice.subarray(0, i + 1), truncated: true };
    }
  }
  return { sample: slice, truncated: true };
}

const CJK_LABELS = new Set(["gb18030", "big5", "shift_jis", "euc-kr"]);
const SINGLE_BYTE_LATIN_LABELS = new Set(["windows-1252", "windows-1250", "windows-1254"]);

/**
 * Detect GB18030 bilingual Chinese SRTs misclassified by `chardet` as low-confidence (<65)
 * single-byte Latin (e.g. `Chernobyl.S01E03.srt` without `.chs.` filename hints).
 *
 * GB18030 decoded as Latin-1 turns every common Hanzi into a pair of consecutive high bytes
 * (`[\u0080-\u00ff]{2,}`, e.g. `ÄãºÃÊÀ½ç`), whereas genuine French/Spanish/German subtitles
 * (`Café résumé mañana`) have isolated accented letters and fail fatal GB18030 or yield
 * zero common GB2312 Level-1 Hanzi.
 */
function shouldPreferGb18030OverLatin(
  sample: Uint8Array,
  latinSample: string,
  gbSample: string,
): boolean {
  if (/[\uFFFD\uE000-\uF8FF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(gbSample)) {
    return false;
  }

  const cjkMatches = gbSample.match(/[\u4e00-\u9fff]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (cjkCount < 2) return false;

  const allLatinHigh = latinSample.match(/[\u0080-\u00ff]/g);
  const totalLatinHigh = allLatinHigh ? allLatinHigh.length : 0;
  if (totalLatinHigh < 4) return false;

  const pairedRuns = latinSample.match(/[\u0080-\u00ff]{2,}/g);
  const pairedLatinHigh = pairedRuns ? pairedRuns.reduce((sum, run) => sum + run.length, 0) : 0;
  if (pairedLatinHigh < 4 || pairedLatinHigh / totalLatinHigh < 0.7) {
    return false;
  }

  let gbLevel1 = 0;
  let gbLevel2 = 0;
  let gbPunct = 0;
  let gbExt = 0;
  for (let i = 0; i < sample.byteLength; ) {
    const b0 = sample[i]!;
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    if (i + 1 >= sample.byteLength) break;
    const b1 = sample[i + 1]!;
    if (b1 >= 0x30 && b1 <= 0x39 && i + 3 < sample.byteLength) {
      gbExt += 1;
      i += 4;
      continue;
    }
    if (b0 >= 0xb0 && b0 <= 0xd7 && b1 >= 0xa1 && b1 <= 0xfe) {
      gbLevel1 += 1;
    } else if (b0 >= 0xa1 && b0 <= 0xa9 && b1 >= 0xa1 && b1 <= 0xfe) {
      gbPunct += 1;
    } else if (b0 >= 0xd8 && b0 <= 0xf7 && b1 >= 0xa1 && b1 <= 0xfe) {
      gbLevel2 += 1;
    } else {
      gbExt += 1;
    }
    i += 2;
  }

  return gbLevel1 >= 1 && gbLevel1 + gbLevel2 + gbPunct >= Math.max(2, gbExt);
}

/**
 * Decode raw subtitle bytes into a clean BOM-less UTF-8 JavaScript string.
 */
export function decodeSubtitleBytes(rawBytes: Uint8Array, fileNameHint?: string): string {
  if (rawBytes.byteLength === 0) return "";

  // 1. Explicit BOM
  if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
    return repairSubtitleMojibake(new TextDecoder("utf-16le").decode(rawBytes.subarray(2)).replace(/^\uFEFF/, ""));
  }
  if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
    return repairSubtitleMojibake(new TextDecoder("utf-16be").decode(rawBytes.subarray(2)).replace(/^\uFEFF/, ""));
  }
  const utf8Start =
    rawBytes.byteLength >= 3 &&
    rawBytes[0] === 0xef &&
    rawBytes[1] === 0xbb &&
    rawBytes[2] === 0xbf
      ? 3
      : 0;
  const body = utf8Start > 0 ? rawBytes.subarray(utf8Start) : rawBytes;

  // 2. BOM-less UTF-16LE / UTF-16BE MUST precede UTF-8 because ASCII-only UTF-16
  // bytes are otherwise valid UTF-8 containing embedded NUL bytes.
  if (utf8Start === 0) {
    const utf16 = detectBomlessUtf16(body);
    if (utf16) {
      const decoded = tryFatalDecode(body, utf16);
      if (decoded !== null) return repairSubtitleMojibake(decoded);
    }

    // ISO-2022-JP consists of 7-bit ASCII bytes with ESC $ B / ESC ( B sequences,
    // so check it before strict UTF-8 accepts it verbatim.
    if (hasIso2022JpEscape(body)) {
      const decoded = tryFatalDecode(body, "iso-2022-jp");
      if (decoded !== null) return decoded;
    }
  }

  // 3. Strict fatal UTF-8 (also conservatively repairs Big5-decoded-as-GB18030 UTF-8 mojibake)
  const asUtf8 = tryFatalDecode(body, "utf-8");
  if (asUtf8 !== null) return repairSubtitleMojibake(asUtf8);

  const hintLabel = resolveFilenameHintLabel(fileNameHint);

  // 4. `chardet` statistical analysis FIRST (bounded to first 64 KB)
  if (body.byteLength >= 24) {
    const { sample, truncated } = alignSampleToNewline(body, 65_536);
    const rawCandidates = chardet.analyse(sample);
    const deduped = new Map<string, number>();
    for (const c of rawCandidates) {
      const label = mapCharsetLabel(c.name);
      if (!label || label === "utf-8") continue;
      const prev = deduped.get(label) ?? -1;
      if (c.confidence > prev) deduped.set(label, c.confidence);
    }

    const ranked = Array.from(deduped.entries())
      .map(([label, confidence]) => ({ label, confidence }))
      .sort((a, b) => b.confidence - a.confidence);

    const top = ranked[0];
    if (top) {
      // Let `fileNameHint` break ties when:
      //  - the hinted charset is within 15 confidence points of the top candidate, OR
      //  - top confidence itself is low (< 35), OR
      //  - `chardet` picked a single-byte Latin fallback (`windows-1252`) on a short/timestamp-heavy
      //    SRT whose filename explicitly declares a CJK charset (`chs/cht/jp/kr`) AND fatal CJK
      //    decoding succeeds with real CJK glyphs (prevents `ÄãºÃÊÀ½ç` mojibake on short GBK SRTs!).
      if (hintLabel && hintLabel !== top.label) {
        const hintEntry = ranked.find((r) => r.label === hintLabel);
        const closeTie = hintEntry !== undefined && top.confidence - hintEntry.confidence <= 15;
        const latinOverExplicitCjkHint =
          SINGLE_BYTE_LATIN_LABELS.has(top.label) && CJK_LABELS.has(hintLabel);
        if (closeTie || top.confidence < 35 || latinOverExplicitCjkHint) {
          if (tryFatalDecode(sample, hintLabel, truncated) !== null) {
            const hintDecoded = tryFatalDecode(body, hintLabel);
            if (
              hintDecoded !== null &&
              (!latinOverExplicitCjkHint || /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(hintDecoded))
            ) {
              return hintLabel === "gb18030" ? repairSubtitleMojibake(hintDecoded) : hintDecoded;
            }
          }
        }
      }

      const tryCandidate = (candidate: { label: string; confidence: number }): string | null => {
        // Validate on the bounded sample (`stream: true` when truncated tolerates a split trailing char)
        const sampleDecoded = tryFatalDecode(sample, candidate.label, truncated);
        if (sampleDecoded === null) return null;
        if (SINGLE_BYTE_LATIN_LABELS.has(candidate.label) && candidate.confidence < 65) {
          const gbSample = tryFatalDecode(sample, "gb18030", truncated);
          if (gbSample !== null && shouldPreferGb18030OverLatin(sample, sampleDecoded, gbSample)) {
            const gbDecoded = tryFatalDecode(body, "gb18030");
            if (gbDecoded !== null) return repairSubtitleMojibake(gbDecoded);
          }
        }
        const decoded = tryFatalDecode(body, candidate.label);
        if (decoded === null) return null;
        return candidate.label === "gb18030" ? repairSubtitleMojibake(decoded) : decoded;
      };

      for (const candidate of ranked) {
        if (candidate.confidence < 35 && candidate.label !== "gb18030") continue;
        const decoded = tryCandidate(candidate);
        if (decoded !== null) return decoded;
      }

      // If every chardet candidate scored < 35 (e.g. short timestamp-heavy Latin-1 SRT like
      // "Café résumé mañana"), still prefer a fatal-valid candidate over a lossy non-fatal fallback.
      for (const candidate of ranked) {
        if (candidate.confidence >= 35 || candidate.label === "gb18030") continue;
        const decoded = tryCandidate(candidate);
        if (decoded !== null) return decoded;
      }
    }
  }

  // 5. Short snippet (< 24 bytes) or low-confidence fallback: honor explicit filename hint if fatal-valid
  if (hintLabel) {
    const hintDecoded = tryFatalDecode(body, hintLabel);
    if (hintDecoded !== null) {
      return hintLabel === "gb18030" ? repairSubtitleMojibake(hintDecoded) : hintDecoded;
    }
  }

  // 6. Safe fallback for Chinese subtitle archives
  return repairSubtitleMojibake(new TextDecoder("gb18030").decode(body).replace(/^\uFEFF/, ""));
}
