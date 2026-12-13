interface DesktopMpvEvent {
  type: "started" | "progress" | "ended" | "error";
  title?: string;
  embyItemId?: string;
  positionSeconds?: number;
  durationSeconds?: number;
  played?: boolean;
  paused?: boolean;
  reason?: string;
  message?: string;
}

interface DesktopMpvBridge {
  isDesktop?: boolean;
  isMpvAvailable?: () => Promise<{ available: boolean; binary: string | null; installHint?: string }>;
  playWithMpv?: (input: {
    url: string;
    title: string;
    startSeconds?: number;
    knownDurationSeconds?: number;
    subtitleUrls?: string[];
    subtitles?: Array<{
      id: string;
      ext: string;
      displayTitle: string;
      language: string;
      isDefault?: boolean;
    }>;
    queue?: Array<{
      url: string;
      title: string;
      startSeconds?: number;
      knownDurationSeconds?: number;
      subtitles?: Array<{
        id: string;
        ext: string;
        displayTitle: string;
        language: string;
        isDefault?: boolean;
      }>;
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
  onMpvEvent?: (cb: (ev: DesktopMpvEvent) => void) => () => void;
}

export function getDesktopBridge(): DesktopMpvBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { mediaryDesktop?: DesktopMpvBridge };
  return w.mediaryDesktop ?? null;
}
