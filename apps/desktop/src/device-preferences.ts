import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { linkTarget } from "./external-links.js";

export interface DevicePreferences {
  openAtLogin: boolean;
  autoDownloadUpdates: boolean;
  keepRunning: boolean;
  speed: 1 | 1.25 | 1.5 | 2;
  subtitles: "preferred" | "zh" | "hans" | "hant" | "bilingual" | "embedded" | "off";
  subtitleSize: "sm" | "md" | "lg";
}

type LocalDevicePreferences = Omit<DevicePreferences, "openAtLogin">;
type PreferenceChange = {
  [K in keyof DevicePreferences]: { key: K; value: DevicePreferences[K] };
}[keyof DevicePreferences];

export const defaultLocalDevicePreferences: Readonly<LocalDevicePreferences> = {
  autoDownloadUpdates: true,
  keepRunning: true,
  speed: 1,
  subtitles: "preferred",
  subtitleSize: "md",
};

function isPlaybackSpeed(value: unknown): value is DevicePreferences["speed"] {
  return value === 1 || value === 1.25 || value === 1.5 || value === 2;
}

function isSubtitlePreference(value: unknown): value is DevicePreferences["subtitles"] {
  return value === "preferred" || value === "zh" || value === "hans" || value === "hant" ||
    value === "bilingual" || value === "embedded" || value === "off";
}

function isSubtitleSize(value: unknown): value is DevicePreferences["subtitleSize"] {
  return value === "sm" || value === "md" || value === "lg";
}

export function parseDevicePreferenceChange(key: unknown, value: unknown): PreferenceChange {
  switch (key) {
    case "openAtLogin":
    case "keepRunning":
    case "autoDownloadUpdates":
      if (typeof value === "boolean") return { key, value };
      break;
    case "speed":
      if (isPlaybackSpeed(value)) return { key, value };
      break;
    case "subtitles":
      if (isSubtitlePreference(value)) return { key, value };
      break;
    case "subtitleSize":
      if (isSubtitleSize(value)) return { key, value };
      break;
  }
  throw new Error("无效的本机偏好设置");
}

export function readLocalDevicePreferences(file: string): LocalDevicePreferences {
  const corruptDefaults: LocalDevicePreferences = {
    ...defaultLocalDevicePreferences,
    autoDownloadUpdates: false,
  };
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...defaultLocalDevicePreferences };
    }
    if (error instanceof SyntaxError) {
      return corruptDefaults;
    }
    throw error;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return corruptDefaults;
  }
  const record = stored as Record<string, unknown>;
  const { keepRunning, speed, subtitles, subtitleSize } = record;
  let autoDownloadUpdates = defaultLocalDevicePreferences.autoDownloadUpdates;
  if (Object.prototype.hasOwnProperty.call(record, "autoDownloadUpdates")) {
    autoDownloadUpdates = typeof record.autoDownloadUpdates === "boolean" ? record.autoDownloadUpdates : false;
  }
  return {
    autoDownloadUpdates,
    keepRunning: typeof keepRunning === "boolean" ? keepRunning : defaultLocalDevicePreferences.keepRunning,
    speed: isPlaybackSpeed(speed) ? speed : defaultLocalDevicePreferences.speed,
    subtitles: isSubtitlePreference(subtitles) ? subtitles : defaultLocalDevicePreferences.subtitles,
    subtitleSize: isSubtitleSize(subtitleSize) ? subtitleSize : defaultLocalDevicePreferences.subtitleSize,
  };
}

export function writeLocalDevicePreferences(file: string, preferences: LocalDevicePreferences): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(preferences)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Keep the original write error. */ }
    throw error;
  }
}

export function assertDevicePreferenceSender(
  event: { sender: object; senderFrame: { url: string } | null },
  appContents: { mainFrame: { url: string } } | undefined,
  serverBaseUrl: string | null,
): void {
  if (
    !serverBaseUrl || !appContents || event.sender !== appContents ||
    !event.senderFrame || event.senderFrame !== appContents.mainFrame ||
    linkTarget(event.senderFrame.url, new URL(serverBaseUrl).origin) !== "app"
  ) {
    throw new Error("本机偏好设置仅可在巡影主窗口访问");
  }
}
