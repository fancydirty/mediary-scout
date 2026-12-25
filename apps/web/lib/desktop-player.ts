import type { MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import type { WebPlaybackPreferences } from "./web-playback-preferences";

type SubtitleRef = Pick<MediaSheetSubtitle, "id" | "ext" | "displayTitle" | "language" | "isDefault"
  | "isForced" | "isHearingImpaired" | "variant">;

export interface DesktopMpvEvent {
  type: "started" | "progress" | "progress-saved" | "ended" | "error";
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumber?: number;
  clientSessionId?: string;
  receipt?: import("@media-track/workflow").PlaybackReceipt;
  title?: string;
  embyItemId?: string;
  positionSeconds?: number;
  durationSeconds?: number;
  played?: boolean;
  paused?: boolean;
  reason?: string;
  message?: string;
}

export interface DevicePreferences {
  openAtLogin: boolean;
  keepRunning: boolean;
  speed: 1 | 1.25 | 1.5 | 2;
  subtitles: WebPlaybackPreferences["subtitles"];
  subtitleSize: "sm" | "md" | "lg";
}

interface DesktopMpvBridge {
  getDevicePreferences?: () => Promise<DevicePreferences>;
  setDevicePreference?: (key: keyof DevicePreferences, value: boolean | number | string) => Promise<DevicePreferences>;
  isDesktop?: boolean;
  isMpvAvailable?: () => Promise<{ available: boolean; binary: string | null; installHint?: string }>;
  playWithMpv?: (input: {
    url: string;
    title: string;
    startSeconds?: number;
    knownDurationSeconds?: number;
    subtitleUrls?: string[];
    subtitles?: SubtitleRef[];
    queue?: Array<{
      url: string;
      title: string;
      startSeconds?: number;
      knownDurationSeconds?: number;
      subtitles?: SubtitleRef[];
      embyItemId?: string;
      tmdbId?: number;
      mediaType?: "movie" | "tv" | "anime";
      seasonNumber?: number;
      episodeNumber?: number;
    }>;
    embyItemId?: string;
    tmdbId?: number;
    mediaType?: "movie" | "tv" | "anime";
    seasonNumber?: number;
    episodeNumber?: number;
  }) => Promise<{ ok: boolean; binary?: string; error?: string }>;
  stopMpv?: () => Promise<{ ok: boolean }>;
  onPlaybackCutoff?: (cb: () => void) => () => void;
  onMpvEvent?: (cb: (ev: DesktopMpvEvent) => void) => () => void;
}

export function getDesktopBridge(): DesktopMpvBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { mediaryDesktop?: DesktopMpvBridge };
  return w.mediaryDesktop ?? null;
}
