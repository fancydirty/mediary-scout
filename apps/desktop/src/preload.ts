import { contextBridge, ipcRenderer } from "electron";

export interface DesktopMpvSubtitleRef {
  id: string;
  ext: string;
  displayTitle: string;
  language: string;
  isDefault?: boolean;
}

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

contextBridge.exposeInMainWorld("mediaryDesktop", {
  isDesktop: true,
  isMpvAvailable: (): Promise<{ available: boolean; binary: string | null; installHint: string }> =>
    ipcRenderer.invoke("mediary:mpv-status"),
  playWithMpv: (
    input: DesktopMpvPlayInput,
  ): Promise<{ ok: boolean; binary?: string; error?: string }> =>
    ipcRenderer.invoke("mediary:mpv-play", input),
  stopMpv: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("mediary:mpv-stop"),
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
