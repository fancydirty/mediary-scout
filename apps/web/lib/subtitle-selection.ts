import type { SubtitleVariant } from "@media-track/workflow";
import type { MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import type { WebPlaybackPreferences } from "./web-playback-preferences";

// Use the structured language field and the existing decoder's finite labels.
// In particular, an English track titled "中文字幕" is still English.
export function subtitleVariant(language: string, title = ""): SubtitleVariant {
  const [lang, script] = language.trim().toLowerCase().split(/[-_]/);
  if (lang === "en" || lang === "eng") return "en";
  if (!lang || lang === "und") return "unknown";
  if (!["chi", "zh", "zho", "chs", "cht", "cmn", "yue"].includes(lang)) return "other";
  if (script === "en" || ["简英双语", "繁英双语", "中英双语", "简日双语", "繁日双语", "双语字幕"].includes(title)) return "bilingual";
  if (lang === "chs" || script === "hans" || script === "cn" || script === "sg" || title === "简体中文") return "hans";
  if (lang === "cht" || script === "hant" || script === "tw" || script === "hk" || script === "mo" || title === "繁体中文")
    return "hant";
  return "zh";
}

const labels = { hans: "简体中文", hant: "繁体中文", zh: "中文", bilingual: "中英双语", en: "English" };
const otherLabels: Record<string, string> = {
  jpn: "日本語",
  ja: "日本語",
  kor: "한국어",
  ko: "한국어",
  fra: "Français",
  fre: "Français",
  fr: "Français",
  deu: "Deutsch",
  ger: "Deutsch",
  de: "Deutsch",
  eng: "English",
  es: "Español",
  spa: "Español",
  ru: "Русский",
  rus: "Русский",
  it: "Italiano",
  ita: "Italiano",
  nl: "Nederlands",
  nld: "Nederlands",
  dut: "Nederlands",
  pl: "Polski",
  pol: "Polski",
  pt: "Português",
  por: "Português",
};
export type PlayerSubtitle = MediaSheetSubtitle & { embedded?: TextTrack };

export function subtitleLabel(s: PlayerSubtitle): string {
  const type = s.variant ?? subtitleVariant(s.language);
  if (type === "other") return otherLabels[s.language.split(/[-_]/)[0]!.toLowerCase()] ?? s.language;
  if (type === "unknown") return s.embedded ? "内嵌字幕" : "外挂字幕";
  if (type === "bilingual") return /^(?:简英|繁英|中英|简日|繁日)双语/.exec(s.displayTitle)?.[0] ?? labels.bilingual;
  return labels[type];
}

export function playbackSubtitles(
  subs: readonly MediaSheetSubtitle[],
  kind: "movie" | "tv",
  season: number,
  episode: number,
  sourceId?: string,
) {
  return subs.filter((s) => {
    if (s.source === "drive" && s.mediaSourceId && s.mediaSourceId !== sourceId) return false;
    if (kind === "movie") return true;
    const parts = /^(?:S(\d+))?E(\d+)$/i.exec(s.episodeCode.trim());
    return (
      !!parts && s.seasonNumber === season && (!parts[1] || Number(parts[1]) === season) && Number(parts[2]) === episode
    );
  });
}

export function desktopSubtitle(s: MediaSheetSubtitle) {
  const origin =
    s.origin === "cinema" || s.origin === "local" || s.origin === "session" ? s.origin : undefined;
  return {
    id: s.id,
    ext: s.ext,
    language: s.language,
    displayTitle: subtitleLabel(s),
    ...(s.versionLabel ? { versionLabel: s.versionLabel } : {}),
    ...(s.cinemaPreferred ? { cinemaPreferred: true } : {}),
    isDefault: s.userDefault ?? s.isDefault,
    ...(origin ? { origin } : {}),
    ...(typeof s.syncPending === "boolean" ? { syncPending: s.syncPending } : {}),
    ...(s.variant ? { variant: s.variant } : {}),
    ...(s.isForced ? { isForced: true } : {}),
    ...(s.isHearingImpaired ? { isHearingImpaired: true } : {}),
  };
}

/** The native player admits 12 tracks. Reserve the first slot for this
 * play's explicit selection without changing anyone's saved preference. */
export function desktopSubtitles(tracks: readonly MediaSheetSubtitle[], selectedId?: string) {
  const explicit = tracks.some(t => t.id === selectedId);
  const refs = tracks.map(desktopSubtitle);
  if (explicit) for (const ref of refs) ref.isDefault = ref.id === selectedId;
  return refs.sort((a, b) => Number(b.id === selectedId) - Number(a.id === selectedId) ||
    Number(!!b.cinemaPreferred) - Number(!!a.cinemaPreferred) || Number(b.isDefault) - Number(a.isDefault));
}

// Preferences choose between verified, in-scope playback tracks. They do not
// choose subtitle packages, which still requires release matching by the agent.
export function rankPlaybackSubtitles(
  subtitles: readonly PlayerSubtitle[],
  preference: WebPlaybackPreferences["subtitles"],
) {
  const languageFirst = preference !== "preferred" && preference !== "embedded";
  const rank = (s: PlayerSubtitle) => {
    const variant = s.variant ?? subtitleVariant(s.language);
    const zh = variant === "zh" || variant === "bilingual" || variant === "hans" || variant === "hant";
    const explicit = s.userDefault ?? s.isDefault;
    return [
      !!s.cinemaPreferred,
      preference === "embedded" && !!s.embedded,
      preference === "preferred" && explicit,
      languageFirst && zh,
      !s.isForced,
      languageFirst && preference !== "zh" && variant === preference,
      explicit,
      !s.isHearingImpaired,
      zh,
      !!s.embedded,
      !!s.isDefault,
      variant !== "unknown",
    ];
  };
  const ranked = subtitles.filter((s) => s.ext !== "sup").map((s) => ({ s, priority: rank(s) }));
  ranked.sort((a, b) => {
    for (let i = 0; i < a.priority.length; i++) if (a.priority[i] !== b.priority[i]) return a.priority[i] ? -1 : 1;
    return 0;
  });
  return ranked.map(({ s }) => s);
}

export function subtitleMenu(tracks: readonly PlayerSubtitle[], selected: PlayerSubtitle | null) {
  const groups = new Map<string, PlayerSubtitle>();
  for (const track of tracks) {
    const label = subtitleLabel(track);
    if (track !== selected && (track.variant === "unknown" || track.isForced || groups.has(label))) continue;
    groups.set(label, track);
  }
  return [...groups.values()];
}
