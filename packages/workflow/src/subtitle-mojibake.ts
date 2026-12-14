/** Only repair the reversible Big5 → GB18030 → UTF-8 error. ASCII bytes,
 * timing, markup and already-readable multilingual text must survive unchanged. */
export type SubtitleMojibakeKind = "big5-as-gb18030";
export interface SubtitleMojibakeRepairStats {
  nonAsciiCount: number;
  inputPuaCount: number;
  outputPuaCount: number;
}
export interface SubtitleMojibakeRepairResult {
  repaired: boolean;
  text: string;
  kind: SubtitleMojibakeKind | null;
  stats: SubtitleMojibakeRepairStats;
}

let table: Uint16Array | undefined;
function reversePairs(decoder: TextDecoder) {
  if (table) return table;
  // Restrict the reverse mapping to the intersection of the two encodings.
  // This also disambiguates GB's two encodings of the ideographic space.
  const pairs = new Uint16Array(65536);
  const bytes = new Uint8Array(2);
  for (let high = 0x81; high <= 0xfe; high++) {
    bytes[0] = high;
    for (let low = 0x40; low <= 0xfe; low++) {
      if (low >= 0x7f && low < 0xa1) continue;
      bytes[1] = low;
      try {
        const c = decoder.decode(bytes);
        if (c.length === 1) pairs[c.charCodeAt(0)] = high * 256 + low;
      } catch {
        /* Unassigned pair. */
      }
    }
  }
  table = pairs;
  return pairs;
}

// A short frequency sample is used only to veto rewrites of readable content.
// Test the ordinary characters apart from any font-specific private glyphs.
const frequent = new Set(
  "，。？！、：；「」的我你他她它一在了不有這这那是大來来們们會会和個个說说好就都能過过中要去到知道也人自己什麼么時时年月日天上沒没" +
    "很嗎吗為为想把看得對对可從从還还只多著已经經讓让後后給给誰谁真最被里裡事如因但下小成而以手出前美新當当用將向與与全二現现分法然正" +
    "又明做所身面常女家本等發发先點点口些問问听聽生樣两兩間间開开萬万意父見见頭头心起實实感於話话思進进孩子電情相再信太動次定片理氣車" +
    "才保水少地工海長部世代行外主白國號帶性早文軍請別力種像聲打刻熱結第公其東回拿比邊劇風重",
);
function isPrivate(code: number) {
  return code >= 0xe000 && code <= 0xf8ff;
}

export function repairSubtitleMojibakeDetailed(text: string): SubtitleMojibakeRepairResult {
  const stats = { nonAsciiCount: 0, inputPuaCount: 0, outputPuaCount: 0 };
  const original = { repaired: false, text, kind: null, stats };
  const prefix = text.startsWith("\ufeff") ? "\ufeff" : "";
  const body = text.slice(prefix.length);
  for (let i = 0; i < body.length; ++i) {
    const code = body.charCodeAt(i);
    if (code <= 0x7f) continue;
    stats.nonAsciiCount++;
    if (isPrivate(code)) stats.inputPuaCount++;
  }
  const { nonAsciiCount: total, inputPuaCount: pua } = stats;
  // Private-use icons are common in styled subtitles. A few glyphs or a
  // short line alone do not constitute a broken encoding.
  if (total < 18 || total - pua < 6 || pua < 3 || pua < 0.05 * total || pua > 0.8 * total) return original;
  if (/[\ufffd\ud800-\udfff\uac00-\ud7af\ue865-\uf8ff]/.test(body)) return original;

  const gb = new TextDecoder("gb18030", { fatal: true });
  const lookup = reversePairs(gb);
  const bytes = new Uint8Array(body.length + total);
  const leads = new Set<number>(),
    privateSymbols = new Set<number>();
  let pos = 0,
    lowTrail = 0,
    lowOutsidePrivate = 0,
    common = 0,
    rare = 0,
    gbFirst = 0;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code <= 0x7f) {
      bytes[pos++] = code;
      continue;
    }
    const pair = lookup[code];
    if (!pair) return original;
    const high = pair >>> 8,
      low = pair & 255;
    bytes[pos++] = high;
    bytes[pos++] = low;
    if (low < 0x7f) lowTrail++;
    // Big5 first-level characters and punctuation occupy these ranges.
    if ((pair >= 0xa440 && pair <= 0xc67e) || (pair >= 0xa140 && pair <= 0xa3bf)) common++;
    else if (pair >= 0xc940 && pair <= 0xf9d5) rare++;
    if (isPrivate(code)) privateSymbols.add(code);
    else {
      leads.add(high);
      if (low < 0x7f) lowOutsidePrivate++;
      if (high >= 0xb0 && high <= 0xd7 && low >= 0xa1) gbFirst++;
    }
  }

  const other = total - pua;
  // GB2312 prose, including Cyrillic, kana and Greek, does not use low
  // trail bytes. Check independently of private-use decorations.
  if (
    privateSymbols.size < 3 ||
    leads.size < 5 ||
    !lowTrail ||
    (total >= 20 && lowTrail < total / 8) ||
    (other >= 15 && lowOutsidePrivate < other / 10 && privateSymbols.size < 8) ||
    common < total * 0.82 ||
    rare > total / 6 ||
    gbFirst > other * 0.8
  )
    return original;

  let recovered: string;
  try {
    if (gb.decode(bytes) !== body) return original;
    recovered = new TextDecoder("big5", { fatal: true }).decode(bytes);
  } catch {
    return original;
  }
  if (recovered.length !== body.length) return original;
  let han = 0,
    originalCommon = 0,
    recoveredCommon = 0,
    characters = 0;
  for (let i = 0; i < body.length; i++) {
    const old = body.charCodeAt(i),
      code = recovered.charCodeAt(i);
    if (old <= 127 || code <= 127) {
      if (old !== code) return original;
      continue;
    }
    if (!isPrivate(old)) {
      if (frequent.has(body[i]!)) originalCommon++;
      if (frequent.has(recovered[i]!)) recoveredCommon++;
      if (code >= 0x4e00 && code <= 0x9fff) characters++;
    }
    if (isPrivate(code)) stats.outputPuaCount++;
    if (code >= 0x4e00 && code <= 0x9fff) han++;
  }
  if (
    stats.outputPuaCount ||
    han * 2 < total ||
    characters < other / 2 ||
    recoveredCommon <= originalCommon ||
    recoveredCommon < Math.max(2, other / 10)
  )
    return original;
  return { repaired: true, text: prefix + recovered, kind: "big5-as-gb18030", stats };
}

export function repairSubtitleMojibake(text: string): string {
  return repairSubtitleMojibakeDetailed(text).text;
}
