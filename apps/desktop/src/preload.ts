import { contextBridge, ipcRenderer } from "electron";
import type { DevicePreferences } from "./device-preferences.js";
import type { MpvStructuredSubtitleRef } from "./mpv-subtitles.js";
import type { DesktopUpdateBridge, DesktopUpdateState } from "./update-check.js";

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
  cinema?: import("./cinema-types.js").CinemaInput;
  startSeconds?: number;
  knownDurationSeconds?: number;
  headers?: Record<string, string>;
  subtitleUrls?: string[];
  subtitles?: DesktopMpvSubtitleRef[];
  preferredSubtitleId?: string;
  queue?: DesktopMpvQueueItem[];
  embyItemId?: string;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
}

export type DesktopMpvEvent = import("./mpv-player.js").MpvUiEvent;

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

const updates: DesktopUpdateBridge = {
  supportsVerifiedUpdates: process.platform === "darwin",
  getDesktopUpdateState: () => ipcRenderer.invoke("mediary:get-desktop-update-state"),
  checkDesktopUpdate: () => ipcRenderer.invoke("mediary:check-desktop-update"),
  applyDesktopUpdate: () => ipcRenderer.invoke("mediary:apply-desktop-update"),
  onDesktopUpdateState(cb) {
    const listener = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState) => cb(state);
    ipcRenderer.on("mediary:desktop-update-state", listener);
    return () => { ipcRenderer.removeListener("mediary:desktop-update-state", listener); };
  },
};

contextBridge.exposeInMainWorld("mediaryDesktop", {
  isDesktop: true,
  ...updates,
  openHostEndpoint: (scope: string, origin: string): Promise<boolean> =>
    ipcRenderer.invoke("mediary:open-host-endpoint", scope, origin),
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
