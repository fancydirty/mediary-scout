const STORAGE_KEY = "mediary.webPlayer.subPrefs.v1";

export type WebPlaybackPreferences = {
  speed: 1 | 1.25 | 1.5 | 2;
  subtitles: "preferred" | "zh" | "hans" | "hant" | "bilingual" | "embedded" | "off";
  subtitleSize: "sm" | "md" | "lg";
  autoplayNext: boolean;
};

interface WebPlayerPreferences {
  speed: WebPlaybackPreferences["speed"];
  subtitleLanguage: Exclude<WebPlaybackPreferences["subtitles"], "off">;
  size: WebPlaybackPreferences["subtitleSize"];
  autoplayNext: boolean;
  preferStyledAss: boolean;
  disabled: boolean;
}

type PlayerSubtitlePatch = Partial<Pick<WebPlayerPreferences, "size" | "preferStyledAss" | "disabled">>;

function readRecord(storage: Storage): Record<string, unknown> {
  const raw = storage.getItem(STORAGE_KEY);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function normalize(record: Record<string, unknown>): WebPlayerPreferences {
  const { speed, subtitles, size, autoplayNext, preferStyledAss, disabled } = record;
  return {
    speed: speed === 1.25 || speed === 1.5 || speed === 2 ? speed : 1,
    subtitleLanguage: subtitles === "zh" || subtitles === "hans" || subtitles === "hant" ||
      subtitles === "bilingual" || subtitles === "embedded" ? subtitles : "preferred",
    size: size === "sm" || size === "lg" ? size : "md",
    autoplayNext: autoplayNext !== false,
    preferStyledAss: preferStyledAss !== false,
    disabled: disabled === true,
  };
}

function playbackPreferences(prefs: WebPlayerPreferences): WebPlaybackPreferences {
  return {
    speed: prefs.speed,
    subtitles: prefs.disabled ? "off" : prefs.subtitleLanguage,
    subtitleSize: prefs.size,
    autoplayNext: prefs.autoplayNext,
  };
}

export function readWebPlayerPreferences(): WebPlayerPreferences {
  try {
    if (typeof window !== "undefined") return normalize(readRecord(window.localStorage));
  } catch {
    // Playback can continue with the original defaults when storage is inaccessible.
  }
  return normalize({});
}

function updateRecord(patch: Record<string, unknown>): WebPlayerPreferences {
  if (typeof window === "undefined") throw new Error("浏览器本机偏好设置不可用");
  const storage = window.localStorage;
  const next = { ...readRecord(storage), ...patch };
  storage.setItem(STORAGE_KEY, JSON.stringify(next));
  return normalize(next);
}

export function readWebPlaybackPreferences(): WebPlaybackPreferences {
  return playbackPreferences(readWebPlayerPreferences());
}

export function saveWebPlaybackPreferences(patch: Partial<WebPlaybackPreferences>): WebPlaybackPreferences {
  const { speed, subtitles, subtitleSize, autoplayNext } = patch;
  return playbackPreferences(updateRecord({
    ...(speed !== undefined ? { speed } : {}),
    ...(autoplayNext !== undefined ? { autoplayNext } : {}),
    ...(subtitleSize !== undefined ? { size: subtitleSize } : {}),
    ...(subtitles !== undefined ? { disabled: subtitles === "off" } : {}),
    // Keep the last language so the existing player's subtitle toggle can restore it.
    ...(subtitles !== undefined && subtitles !== "off" ? { subtitles } : {}),
  }));
}

export function saveWebPlayerSubtitlePreferences(patch: PlayerSubtitlePatch): void {
  updateRecord(patch);
}
