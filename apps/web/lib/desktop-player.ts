import type { CinemaInput, CinemaEdition } from "../../desktop/src/cinema-types";
import type { DesktopUpdateBridge } from "../../desktop/src/update-check";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { consecutiveEpisode, episodeInSeason, resumeSeconds } from "./episode-continuation";
import { normalizePlayableSource } from "../components/media-sheet/playback-target";
import type { WebPlaybackPreferences } from "./web-playback-preferences";

type SubtitleRef = Pick<MediaSheetSubtitle, "id" | "ext" | "displayTitle" | "language" | "isDefault"
  | "isForced" | "isHearingImpaired" | "variant" | "syncPending" | "cinemaPreferred" | "versionLabel"> & {
    origin?: "cinema" | "local" | "session";
  };

export interface DesktopMpvEvent {
  type: "started" | "progress" | "progress-saved" | "progress-save-failed" | "ended" | "error";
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
  autoDownloadUpdates?: boolean;
  keepRunning: boolean;
  speed: 1 | 1.25 | 1.5 | 2;
  subtitles: WebPlaybackPreferences["subtitles"];
  subtitleSize: "sm" | "md" | "lg";
}

interface DesktopMpvBridge extends Partial<DesktopUpdateBridge> {
  openHostEndpoint?: (scope: string, origin: string) => Promise<boolean>;
  getDevicePreferences?: () => Promise<DevicePreferences>;
  setDevicePreference?: (key: keyof DevicePreferences, value: boolean | number | string) => Promise<DevicePreferences>;
  isDesktop?: boolean;
  isMpvAvailable?: () => Promise<{ available: boolean; binary: string | null; installHint?: string }>;
  playWithMpv?: (input: {
    url: string;
    title: string;
    cinema?: CinemaInput;
    startSeconds?: number;
    knownDurationSeconds?: number;
    subtitleUrls?: string[];
    subtitles?: SubtitleRef[];
    preferredSubtitleId?: string;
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

/** Manual selection includes earlier seasons and episodes beyond a gap even
 * when automatic advance is off. Use the same adjacency evidence as the rail. */
export function desktopCinema(
  payload: MediaSheetResponse,
  overrides: Record<string, string>,
  preferredStorageId?: string,
): CinemaInput {
  const { view, progressByEpisode, playbackTokens } = payload;
  const episodes: CinemaInput["episodes"] = [];
  const history = Object.values(progressByEpisode);
  const seasons = view.kind === "tv" ? view.seasons : [];
  for (const season of view.kind === "tv" ? seasons : [{ seasonNumber: 1, episodes: [view] }]) {
    const { seasonNumber } = season;
    for (const row of season.episodes) {
      const itemId = row.embyItemId;
      const episodeNumber = "episodeCode" in row ? episodeInSeason(row.episodeCode, seasonNumber) : 1;
      if (!itemId || !episodeNumber || !playbackTokens[itemId] || !row.obtained || row.allMissingOnDrive) continue;
      const editions = (row.driveBadges ?? []).flatMap((badge): CinemaEdition[] => {
        const normalized = normalizePlayableSource(badge);
        if (!normalized) return [];
        return [{
          mediaSourceId: normalized.mediaSourceId,
          storageId: normalized.storageId,
          brandLabel: normalized.brandLabel,
          quality: normalized.quality,
          sizeBytes: normalized.sizeBytes,
          ...(normalized.multipart && { multipart: true }),
          ...(normalized.codec ? { codec: normalized.codec } : {}),
          ...(normalized.hdr ? { hdr: normalized.hdr } : {}),
          ...(normalized.durationSeconds !== undefined ? { durationSeconds: normalized.durationSeconds } : {}),
          ...(normalized.durationDiffSeconds !== undefined ? { durationDiffSeconds: normalized.durationDiffSeconds } : {}),
          ...(normalized.cutEvidence ? { cutEvidence: normalized.cutEvidence } : {}),
          ...(normalized.audioSummary ? { audioSummary: normalized.audioSummary } : {}),
        }];
      });
      const key = `${seasonNumber}:${episodeNumber}`;
      const preferredSourceId = overrides[key];
      episodes.push({ itemId, seasonNumber, episodeNumber, editions,
        title: "realTitle" in row ? row.realTitle ?? "" : "",
        runtimeMinutes: "runtimeMinutes" in row ? row.runtimeMinutes ?? null : null,
        still: "stillPath" in row ? row.stillPath ?? null : null,
        startSeconds: resumeSeconds(progressByEpisode[key]),
        ...(preferredSourceId ? { preferredSourceId } : {}) });
    }
  }
  if (view.kind === "tv") {
    episodes.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
    for (const [i, episode] of episodes.entries()) {
      const adjacent = episodes[i+1];
      if (!adjacent || !episode.seasonNumber) continue;
      // Only a season boundary needs a scan for finale evidence.
      const next = adjacent.seasonNumber === episode.seasonNumber
        ? { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber + 1 }
        : consecutiveEpisode(episode, seasons, history);
      if (next?.seasonNumber === adjacent.seasonNumber && next.episodeNumber === adjacent.episodeNumber) {
        episode.nextItemId = adjacent.itemId;
      }
    }
  }
  return {
    title: view.title,
    autoplayNext: payload.autoplayNext !== false,
    ...(preferredStorageId ? { preferredStorageId } : {}),
    episodes,
  };
}

export function getDesktopBridge(): DesktopMpvBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { mediaryDesktop?: DesktopMpvBridge };
  return w.mediaryDesktop ?? null;
}
