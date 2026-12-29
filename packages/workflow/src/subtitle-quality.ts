import { subtitleTextCues } from "./subtitle-vtt.js";

export type SubtitleVariant = "hans" | "hant" | "zh" | "bilingual" | "en" | "other" | "unknown";
export interface SubtitleQuality {
  usable: boolean;
  chinese: boolean;
  cueCount: number;
  endSeconds: number;
  variant: SubtitleVariant;
  script?: "hans" | "hant";
}

// Script evidence from dialogue, never filenames or ASS style declarations.
// Shared Han forms are deliberately absent. Latin alone does not prove English.
const simplified = new Set(
  "这为个来时们说国发对从会没气车马东门开关见过点学长体实应听仅话电爱龙书汉语风万岁乐无声还边给让认错钱头飞鱼麦兰钟湾广带杂剧备当饭馆记忆问吗谢谢谁欢觉难进现",
);
const traditional = new Set(
  "這為個來時們說國發對從會沒氣車馬東門開關見過點學長體實應聽僅話電愛龍書漢語風萬歲樂無聲還邊給讓認錯錢頭飛魚麥蘭鐘灣廣帶雜劇備當飯館記憶問嗎謝誰歡覺難進現",
);
const unusable: SubtitleQuality = { usable: false, chinese: false, cueCount: 0, endSeconds: 0, variant: "unknown" };

export function inspectSubtitleText(text: string, ext: string): SubtitleQuality {
  if (!text || /[\u0000\ufffd]/.test(text)) return { ...unusable };
  let cues: ReturnType<typeof subtitleTextCues>;
  try {
    cues = subtitleTextCues(text, ext);
  } catch {
    return { ...unusable };
  }

  let han = 0,
    otherCjk = 0,
    pua = 0,
    hans = 0,
    hant = 0,
    parallel = 0,
    hanCues = 0;
  let endSeconds = 0,
    cueCount = 0;
  // Some ASS releases place each language in its own Dialogue event and
  // style. Match exact time spans, not an English credit at another instant.
  const hanTimes = new Set<string>(), latinTimes = new Set<string>();
  for (const cue of cues) {
    if (cue.start < 0 || !Number.isFinite(cue.end) || cue.end <= cue.start) continue;
    const dialogue = cue.text.replace(/<[^>]*>|&(?:amp|lt|gt|nbsp);/gi, "").trim();
    if (!dialogue) continue;
    cueCount++;
    endSeconds = Math.max(endSeconds, cue.end);
    const before = han;
    for (const c of dialogue) {
      if (/\p{Script=Han}/u.test(c)) {
        han++;
        if (simplified.has(c)) hans++;
        if (traditional.has(c)) hant++;
      } else if (/\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(c)) otherCjk++;
      else if (c >= "\ue000" && c <= "\uf8ff") pua++;
    }
    const latinLine = dialogue.split("\n").some(line => /[A-Za-z]{2}/.test(line) && !/\p{Script=Han}/u.test(line));
    const time = `${cue.start}:${cue.end}`;
    if (han > before) {
      hanCues++;
      if (latinLine) parallel++;
      else hanTimes.add(time);
    } else if (latinLine) latinTimes.add(time);
  }
  for (const time of hanTimes) if (latinTimes.has(time)) parallel++;
  const usable = cueCount > 0 && !(pua >= 3 && pua * 20 >= han);
  const chinese = usable && han > 0 && otherCjk * 20 < han;
  const variant = !chinese
    ? "unknown"
    : parallel > 0 && parallel * 2 >= hanCues
      ? "bilingual"
      : hans > hant * 2
        ? "hans"
        : hant > hans * 2
          ? "hant"
          : "zh";
  const script = hans > hant * 2 ? "hans" : hant > hans * 2 ? "hant" : undefined;
  return { usable, chinese, cueCount, endSeconds, variant, ...(chinese && script ? { script } : {}) };
}
