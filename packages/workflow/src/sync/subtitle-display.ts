import { safeSubtitleLabel, type SubtitleHints, type SubtitleHit } from "./subtitle.js";

const placeholder = /^(?:不知道|不详|未知(?:语言)?|未标注语言|无|字幕\s*\d+|unknown|none|und|null|n\/?a|[-_.…]+)$/i;

export function cleanSubtitleTitle(...parts: string[]) {
  const seen = new Set<string>();
  return parts.flatMap(raw => raw.split(/\s+·\s+/)).map(part => part.trim()
    .replace(/\.(?:mkv|mp4|m4v|avi|mov|ts|webm)(?=$|\.(?:srt|ass|ssa|vtt|sup|zip)$)/gi, "")
    .replace(/\.(srt|ass|ssa|vtt|sup|zip)(?:\.\1)+$/i, ".$1")
    .replace(/(?:^|[\s·._-])(?:不知道|未知|unknown)(?=$|[\s·._-])/gi, "").trim())
    .filter(part => {
      const key = part.toLowerCase();
      if (!part || placeholder.test(part) || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).join(" · ");
}

export function subtitleFormat(title: string): SubtitleHit["format"] {
  return /(?:^|[\s.[(【（_-])(srt|ass|ssa|vtt|sup|zip)(?:$|[\s.\])】）])/i.exec(title)?.[1]?.toLowerCase() as SubtitleHit["format"];
}

// Only delimited tags are evidence. A declared non-Chinese language takes
// precedence over ambiguous words from a movie title.
export function subtitleLanguageLabel(language: string, title = ""): string {
  const lang = language.trim().toLowerCase().replace(/_/g, "-");
  if (/^(?:en(?:g)?(?:-(?:us|uk|gb))?|english|英文|英语)$/.test(lang)) return "English";
  if (/^(?:ja|jpn|日本語|日语)$/.test(lang)) return "日本語";
  if (/^(?:ko|kor|한국어|韩语)$/.test(lang)) return "한국어";
  const hints = (lang + " " + title).replace(/簡/g, "简").replace(/雙/g, "双").replace(/語/g, "语").replace(/體/g, "体");
  if (/简日|日简/.test(hints)) return "简日双语";
  if (/繁日|日繁/.test(hints)) return "繁日双语";
  const tokens = hints.toLowerCase().split(/[^a-z0-9]+/);
  const hans = /简(?:体|中|英)|英简|(?:^|[ &+])简(?=$|[ &+])|zh[-_]?(?:cn|sg)/i.test(hints) || tokens.some(t => t === "chs" || t === "hans");
  const hant = /繁(?:体|中|英)|英繁|(?:^|[ &+])繁(?=$|[ &+])|zh[-_]?(?:tw|hk|mo)/i.test(hints) || tokens.some(t => t === "cht" || t === "hant" || t === "big5");
  const chinese = hans || hant || /中文|中字|中英|英中/.test(hints) || tokens.some(t => ["zh", "zho", "chi", "cmn", "yue"].includes(t));
  const english = /中英|英中|简英|繁英|英简|英繁|(?:^|[\s&+])英(?=$|[\s&+])|英文/.test(hints) ||
    tokens.some(t => t === "eng" || t === "en");
  if (/双语|bilingual/i.test(hints) || (chinese && english)) {
    return hans && !hant ? "简英双语" : hant && !hans ? "繁英双语" : "中英双语";
  }
  if (hans && !hant) return "简体中文";
  if (hant && !hans) return "繁体中文";
  if (chinese) return "中文";
  if (english) return "English";
  return "";
}

export function subtitleRelease(raw: string) {
  const s = safeSubtitleLabel(raw, 512) ? raw : "";
  const resolution = /\b(2160|1080|720)[pi]\b/i.exec(s)?.[1] ?? (/\b(?:4k|uhd)\b/i.test(s) ? "2160" : undefined);
  const provider = /\b(AMZN|NF|DSNP|HMAX|ATVP|HULU|iTunes)\b/i.exec(s)?.[1]?.toUpperCase();
  const medium = /\bweb[ ._-]?dl\b/i.test(s) ? "WEB-DL" : /\bweb[ ._-]?rip\b/i.test(s) ? "WEBRip"
    : /\b(?:blu[ ._-]?ray|bd(?:rip|remux)?)\b/i.test(s) ? "BluRay" : /\bhdtv\b/i.test(s) ? "HDTV" : undefined;
  const formattedParts = s.split(/\s+·\s+/).map(part => part.trim()).filter(Boolean);
  const formattedGroup = formattedParts.length >= 2
    ? [...formattedParts].reverse().find(part =>
        part !== "特效" &&
        !/^(?:\d{3,4}p|4k|uhd|web[- .]?dl|web[- .]?rip|blu[- .]?ray|bd(?:rip|remux)?|hdtv)$/i.test(part) &&
        !/^(?:AMZN|NF|DSNP|HMAX|ATVP|HULU|iTunes)(?:\s+(?:WEB-DL|WEBRip|BluRay|HDTV))?$/i.test(part) &&
        (/^[a-z][\w]{1,24}$/i.test(part) || /^.{1,24}(?:字幕组|字幕組|字幕社)$/.test(part)))
    : undefined;
  const tag = /\b(?:h[. ]?26[45]|x26[45]|hevc|avc|av1|remux|web[- .]?dl|web[- .]?rip|blu[- .]?ray|2160p|1080p|720p)-([a-z][\w]{1,24})(?=[\s.\])】）]|$)/i.exec(s)?.[1]
    ?? /(?:^|\s)[\[【]([^\]】]{1,24}(?:字幕组|字幕組|字幕社))[\]】]/.exec(s)?.[1]
    ?? formattedGroup;
  const group = tag && !/^(?:chs|cht|eng|ass|ssa|sup|vtt|srt|zh|hd|dv|hdr\d*|remux|avc|hevc|amzn|bluray|web|uhd|h26[45]|x26[45])$/i.test(tag) ? tag : undefined;
  const label = [[provider, medium].filter(Boolean).join(" "), resolution && resolution + "p", group,
    /特效/.test(s) && "特效"].filter(Boolean).join(" · ");
  return { resolution, provider, medium, group, label };
}

export function subtitleMatch(name: string, release = "") {
  const a = subtitleRelease(name), b = subtitleRelease(release);
  const conflict = (a.medium && b.medium && a.medium !== b.medium) ||
    (a.provider && b.provider && a.provider !== b.provider);
  const sameGroup = !!a.group && a.group.toLowerCase() === b.group?.toLowerCase();
  const sameSource = !!a.medium && a.medium === b.medium;
  return {
    matched: !conflict && (sameGroup || sameSource),
    score: (conflict ? -12 : 0) + (sameSource ? 8 : 0) + (sameGroup ? 8 : 0) +
      (a.resolution && a.resolution === b.resolution ? 3 : 0) + (a.provider && a.provider === b.provider ? 4 : 0),
  };
}

export function subtitleLanguageScore(label: string, preference?: string): number {
  if (preference === "en" || preference === "English") return label === "English" ? 45 : 0;
  if (preference === "日本語" || preference === "한국어") return label === preference ? 45 : 0;
  if (preference === "hant" || preference === "繁体中文" || preference === "繁體中文") {
    if (label === "繁体中文") return 45;
    if (label === "繁英双语") return 36;
  }
  if (preference === "hans" || preference === "简体中文") {
    if (label === "简体中文") return 45;
    if (label === "简英双语") return 36;
  }
  if (label.endsWith("双语")) return label === "简英双语" ? 32 : 30;
  if (label === "简体中文") return 24;
  if (label === "繁体中文" || label === "中文") return 20;
  return 0;
}

export function subtitleCandidateScore(row: { title: string; lang: string; voteScore?: number }, hints: SubtitleHints) {
  const votes = row.voteScore ?? 0;
  const parts = row.lang.split(/\s+·\s+/).map(part => part.trim()).filter(Boolean);
  const languageScore = parts.length > 1
    ? Math.max(...parts.map(part => subtitleLanguageScore(subtitleLanguageLabel(part), hints.preference)))
    : subtitleLanguageScore(subtitleLanguageLabel(row.lang, row.title), hints.preference);
  return languageScore +
    subtitleMatch(row.title, hints.release).score + (Number.isFinite(votes) ? Math.atan(votes / 10) * 2 : 0);
}
