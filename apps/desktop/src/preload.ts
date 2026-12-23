import { contextBridge, ipcRenderer } from "electron";
import type { DevicePreferences } from "./device-preferences.js";
import type { MpvStructuredSubtitleRef } from "./mpv-subtitles.js";

export type DesktopMpvSubtitleRef = MpvStructuredSubtitleRef;

export interface DesktopMpvQueueItem {
  url: string;
  title: string;
  startSeconds?: number;
  knownDurationSeconds?: number;
  subtitles?: DesktopMpvSubtitleRef[];
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface DesktopMpvPlayInput {
  url: string;
  title: string;
  startSeconds?: number;
  knownDurationSeconds?: number;
  headers?: Record<string, string>;
  subtitleUrls?: string[];
  subtitles?: DesktopMpvSubtitleRef[];
  queue?: DesktopMpvQueueItem[];
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export interface DesktopMpvEvent {
  type: "started" | "progress" | "ended" | "error";
  title?: string;
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
  positionSeconds?: number;
  durationSeconds?: number;
  played?: boolean;
  paused?: boolean;
  reason?: string;
  message?: string;
}

// Each boot has a new loopback port and therefore a new localStorage origin.
// Restore the theme before the page's first paint, but respect in-window reloads.
try {
  if (!window.sessionStorage.getItem("mediary-theme-ready")) {
    window.localStorage.setItem("mediary-theme", process.argv.includes("--mediary-theme=obsidian") ? "obsidian" : "spotify");
    window.sessionStorage.setItem("mediary-theme-ready", "1");
  }
} catch {
  // The page still works if persistent browser storage is unavailable.
}
window.addEventListener("mediary-theme-change", event => {
  const theme: unknown = (event as CustomEvent).detail;
  if (theme === "spotify" || theme === "obsidian") ipcRenderer.send("mediary:theme", theme);
});

if (process.platform === "darwin") {
  window.addEventListener("DOMContentLoaded", () => {
    document.documentElement.dataset.mediaryTitlebar = "mac";
  }, { once: true });
}

ipcRenderer.on("mediary:playback-cutoff", () => {
  window.dispatchEvent(new CustomEvent("mediary:playback-cutoff"));
  if (navigator.mediaSession) {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = "none";
  }
  for (const element of document.querySelectorAll<HTMLMediaElement>("video,audio")) {
    element.pause();
    element.removeAttribute("src");
    element.load();
  }
  if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
});

contextBridge.exposeInMainWorld("mediaryDesktop", {
  isDesktop: true,
  getDevicePreferences: async (): Promise<DevicePreferences> =>
    ipcRenderer.invoke("mediary:get-device-preferences"),
  setDevicePreference: async (
    key: keyof DevicePreferences,
    value: boolean | number | string,
  ): Promise<DevicePreferences> =>
    ipcRenderer.invoke("mediary:set-device-preference", key, value),
  isMpvAvailable: (): Promise<{ available: boolean; binary: string | null; installHint: string }> =>
    ipcRenderer.invoke("mediary:mpv-status"),
  playWithMpv: (
    input: DesktopMpvPlayInput,
  ): Promise<{ ok: boolean; binary?: string; error?: string }> =>
    ipcRenderer.invoke("mediary:mpv-play", input),
  stopMpv: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("mediary:mpv-stop"),
  onPlaybackCutoff: (cb: () => void): (() => void) => {
    const listener = () => { cb(); };
    ipcRenderer.on("mediary:playback-cutoff", listener);
    return () => {
      ipcRenderer.removeListener("mediary:playback-cutoff", listener);
    };
  },
  onMpvEvent: (cb: (ev: DesktopMpvEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: DesktopMpvEvent) => {
      cb(payload);
    };
    ipcRenderer.on("mediary:mpv-event", listener);
    return () => {
      ipcRenderer.removeListener("mediary:mpv-event", listener);
    };
  },
});
