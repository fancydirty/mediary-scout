import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decodeSubtitleBytes,
  repairSubtitleMojibake,
  repairSubtitleMojibakeDetailed,
} from "../src/subtitle-encoding.js";

const gb18030Strict = new TextDecoder("gb18030", { fatal: true });
const big5Strict = new TextDecoder("big5", { fatal: true });

// Build a deterministic standard-Big5 encoder strictly from Node's native TextDecoder("big5")
const BIG5_ENCODE_MAP = (() => {
  const map = new Map<string, number>();
  const pairBuf = new Uint8Array(2);
  for (let b0 = 0x81; b0 <= 0xfe; b0 += 1) {
    for (let b1 = 0x40; b1 <= 0xfe; b1 += 1) {
      if (b1 >= 0x7f && b1 <= 0xa0) continue;
      pairBuf[0] = b0;
      pairBuf[1] = b1;
      try {
        const ch = big5Strict.decode(pairBuf);
        const cp = ch.codePointAt(0);
        if (cp !== undefined && (cp < 0xe000 || cp > 0xf8ff) && !map.has(ch)) {
          map.set(ch, (b0 << 8) | b1);
        }
      } catch {
        // invalid Big5 pair
      }
    }
  }
  return map;
})();

const GB18030_TWO_BYTE_CHARS = (() => {
  const chars: string[] = [];
  const pairBuf = new Uint8Array(2);
  for (let b0 = 0x81; b0 <= 0xfe; b0 += 1) {
    for (let b1 = 0x40; b1 <= 0xfe; b1 += 1) {
      if (b1 === 0x7f) continue;
      pairBuf[0] = b0;
      pairBuf[1] = b1;
      try {
        const ch = gb18030Strict.decode(pairBuf);
        if (ch.length === 1) chars.push(ch);
      } catch {
        // invalid GB18030 2-byte pair
      }
    }
  }
  return chars;
})();

function encodeBig5(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) {
      out.push(cp);
      continue;
    }
    const pair = BIG5_ENCODE_MAP.get(ch);
    if (pair === undefined) {
      throw new Error(`Character not encodable in standard Big5: ${ch} (U+${cp.toString(16)})`);
    }
    out.push(pair >> 8, pair & 0xff);
  }
  return new Uint8Array(out);
}

/** Simulate the exact upstream bug: Big5 subtitle bytes decoded as GB18030, then saved as UTF-8. */
function corruptBig5AsGb18030Text(originalBig5Text: string): string {
  return gb18030Strict.decode(encodeBig5(originalBig5Text));
}

function corruptBig5AsGb18030Utf8(originalBig5Text: string, withUtf8Bom = false): Uint8Array {
  const utf8Bytes = new TextEncoder().encode(corruptBig5AsGb18030Text(originalBig5Text));
  if (!withUtf8Bom) return utf8Bytes;
  const withBom = new Uint8Array(utf8Bytes.byteLength + 3);
  withBom[0] = 0xef;
  withBom[1] = 0xbb;
  withBom[2] = 0xbf;
  withBom.set(utf8Bytes, 3);
  return withBom;
}

const TRAD_DIALOGUE_LINES = [
  "我在哪里?",
  "你必須記住所有的事情，不要相信他說的每一句話。",
  "照片不會說謊，但記憶會騙人。這就是為什麼我要寫下來。",
  "我沒有短期記憶，每隔幾分鐘一切就會重新開始。",
  "我們不能永遠留在這間旅館裡，天亮之前必須離開。",
  "看看你的手臂，上面寫著你親手留下的事實。",
  "他一直在利用你的健忘，讓你替他做骯髒的事情。",
  "這裏沒有任何人，我們到底在找什麼東西？",
  "別再問我同樣的問題了，我剛剛已經告訴過你了！",
  "如果你不相信自己，至少要相信你留下來的線索。",
  "昨天晚上發生了什麼事？為什麼門上會有鎖鏈？",
  "每個人的記憶都會隨著時間改變，只有事實不會變。",
  "拜託，請你冷靜下來，聽我把整件事說清楚。",
  "那個男人開車離開了，車牌號碼我記在筆記本裡。",
  "你還記得她的聲音嗎？她笑起來的樣子我永遠不會忘記。",
  "這張照片背面寫著「不要相信他的謊言」。",
  "我只想知道真相，哪怕真相會讓我徹底崩潰。",
  "打開抽屜看看裡面還有沒有其他的鑰匙和卡片。",
  "警察根本不會聽我解釋，他們只看眼前的證據。",
  "快走吧，如果再拖延下去我們就來不及趕上火車了！",
];

const ENGLISH_LINES = [
  "Where am I?",
  "Remember Sammy Jankis.",
  "You have to be disciplined, organize your notes.",
  "Memory can change the shape of a room.",
  "Don't believe his lies.",
  "Facts, not memories: that's how you investigate.",
  "I can't remember to forget you.",
  "We all need mirrors to remind ourselves who we are.",
];

// Worst-case ASS PUA glyphs: exact GB18030-range PUA codepoints that map back to top-frequency Big5 chars
const EVIL_BIG5_PUA_GLYPHS = [...corruptBig5AsGb18030Text("的一在人你他們好大，。？！")];

function formatSrtTime(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},000`;
}

describe("pbt: Big5-decoded-as-GB18030 UTF-8 subtitle mojibake repair", () => {
  it("repairs Memento-scale 1468-cue Big5-as-GB18030 UTF-8 SRT starting with '我在哪里?' with exact timestamps and lossless round-trip", () => {
    const cues: string[] = [];
    for (let i = 0; i < 1468; i += 1) {
      const start = formatSrtTime(i * 4 + 1);
      const end = formatSrtTime(i * 4 + 3);
      const line = i === 0 ? "我在哪里?" : TRAD_DIALOGUE_LINES[i % TRAD_DIALOGUE_LINES.length]!;
      cues.push(`${i + 1}\r\n${start} --> ${end}\r\n${line}\r\n`);
    }
    const originalSrt = cues.join("\r\n");
    const corruptedText = corruptBig5AsGb18030Text(originalSrt);
    const corruptedBytes = new TextEncoder().encode(corruptedText);

    // Verify empirical symptom: valid UTF-8, starts with и<PUA><PUA>ń?, massive PUA count, 0 replacement chars
    expect(corruptedText).toContain("и\uE6C8\uE177ń?");
    expect(corruptedText).not.toContain("\uFFFD");
    const puaCount = (corruptedText.match(/[\uE000-\uF8FF]/g) ?? []).length;
    expect(puaCount).toBeGreaterThan(3000);

    // 1. Entry point via decodeSubtitleBytes
    const decoded = decodeSubtitleBytes(corruptedBytes, "Memento.2000.cht.srt");
    expect(decoded).toBe(originalSrt);
    expect(decoded.split("\r\n")[2]).toBe("我在哪里?");
    expect((decoded.match(/ --> /g) ?? []).length).toBe(1468);

    // 2. Standalone detailed API for historical subtitle migration
    const detailed = repairSubtitleMojibakeDetailed(corruptedText);
    expect(detailed.repaired).toBe(true);
    expect(detailed.kind).toBe("big5-as-gb18030");
    expect(detailed.text).toBe(originalSrt);
    expect(detailed.stats.inputPuaCount).toBe(puaCount);
    expect(detailed.stats.outputPuaCount).toBe(0);

    // 3. Exact round-trip back to original mojibake bytes + idempotence on repaired text
    expect(corruptBig5AsGb18030Text(detailed.text)).toBe(corruptedText);
    expect(repairSubtitleMojibakeDetailed(detailed.text)).toMatchObject({
      repaired: false,
      kind: null,
      text: originalSrt,
    });
  });

  it("property: arbitrary Big5 Traditional SRT/ASS/VTT/bilingual subtitles corrupted via GB18030 round-trip losslessly and idempotently", () => {
    const multiCharLines = TRAD_DIALOGUE_LINES.filter((line) => line.length >= 10);
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(fc.constantFrom(...multiCharLines), { minLength: 1, maxLength: 12 }),
        fc.constantFrom("srt", "bilingual-srt", "ass", "vtt"),
        fc.boolean(),
        fc.constantFrom("\n", "\r\n"),
        (prependMementoOpening, bodyLines, format, withBom, eol) => {
          const lines = prependMementoOpening ? ["我在哪里?", ...bodyLines] : bodyLines;
          let original: string;
          if (format === "ass") {
            const events = lines.map(
              (line, idx) =>
                `Dialogue: 0,0:00:${String(idx * 3).padStart(2, "0")}.00,0:00:${String(idx * 3 + 2).padStart(2, "0")}.00,Default,,0,0,0,,{\\an8}${line}`,
            );
            original = `[Script Info]${eol}Title: Memento${eol}[Events]${eol}${events.join(eol)}${eol}`;
          } else if (format === "vtt") {
            const cues = lines.map(
              (line, idx) =>
                `${formatSrtTime(idx * 4 + 1).replace(",", ".")} --> ${formatSrtTime(idx * 4 + 3).replace(",", ".")}${eol}${line}`,
            );
            original = `WEBVTT${eol}${eol}${cues.join(`${eol}${eol}`)}${eol}`;
          } else {
            const cues = lines.map((line, idx) => {
              const body =
                format === "bilingual-srt"
                  ? `${line}${eol}${ENGLISH_LINES[idx % ENGLISH_LINES.length]!}`
                  : line;
              return `${idx + 1}${eol}${formatSrtTime(idx * 4 + 1)} --> ${formatSrtTime(idx * 4 + 3)}${eol}${body}`;
            });
            original = `${cues.join(`${eol}${eol}`)}${eol}`;
          }

          const corruptedBytes = corruptBig5AsGb18030Utf8(original, withBom);
          const decoded = decodeSubtitleBytes(corruptedBytes, `sample.${format === "ass" ? "ass" : "srt"}`);
          expect(decoded).toBe(original);

          // Standalone string API preserves optional leading BOM when repairing
          const corruptedStr = (withBom ? "\uFEFF" : "") + corruptBig5AsGb18030Text(original);
          const detailed = repairSubtitleMojibakeDetailed(corruptedStr);
          expect(detailed.repaired).toBe(true);
          expect(detailed.kind).toBe("big5-as-gb18030");
          expect(detailed.text).toBe((withBom ? "\uFEFF" : "") + original);

          // Idempotence on both decodeSubtitleBytes and standalone repairSubtitleMojibake
          expect(decodeSubtitleBytes(new TextEncoder().encode(decoded))).toBe(original);
          expect(repairSubtitleMojibake(detailed.text)).toBe(detailed.text);
          expect(repairSubtitleMojibakeDetailed(detailed.text).repaired).toBe(false);
        },
      ),
      { seed: 0x51b5, numRuns: 200 },
    );
  });

  it("handles GB18030 collision characters (U+3000 -> ﹛, U+20AC -> Ｕ), ETen extensions (裏), and unseen genres losslessly", () => {
    const unseenSamples = [
      // Collision characters `﹛` (Big5 0xA1A1 -> GB18030 U+3000) and `Ｕ` (Big5 0xA2E3 -> GB18030 U+20AC `€`)
      "1\n00:00:01,000 --> 00:00:04,000\n﹛Ｕ盤﹜裡存著所有的證據，這裏沒有人知道秘密。\n",
      // Classical Chinese
      "1\n00:00:01,000 --> 00:00:05,000\n落霞與孤鶩齊飛，秋水共長天一色。漁舟唱晚，響窮彭蠡之濱；雁陣驚寒，聲斷衡陽之浦。\n",
      "1\n00:00:01,000 --> 00:00:05,000\n先帝創業未半而中道崩殂，今天下三分，益州疲弊，此誠危急存亡之秋也。\n",
      // Foreign transliterated names
      "1\n00:00:01,000 --> 00:00:05,000\n亞歷山大·費奧多羅維奇·卡拉馬佐夫與伊萬諾夫娜在莫斯科火車站相遇。\n",
      // Sci-fi & noir jargon
      "1\n00:00:01,000 --> 00:00:05,000\n量子糾纏與相對論重力波探測器捕捉到了雙黑洞合併釋放的劇烈漣漪。\n",
      "1\n00:00:01,000 --> 00:00:05,000\n法醫解剖報告顯示死者生前遭受鈍器重擊，兇手隨後偽造了入室搶劫的假象。\n",
      // Colloquial anime dialogue
      "1\n00:00:01,000 --> 00:00:05,000\n吶，你聽說了嗎？轉學生好像以前住在東京，而且還會彈鋼琴呢！\n",
    ];

    for (const original of unseenSamples) {
      const corrupted = corruptBig5AsGb18030Text(original);
      const detailed = repairSubtitleMojibakeDetailed(corrupted);
      expect(detailed.repaired, `expected repair for: ${original.trim()}`).toBe(true);
      expect(detailed.text).toBe(original);
      expect(decodeSubtitleBytes(new TextEncoder().encode(corrupted))).toBe(original);
      // UTF-16LE encoded mojibake is also repaired through decodeSubtitleBytes
      const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(corrupted, "utf16le")]);
      expect(decodeSubtitleBytes(utf16Le)).toBe(original);
    }
  });

  it("property: legitimate multilingual UTF-8 subtitles (CJK, JP, CN+JP, KR, RU, GR, EU, lyrics, bilingual, emoji) are NEVER modified", () => {
    const legitimateSamples = [
      // Simplified Chinese
      "1\n00:00:01,000 --> 00:00:04,000\n我在哪里？你必须记住所有的事情，不要相信他说的每一句话。\n",
      // Traditional Chinese UTF-8
      "1\n00:00:01,000 --> 00:00:04,000\n我在哪裡？你必須記住所有的事情，不要相信他說的每一句話。\n",
      // Bilingual Simplified CN + English
      "1\n00:00:01,000 --> 00:00:04,000\n记忆可以改变房间的形状。\nMemory can change the shape of a room.\n",
      // Japanese (Kanji + Hiragana + Katakana)
      "1\n00:00:01,000 --> 00:00:04,000\nここはどこですか？映画の再生と翻訳が正しく表示されます。\n",
      // Mixed Chinese + Japanese anime subtitle
      "1\n00:00:01,000 --> 00:00:04,000\n映画の再生と翻訳が正しく表示されます。\n电影的播放与翻译正确显示，请欣赏本集内容。\n",
      // Korean & CN+KR bilingual
      "1\n00:00:01,000 --> 00:00:04,000\n여기가 어디지? 한국어 자막 테스트입니다.\n我在哪里？这是中韩双语字幕。\n",
      // Russian Cyrillic
      "1\n00:00:01,000 --> 00:00:04,000\nПривет мир! Где я нахожусь? Это тест русских субтитров.\n",
      // Greek
      "1\n00:00:01,000 --> 00:00:04,000\nΚαλημέρα κόσμε! Πού βρίσκομαι τώρα;\n",
      // European Latin
      "1\n00:00:01,000 --> 00:00:04,000\nCafé naïve résumé façade — été à Paris, mañana español, über, Łódź.\n",
      // Lyrics with musical and decorative symbols
      "1\n00:00:01,000 --> 00:00:04,000\n♪ 夜の街を歩いて ♫\n★ 走在夜色中的街道 ☆ 「夢の続き」 ♥ ※ → ← ● ○\n",
      // Arabic, Thai, Hebrew
      "1\n00:00:01,000 --> 00:00:04,000\nأين أنا؟ สวัสดีชาวโลก שלום עולם\n",
      // Emoji + CJK
      "1\n00:00:01,000 --> 00:00:04,000\n今晚看什么电影？🎬🍿 记忆碎片！\n",
    ];

    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...legitimateSamples), { minLength: 1, maxLength: 6 }),
        (parts) => {
          const text = parts.join("\n");
          const detailed = repairSubtitleMojibakeDetailed(text);
          expect(detailed.repaired).toBe(false);
          expect(detailed.kind).toBeNull();
          expect(detailed.text).toBe(text);
          expect(decodeSubtitleBytes(new TextEncoder().encode(text), "normal.srt")).toBe(text);
        },
      ),
      { seed: 0x62c1, numRuns: 150 },
    );
  });

  it("property: adversarial ASS subtitles with Private Use Area glyphs (including GB18030-range Big5-PUA) are NEVER corrupted", () => {
    // Simplified Chinese subset deliberately avoiding GB2312 0xC6..0xC8 (P/Q pinyin) so Big5 decode produces 0 output PUA
    const simpNoPqPool = [
      ..."你好世界我们看电影记住这件事不要忘记今天明天时间空间声音眼睛手脚工作生活朋友家人故事真实相信明白希望快乐喜欢爱找等问写读笑跑走坐吃喝睡梦开上下左右前后内外高低大小多少新旧早晚快慢真假错坏冷热黑白红蓝绿黄",
    ];
    const tradPool = [..."你必須記住所有的事情不要相信他說的每一句話照片不會說謊但記憶會騙人"];
    const ruPool = [..."АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя"];
    const kanaPool = [
      ..."あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン",
    ];
    const greekPool = [..."ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρστυφχψω"];
    const bopomofoPool = [..."ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙㄧㄨㄩㄚㄛㄜㄝ"];
    const symPool = [..."★☆※→←↑↓●○◆◇■□▲△【】《》「」『』…—–‘’“”°±×÷§"];
    const webdingsPua = ["\uF021", "\uF022", "\uF04A", "\uF06C", "\uF0A7"];

    fc.assert(
      fc.property(
        fc.constantFrom(
          "simp-no-pq",
          "trad-cn",
          "russian",
          "kana",
          "greek",
          "bopomofo",
          "symbols",
          "english-only",
          "cn-jp",
          "webdings",
        ),
        fc.array(fc.constantFrom(...EVIL_BIG5_PUA_GLYPHS), { minLength: 3, maxLength: 40 }),
        fc.integer({ min: 8, max: 45 }),
        fc.boolean(),
        fc.boolean(),
        (kind, puaRun, textLen, spaced, interleaved) => {
          const puaList = kind === "webdings" ? webdingsPua : puaRun;
          let body: string;
          if (kind === "english-only") {
            body = `${puaList.join("")} Hello world, remember Sammy Jankis.`;
          } else {
            const pool =
              kind === "simp-no-pq"
                ? simpNoPqPool
                : kind === "trad-cn"
                  ? tradPool
                  : kind === "russian"
                    ? ruPool
                    : kind === "kana"
                      ? kanaPool
                      : kind === "greek"
                        ? greekPool
                        : kind === "bopomofo"
                          ? bopomofoPool
                          : kind === "symbols"
                            ? symPool
                            : [...simpNoPqPool, ...kanaPool];
            const parts: string[] = [];
            for (let i = 0; i < textLen; i += 1) {
              if (interleaved && i % 2 === 0) {
                parts.push(puaList[i % puaList.length]!);
              }
              parts.push(pool[(i * 7 + puaRun.length) % pool.length]!);
            }
            const joined = spaced ? parts.join(" ") : parts.join("");
            body = interleaved ? joined : `${puaList.join("")} ${joined}`;
          }
          const ass = `[Events]\nDialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\fnIcons}${body}\n`;
          const detailed = repairSubtitleMojibakeDetailed(ass);
          expect(detailed.repaired).toBe(false);
          expect(detailed.text).toBe(ass);
          expect(decodeSubtitleBytes(new TextEncoder().encode(ass), "styled.ass")).toBe(ass);
        },
      ),
      { seed: 0x90a1, numRuns: 300 },
    );
  });

  it("property: random GB18030 + PUA gibberish never triggers false repair", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            { weight: 2, arbitrary: fc.constantFrom(...EVIL_BIG5_PUA_GLYPHS) },
            { weight: 5, arbitrary: fc.constantFrom(...GB18030_TWO_BYTE_CHARS) },
          ),
          { minLength: 12, maxLength: 90 },
        ),
        (chars) => {
          const text = chars.join("");
          const detailed = repairSubtitleMojibakeDetailed(text);
          expect(detailed.repaired).toBe(false);
          expect(detailed.text).toBe(text);
        },
      ),
      { seed: 0x77d2, numRuns: 300 },
    );
  });

  it("conservatively refuses lossy, unmappable, mixed-language, or tiny ambiguous inputs", () => {
    const validMojibake = corruptBig5AsGb18030Text(
      "我在哪里?\n你必須記住所有的事情，不要相信他說的每一句話。",
    );
    expect(repairSubtitleMojibakeDetailed(validMojibake).repaired).toBe(true);

    // 1. Replacement char \uFFFD present -> refuse (not lossless)
    expect(repairSubtitleMojibakeDetailed(`${validMojibake}\uFFFD`).repaired).toBe(false);
    // 2. Unmappable music note / emoji / Hangul / non-GB18030 PUA -> refuse (not lossless)
    expect(repairSubtitleMojibakeDetailed(`♪ ${validMojibake}`).repaired).toBe(false);
    expect(repairSubtitleMojibakeDetailed(`${validMojibake} 🎬`).repaired).toBe(false);
    expect(repairSubtitleMojibakeDetailed(`${validMojibake} 가`).repaired).toBe(false);
    expect(repairSubtitleMojibakeDetailed(`${validMojibake}\uF021`).repaired).toBe(false);
    // 3. Legitimate Russian or Simplified Chinese dominating a small mojibake snippet -> refuse
    const mixedRussian =
      "Привет мир! Где я нахожусь? Это тест русских субтитров. Привет мир! Где я нахожусь? Это тест русских субтитров.\n" +
      validMojibake;
    expect(repairSubtitleMojibakeDetailed(mixedRussian).repaired).toBe(false);
    const mixedSimp =
      "你好世界，我们看电影，记住这件事，不要忘记今天明天时间空间声音眼睛手脚工作生活朋友家人故事真实相信明白希望快乐喜欢。\n" +
      validMojibake;
    expect(repairSubtitleMojibakeDetailed(mixedSimp).repaired).toBe(false);
    // 4. Tiny ambiguous snippet (< 12 non-ASCII chars) -> conservatively preserve
    const tiny = corruptBig5AsGb18030Text("我在哪里?");
    expect(repairSubtitleMojibakeDetailed(tiny)).toMatchObject({
      repaired: false,
      kind: null,
      text: tiny,
    });
    // 5. Empty string -> unchanged
    expect(repairSubtitleMojibakeDetailed("")).toEqual({
      repaired: false,
      kind: null,
      text: "",
      stats: { nonAsciiCount: 0, inputPuaCount: 0, outputPuaCount: 0 },
    });
  });

  it("keeps the normal UTF-8 fast path lightweight on large 1468-cue subtitles without PUA", () => {
    const normalSrt = Array.from(
      { length: 1468 },
      (_, i) =>
        `${i + 1}\n${formatSrtTime(i * 4 + 1)} --> ${formatSrtTime(i * 4 + 3)}\n我在哪里？Where am I?\n你必须记住所有的事情，不要相信他说的每一句话。\n`,
    ).join("\n");

    const start = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const res = repairSubtitleMojibakeDetailed(normalSrt);
      expect(res.repaired).toBe(false);
      expect(res.text).toBe(normalSrt);
    }
    const avgMs = (performance.now() - start) / 20;
    // Fast path scans 110+ KiB in ~0.2ms on V8; allow generous CI headroom (25ms) to stay non-flaky.
    expect(avgMs).toBeLessThan(25);
  });
});
