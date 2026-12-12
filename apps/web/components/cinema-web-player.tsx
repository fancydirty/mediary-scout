"use client";

import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref, type SyntheticEvent } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Container,
  FullscreenButton,
  MuteButton,
  PiPButton,
  PlayButton,
  Time,
  TimeSlider,
  VolumeSlider,
} from "@videojs/react";
import { Video, VideoPlayer } from "@videojs/react/video";
import {
  PLAYBACK_RESUME_MIN_SECONDS,
  shouldResetResumeOnStartup,
} from "@media-track/workflow/playback-thresholds";
import {
  AlertTriangle,
  Captions,
  ChevronDown,
  Copy,
  ExternalLink,
  Maximize,
  Minimize,
  MonitorPlay,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type ASS from "assjs";
import type { MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { copyPlaybackAddress, EXTERNAL_PLAYERS, externalPlayerHref, type ExternalPlayer } from "../lib/player-handoff";
import { formatSourceLabel, handleSourceMenuNavigation } from "./media-sheet/playback-target";
import { Button } from "./ui/button";

const SUB_PREFS_KEY = "mediary.webPlayer.subPrefs.v1";
const SUB_OFFSETS_KEY = "mediary.webPlayer.subOffsets.v1";
const SUB_OFFSET_MIN = -180;
const SUB_OFFSET_MAX = 180;
const SUB_OFFSET_MAX_ENTRIES = 100;
const AUTO_ADVANCE_SECONDS = 5;
const MAX_AUTO_NETWORK_RETRIES = 2;
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

// React portals still bubble to Video.js, whose pointerup focuses the player
// and dismisses the popover before click. Leave pointerdown alone: Radix needs
// it to reach its document listener to reset outside-click tracking.
const stopPlayerEvent = (event: SyntheticEvent) => event.stopPropagation();
const popoverEvents = {
  onPointerUp: stopPlayerEvent,
  onMouseDown: stopPlayerEvent,
  onMouseUp: stopPlayerEvent,
  onClick: stopPlayerEvent,
  onWheel: stopPlayerEvent,
  onTouchMove: stopPlayerEvent,
};

type SubtitleSize = "sm" | "md" | "lg";

interface SavedSubPrefs {
  size: SubtitleSize;
  preferStyledAss: boolean;
  disabled: boolean;
}

export interface CinemaWebPlayerSyncInfo {
  seasonNumber: number;
  episodeNumber: number;
  positionSeconds: number;
  durationSeconds: number;
  played?: boolean | undefined;
  progressPercent?: number;
  remainingMinutes?: number;
}

export interface CinemaWebPlayerNextEpisode {
  label: string;
  title: string;
  onPlay: () => void;
}

export interface MediaSourceOption {
  mediaSourceId: string;
  storageId: string;
  label: string;
  brandLabel: string;
  quality: string | null;
  sizeBytes: number | null;
}

export interface CinemaWebPlayerHandle {
  selectSource: (mediaSourceId: string) => boolean;
  flushProgress: (notifyUi?: boolean) => void;
}

export interface CinemaWebPlayerProps {
  ref?: Ref<CinemaWebPlayerHandle>;
  itemId: string;
  url: string;
  title: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  seasonNumber: number;
  episodeNumber: number;
  startSeconds: number;
  subtitles: MediaSheetSubtitle[];
  sources?: MediaSourceOption[];
  activeMediaSourceId?: string | undefined;
  onSelectSource?: (mediaSourceId: string) => void;
  preferredSubSelection?: { id: string; seq: number } | null | undefined;
  isDemo: boolean;
  desktopMpvReady: boolean;
  nextEpisode?: CinemaWebPlayerNextEpisode | null | undefined;
  onClose: () => void;
  onDesktopHandoff: (liveSeconds: number) => void;
  onProgressSynced?: (info: CinemaWebPlayerSyncInfo) => void;
  onToast?: (msg: string) => void;
}

function clampSubOffset(val: number): number {
  const clamped = Math.max(SUB_OFFSET_MIN, Math.min(SUB_OFFSET_MAX, val));
  return Math.round(clamped * 100) / 100;
}

function loadSubPrefs(): SavedSubPrefs {
  if (typeof window === "undefined") {
    return { size: "md", preferStyledAss: true, disabled: false };
  }
  try {
    const raw = window.localStorage.getItem(SUB_PREFS_KEY);
    if (!raw) return { size: "md", preferStyledAss: true, disabled: false };
    const parsed = JSON.parse(raw) as Partial<SavedSubPrefs>;
    return {
      size: parsed.size === "sm" || parsed.size === "lg" ? parsed.size : "md",
      preferStyledAss: parsed.preferStyledAss !== false,
      disabled: parsed.disabled === true,
    };
  } catch {
    return { size: "md", preferStyledAss: true, disabled: false };
  }
}

function saveSubPrefs(prefs: SavedSubPrefs): void {
  try {
    window.localStorage.setItem(SUB_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function loadSubOffsetForId(subId: string | null): number {
  if (!subId || typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(SUB_OFFSETS_KEY);
    if (!raw) return 0;
    const map = JSON.parse(raw) as Record<string, number>;
    const val = map[subId];
    return typeof val === "number" && Number.isFinite(val) ? clampSubOffset(val) : 0;
  } catch {
    return 0;
  }
}

function saveSubOffsetForId(subId: string | null, offset: number): void {
  if (!subId || typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(SUB_OFFSETS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    const entries = Object.entries(parsed).filter(([k]) => k !== subId);
    if (Math.abs(offset) >= 0.001) {
      entries.push([subId, clampSubOffset(offset)]);
    }
    const trimmed = entries.slice(-SUB_OFFSET_MAX_ENTRIES);
    window.localStorage.setItem(SUB_OFFSETS_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // ignore storage quota errors
  }
}

function formatTimeLabel(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function CinemaWebPlayer({
  ref,
  itemId,
  url,
  title,
  tmdbId,
  mediaType,
  seasonNumber,
  episodeNumber,
  startSeconds,
  subtitles,
  sources,
  activeMediaSourceId,
  onSelectSource,
  preferredSubSelection,
  isDemo,
  desktopMpvReady,
  nextEpisode,
  onClose,
  onDesktopHandoff,
  onProgressSynced,
  onToast,
}: CinemaWebPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLTrackElement | null>(null);
  const assOverlayRef = useRef<HTMLDivElement | null>(null);
  const fullscreenShellRef = useRef<HTMLDivElement | null>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [handoffOpen, setHandoffOpen] = useState(false);

  useEffect(() => {
    fullscreenShellRef.current?.focus({ preventScroll: true });
  }, [itemId]);

  useEffect(() => {
    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const fsEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
      const shell = fullscreenShellRef.current;
      setIsFullscreen(Boolean(fsEl && (!shell || fsEl === shell || shell.contains(fsEl) || fsEl.contains(shell))));
    };
    onFsChange();
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, []);

  const assInstanceRef = useRef<ASS | null>(null);

  // Lossless WebVTT cue origin storage so negative offsets + Reset never corrupt cues near 0s.
  const originalCueTimesRef = useRef<WeakMap<TextTrackCue, { start: number; end: number }>>(new WeakMap());

  // Startup seek race & recovery refs
  const readyToSyncRef = useRef<boolean>(startSeconds < PLAYBACK_RESUME_MIN_SECONDS);
  const pendingInitialSeekRef = useRef<number | null>(null);
  const pendingRecoverySeekRef = useRef<number | null>(null);
  const pendingSourceSwitchRef = useRef<{ itemId: string; mediaSourceId: string; wasPlaying: boolean } | null>(null);
  const lastKnownGoodPosRef = useRef<number>(startSeconds);
  const lastSyncAtRef = useRef<number>(Date.now());
  const lastFlushedKeyRef = useRef<string>("");
  const autoRetryCountRef = useRef<number>(0);
  const activePlayTicksRef = useRef<number>(0);
  const dismissedProbesRef = useRef<Set<string>>(new Set());
  const nextEpisodeRef = useRef<CinemaWebPlayerNextEpisode | null | undefined>(nextEpisode);
  nextEpisodeRef.current = nextEpisode;

  // Timers (all cleaned on source change & unmount)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const vttRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [prefs, setPrefs] = useState<SavedSubPrefs>(() => loadSubPrefs());
  const playableSubs = useMemo(() => subtitles.filter((s) => s.ext !== "sup"), [subtitles]);
  const bitmapSubs = useMemo(() => subtitles.filter((s) => s.ext === "sup"), [subtitles]);

  const defaultSubId = useMemo(
    () => (playableSubs.find((s) => s.isDefault) ?? playableSubs[0])?.id ?? null,
    [playableSubs],
  );

  const [selectedSubId, setSelectedSubId] = useState<string | null>(() =>
    prefs.disabled ? null : defaultSubId,
  );
  const [subOffsetSec, setSubOffsetSec] = useState<number>(() =>
    loadSubOffsetForId(prefs.disabled ? null : defaultSubId),
  );
  const subOffsetRef = useRef<number>(subOffsetSec);
  subOffsetRef.current = subOffsetSec;

  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [shouldAutoPlay, setShouldAutoPlay] = useState(true);
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const [reload, setReload] = useState<{ url: string; nonce: number } | null>(null);
  const reloadStream = () => setReload((prev) => ({ url, nonce: prev?.url === url ? prev.nonce + 1 : 1 }));
  const [resumeBannerSeconds, setResumeBannerSeconds] = useState<number | null>(null);
  const [autoAdvanceCountdown, setAutoAdvanceCountdown] = useState<number | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    kind: "network" | "codec" | "silent" | "black";
    message: string;
  } | null>(null);

  const selectedSub = useMemo(
    () => playableSubs.find((s) => s.id === selectedSubId) ?? null,
    [playableSubs, selectedSubId],
  );
  const useAssRenderer = Boolean(
    selectedSub && (selectedSub.ext === "ass" || selectedSub.ext === "ssa") && prefs.preferStyledAss,
  );
  const useNativeVtt = Boolean(selectedSub && !useAssRenderer);

  const updatePrefs = useCallback((patch: Partial<SavedSubPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveSubPrefs(next);
      return next;
    });
  }, []);

  const updateSubOffset = useCallback(
    (updater: number | ((prev: number) => number)) => {
      setSubOffsetSec((prev) => {
        const raw = typeof updater === "function" ? updater(prev) : updater;
        const clamped = clampSubOffset(raw);
        saveSubOffsetForId(selectedSubId, clamped);
        return clamped;
      });
    },
    [selectedSubId],
  );

  const clearTransientTimers = useCallback(() => {
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
    if (seekFallbackTimerRef.current) {
      clearTimeout(seekFallbackTimerRef.current);
      seekFallbackTimerRef.current = null;
    }
    if (vttRefreshTimerRef.current) {
      clearTimeout(vttRefreshTimerRef.current);
      vttRefreshTimerRef.current = null;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  // Reset a new stream before its first media event, but retain position and captions on a source switch.
  const prefsDisabledRef = useRef<boolean>(prefs.disabled);
  prefsDisabledRef.current = prefs.disabled;
  const defaultSubIdRef = useRef<string | null>(defaultSubId);
  defaultSubIdRef.current = defaultSubId;

  useLayoutEffect(() => {
    clearTransientTimers();
    const pendingSwitch = pendingSourceSwitchRef.current;
    const isSourceSwitch = pendingSwitch?.itemId === itemId && pendingSwitch.mediaSourceId === activeMediaSourceId;
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    setControlsVisible(true);
    readyToSyncRef.current = !isSourceSwitch && startSeconds < PLAYBACK_RESUME_MIN_SECONDS;
    pendingInitialSeekRef.current = null;
    if (!isSourceSwitch) {
      pendingRecoverySeekRef.current = null;
      pendingSourceSwitchRef.current = null;
      lastKnownGoodPosRef.current = startSeconds;
    }
    lastSyncAtRef.current = Date.now();
    lastFlushedKeyRef.current = "";
    autoRetryCountRef.current = 0;
    activePlayTicksRef.current = 0;
    dismissedProbesRef.current.clear();
    setErrorBanner(null);
    setResumeBannerSeconds(null);
    setAutoAdvanceCountdown(null);

    if (!isSourceSwitch) {
      const nextSub = prefsDisabledRef.current ? null : defaultSubIdRef.current;
      setSelectedSubId(nextSub);
      setSubOffsetSec(loadSubOffsetForId(nextSub));
      setShouldAutoPlay(true);
    }
  }, [itemId, url, startSeconds, activeMediaSourceId, clearTransientTimers]);

  // Keep selectedSubId valid when `subtitles` list updates asynchronously without overriding explicit user selection
  useEffect(() => {
    if (selectedSubId && !playableSubs.some((s) => s.id === selectedSubId)) {
      const fallback = prefsDisabledRef.current ? null : defaultSubId;
      setSelectedSubId(fallback);
      setSubOffsetSec(loadSubOffsetForId(fallback));
    }
  }, [playableSubs, selectedSubId, defaultSubId]);

  // Honor explicit subtitle switch requests initiated from the parent detail sheet
  const lastAppliedSubSelectionSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!preferredSubSelection || preferredSubSelection.seq <= lastAppliedSubSelectionSeqRef.current) return;
    if (!playableSubs.some((s) => s.id === preferredSubSelection.id)) return;
    lastAppliedSubSelectionSeqRef.current = preferredSubSelection.seq;
    setSelectedSubId(preferredSubSelection.id);
    setSubOffsetSec(loadSubOffsetForId(preferredSubSelection.id));
    updatePrefs({ disabled: false });
  }, [preferredSubSelection, playableSubs, updatePrefs]);

  const getLiveSeconds = useCallback(() => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.currentTime)) return startSeconds;
    return Math.max(0, v.currentTime);
  }, [startSeconds]);

  const selectPlaybackSource = (mediaSourceId: string): boolean => {
    if (!onSelectSource || !sources?.some((source) => source.mediaSourceId === mediaSourceId)) return false;
    if (mediaSourceId === (pendingSourceSwitchRef.current?.mediaSourceId ?? activeMediaSourceId ?? sources[0]?.mediaSourceId)) return true;
    const video = videoRef.current;
    const pending = pendingSourceSwitchRef.current;
    const livePos = pendingRecoverySeekRef.current ?? pendingInitialSeekRef.current ?? getLiveSeconds();
    const wasPlaying = pending?.wasPlaying ?? Boolean(video && !video.paused && !video.ended);
    pendingSourceSwitchRef.current = { itemId, mediaSourceId, wasPlaying };
    pendingRecoverySeekRef.current = livePos;
    lastKnownGoodPosRef.current = livePos;
    readyToSyncRef.current = false;
    setShouldAutoPlay(wasPlaying);
    onSelectSource(mediaSourceId);
    return true;
  };

  const emitLocalProgressSync = useCallback(
    (positionSeconds: number, durationSeconds: number, explicitPlayed?: boolean) => {
      onProgressSynced?.({
        seasonNumber,
        episodeNumber,
        positionSeconds,
        durationSeconds,
        ...(explicitPlayed !== undefined ? { played: explicitPlayed } : {}),
      });
    },
    [episodeNumber, onProgressSynced, seasonNumber],
  );

  const sendProgress = useCallback(
    (
      event: "timeupdate" | "pause" | "seek" | "ended" | "close",
      options?: { keepalive?: boolean; explicitPlayed?: boolean; force?: boolean; notifyUi?: boolean },
    ) => {
      if (isDemo) return;
      const v = videoRef.current;
      if (!v) return;
      if (!readyToSyncRef.current && event !== "ended") return;

      const positionSeconds = Number.isFinite(v.currentTime) ? Math.max(0, v.currentTime) : 0;
      const durationSeconds = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      if (durationSeconds <= 0 && event !== "ended") return;

      const now = Date.now();
      if (event === "timeupdate" && !options?.force && now - lastSyncAtRef.current < 10_000) {
        return;
      }

      // Deduplicate rapid close/visibilitychange/unmount flushes within 1.5s at same timestamp
      const dedupKey = `${Math.floor(positionSeconds)}:${event === "ended" ? "end" : "pos"}`;
      if (options?.keepalive && dedupKey === lastFlushedKeyRef.current && now - lastSyncAtRef.current < 1_500) {
        return;
      }
      lastSyncAtRef.current = now;
      if (options?.keepalive) {
        lastFlushedKeyRef.current = dedupKey;
      }

      const payload = JSON.stringify({
        tmdbId,
        mediaType,
        seasonNumber,
        episodeNumber,
        positionSeconds,
        durationSeconds,
        event,
        clientTimestampMs: now,
        ...(options?.explicitPlayed !== undefined ? { played: options.explicitPlayed } : {}),
      });

      if (options?.keepalive) {
        if (options.notifyUi) {
          emitLocalProgressSync(positionSeconds, durationSeconds, options.explicitPlayed);
        }
        const sendFallbackBeacon = () => {
          if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
            navigator.sendBeacon("/api/playback/progress", new Blob([payload], { type: "application/json" }));
          }
        };
        try {
          void fetch("/api/playback/progress", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
            keepalive: true,
          })
            .then((res) => {
              if (!res.ok) sendFallbackBeacon();
            })
            .catch(() => {
              sendFallbackBeacon();
            });
        } catch {
          sendFallbackBeacon();
        }
        return;
      }

      void fetch("/api/playback/progress", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      })
        .then(async (res) => {
          if (!res.ok) return;
          const json = (await res.json().catch(() => ({}))) as {
            played?: boolean;
            progressPercent?: number;
            remainingMinutes?: number;
          };
          onProgressSynced?.({
            seasonNumber,
            episodeNumber,
            positionSeconds,
            durationSeconds,
            played: Boolean(json.played ?? options?.explicitPlayed),
            ...(typeof json.progressPercent === "number" ? { progressPercent: json.progressPercent } : {}),
            ...(typeof json.remainingMinutes === "number" ? { remainingMinutes: json.remainingMinutes } : {}),
          });
        })
        .catch(() => undefined);
    },
    [emitLocalProgressSync, episodeNumber, isDemo, mediaType, onProgressSynced, seasonNumber, tmdbId],
  );

  useImperativeHandle(ref, () => ({
    selectSource: selectPlaybackSource,
    flushProgress: (notifyUi = false) => {
      if (!videoRef.current?.ended) sendProgress("close", { keepalive: true, force: true, notifyUi });
    },
  }));

  const flushLatestProgress = useEffectEvent(() => sendProgress("close", { keepalive: true, force: true }));
  // Navigation in the sheet flushes the previous item before changing src. Global event
  // listeners read the current item instead of flushing stale closures on episode changes.
  useEffect(() => {
    const onPageHide = (e: PageTransitionEvent) => {
      if (!e.persisted) {
        flushLatestProgress();
      }
    };
    const onVisChange = () => {
      if (document.visibilityState === "hidden") {
        flushLatestProgress();
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisChange);
      flushLatestProgress();
      clearTransientTimers();
    };
  }, [clearTransientTimers]);

  // Mount/unmount `assjs` for styled ASS/SSA anime subtitles (pure MIT, native browser CJK fonts)
  useEffect(() => {
    let cancelled = false;
    let pendingMetaListener: (() => void) | null = null;
    if (assInstanceRef.current) {
      try {
        assInstanceRef.current.destroy();
      } catch {
        // ignore cleanup error
      }
      assInstanceRef.current = null;
    }

    if (!useAssRenderer || !selectedSub) return;
    const videoEl = videoRef.current;
    const containerEl = assOverlayRef.current;
    if (!videoEl || !containerEl) return;

    const triggerAssResize = () => {
      const inst = assInstanceRef.current;
      if (!inst) return;
      try {
        // `assjs` exposes `#resize()` through the `resampling` setter when value changes.
        inst.resampling = "video_width";
        inst.resampling = "video_height";
      } catch {
        // ignore resize error
      }
    };

    void (async () => {
      try {
        const [assMod, res] = await Promise.all([
          import("assjs"),
          fetch(`/api/subtitles/${encodeURIComponent(selectedSub.id)}?format=ass`),
        ]);
        if (cancelled) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const assContent = await res.text();
        if (cancelled || !videoRef.current || !assOverlayRef.current) return;
        const ASSCtor = assMod.default;

        const mountInstance = () => {
          if (cancelled || !videoRef.current || !assOverlayRef.current) return;
          if (assInstanceRef.current) {
            try {
              assInstanceRef.current.destroy();
            } catch {
              // ignore
            }
            assInstanceRef.current = null;
          }
          const v = videoRef.current;
          const instance = new ASSCtor(assContent, v, {
            container: assOverlayRef.current,
            resampling: "video_height",
          });
          // Apply the live ref offset so edits made while fetching are never dropped.
          instance.delay = subOffsetRef.current;
          assInstanceRef.current = instance;
          // Critical fix for `assjs` (`src/index.js:134-152`): if `<video>` is already playing
          // when `new ASS()` mounts asynchronously (autoPlay or mid-playback track switch),
          // `assjs` only draws a single frame and waits for `playing` before starting `requestFrame`.
          // Dispatching `playing` starts its animation loop immediately!
          if (!v.paused && !v.ended) {
            v.dispatchEvent(new Event("playing"));
          }
        };

        // Wait for `loadedmetadata` when videoWidth/videoHeight are still 0 so `assjs` computes exact `layoutRes`.
        if (videoRef.current.readyState >= 1 && videoRef.current.videoWidth > 0) {
          mountInstance();
        } else {
          const onMeta = () => {
            pendingMetaListener = null;
            mountInstance();
          };
          pendingMetaListener = onMeta;
          videoRef.current.addEventListener("loadedmetadata", onMeta, { once: true });
        }
      } catch {
        if (!cancelled) {
          updatePrefs({ preferStyledAss: false });
          onToast?.("特效字幕加载失败，已自动切换为简洁字幕");
        }
      }
    })();

    videoEl.addEventListener("resize", triggerAssResize);

    return () => {
      cancelled = true;
      if (pendingMetaListener) {
        videoEl.removeEventListener("loadedmetadata", pendingMetaListener);
        pendingMetaListener = null;
      }
      videoEl.removeEventListener("resize", triggerAssResize);
      if (assInstanceRef.current) {
        try {
          assInstanceRef.current.destroy();
        } catch {
          // ignore
        }
        assInstanceRef.current = null;
      }
    };
  }, [selectedSub, useAssRenderer, onToast, updatePrefs]);

  // Apply lossless absolute subtitle offset to native WebVTT `<track>` (with Jellyfin Firefox activeCue fix)
  const applyVttOffsetToTrack = useCallback((track: TextTrack, targetOffset: number) => {
    if (!track.cues || track.cues.length === 0) return;
    track.mode = "hidden";
    const cues = Array.from(track.cues);
    const originMap = originalCueTimesRef.current;
    for (const cue of cues) {
      let orig = originMap.get(cue);
      if (!orig) {
        orig = { start: cue.startTime, end: cue.endTime };
        originMap.set(cue, orig);
      }
      const nextStart = Math.max(0, orig.start + targetOffset);
      const nextEnd = Math.max(nextStart + 0.05, orig.end + targetOffset);
      cue.startTime = nextStart;
      cue.endTime = nextEnd;
    }
    // Jellyfin Web Firefox workaround: toggle disabled -> showing next tick to clear stale active cues
    track.mode = "disabled";
    if (vttRefreshTimerRef.current) clearTimeout(vttRefreshTimerRef.current);
    vttRefreshTimerRef.current = setTimeout(() => {
      vttRefreshTimerRef.current = null;
      if (track.mode === "disabled") {
        track.mode = "showing";
      }
    }, 0);
  }, []);

  useEffect(() => {
    if (useAssRenderer && assInstanceRef.current) {
      assInstanceRef.current.delay = subOffsetSec;
      return;
    }
    if (useNativeVtt && trackRef.current?.track) {
      const track = trackRef.current.track;
      if (track.cues && track.cues.length > 0) {
        applyVttOffsetToTrack(track, subOffsetSec);
      }
    }
  }, [subOffsetSec, useAssRenderer, useNativeVtt, applyVttOffsetToTrack]);

  // Sync `<track>` visibility strictly via `trackRef` (immune to embedded container tracks)
  useEffect(() => {
    const v = videoRef.current;
    const managedTrack = trackRef.current?.track ?? null;
    if (v) {
      for (let i = 0; i < v.textTracks.length; i += 1) {
        const track = v.textTracks[i]!;
        track.mode = useNativeVtt && managedTrack && track === managedTrack ? "showing" : "disabled";
      }
    }
  }, [useNativeVtt, selectedSub?.id]);

  // Runtime Chrome silent-MKV (AC3/DTS/TrueHD) & black-screen HEVC/DV health probe
  useEffect(() => {
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.readyState < 3) return;
      activePlayTicksRef.current += 2;
      if (errorBanner || activePlayTicksRef.current < 4) return;

      if ((v.videoWidth === 0 || v.videoHeight === 0) && !dismissedProbesRef.current.has("black")) {
        setErrorBanner({
          kind: "black",
          message: "检测到画面黑屏（浏览器可能不支持 HEVC 10-bit 或杜比视界），建议一键切换桌面/外部播放器续播。",
        });
        return;
      }

      if (!v.muted && v.volume > 0 && !dismissedProbesRef.current.has("silent")) {
        const ext = v as HTMLVideoElement & {
          webkitAudioDecodedByteCount?: number;
          mozHasAudio?: boolean;
          audioTracks?: { length: number };
        };
        const silentWebkit =
          typeof ext.webkitAudioDecodedByteCount === "number" && ext.webkitAudioDecodedByteCount === 0;
        const silentMoz = ext.mozHasAudio === false;
        const silentSafari = ext.audioTracks !== undefined && ext.audioTracks.length === 0;
        if (silentWebkit || silentMoz || silentSafari) {
          setErrorBanner({
            kind: "silent",
            message: "检测到视频无声（浏览器不支持 AC3 / DTS / TrueHD 音轨），点右侧按钮无缝带进度切换播放器。",
          });
        }
      }
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [errorBanner]);

  // Auto-advance 5s countdown on episode end (Filmly `autoSwitchInterval = 5.0s`)
  // Uses `nextEpisodeRef` so parent re-renders NEVER reset the 1-second timer!
  useEffect(() => {
    if (autoAdvanceCountdown === null) return;
    if (autoAdvanceCountdown <= 0) {
      setAutoAdvanceCountdown(null);
      nextEpisodeRef.current?.onPlay();
      return;
    }
    const timer = setTimeout(() => {
      setAutoAdvanceCountdown((prev) => (prev === null ? null : prev - 1));
    }, 1_000);
    return () => clearTimeout(timer);
  }, [autoAdvanceCountdown]);

  // Auto-hide controls after 3s idle while playing
  const bumpControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused) {
        setControlsVisible(false);
      }
    }, 3_000);
  }, []);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  // Safe external handoff: pause web video + flush progress BEFORE opening desktop/external player
  const handleHandoff = useCallback(
    (mode: "mpv" | "copy" | ExternalPlayer) => {
      const liveSeconds = getLiveSeconds();
      if (mode !== "copy" && videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
      sendProgress("pause", { force: true });
      if (mode === "mpv") onDesktopHandoff(liveSeconds);
      else void copyPlaybackAddress(url, onToast, mode === "copy" ? undefined : mode);
      setHandoffOpen(false);
    },
    [getLiveSeconds, onDesktopHandoff, onToast, sendProgress, url],
  );

  const toggleFullscreen = useCallback(() => {
    // Target `<Container>` (`portalContainer.parentElement`) directly so `@videojs/react`
    // `<FullscreenButton>` stays 100% in sync and ultrawide screens never clip controls.
    const host = portalContainer?.parentElement ?? fullscreenShellRef.current ?? videoRef.current;
    if (!host) return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const hostWithWebkit = host as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    if (doc.fullscreenElement ?? doc.webkitFullscreenElement) {
      if (doc.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      } else {
        void Promise.resolve(doc.webkitExitFullscreen?.()).catch(() => undefined);
      }
    } else if (typeof host.requestFullscreen === "function") {
      void host.requestFullscreen().catch(() => undefined);
    } else if (typeof hostWithWebkit.webkitRequestFullscreen === "function") {
      void Promise.resolve(hostWithWebkit.webkitRequestFullscreen()).catch(() => undefined);
    }
  }, [portalContainer]);

  // Cinema keyboard shortcuts: Space/K, ←/→, J/L, ↑/↓ volume, M mute, F fullscreen, C captions, G/H offset
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const v = videoRef.current;
      if (!v) return;
      const key = e.key.toLowerCase();
      if (key === " ") {
        if (target?.closest("button, a, select, [role='slider'], [data-radix-popper-content-wrapper]")) {
          return;
        }
        e.preventDefault();
        if (v.paused) void v.play().catch(() => undefined);
        else v.pause();
      } else if (key === "k") {
        e.preventDefault();
        if (v.paused) void v.play().catch(() => undefined);
        else v.pause();
      } else if (key === "arrowleft") {
        e.preventDefault();
        v.currentTime = Math.max(0, v.currentTime - 5);
      } else if (key === "arrowright") {
        e.preventDefault();
        v.currentTime = Math.min(v.duration || v.currentTime + 5, v.currentTime + 5);
      } else if (key === "arrowup") {
        e.preventDefault();
        v.muted = false;
        v.volume = Math.min(1, Math.round((v.volume + 0.05) * 100) / 100);
      } else if (key === "arrowdown") {
        e.preventDefault();
        v.volume = Math.max(0, Math.round((v.volume - 0.05) * 100) / 100);
      } else if (key === "j") {
        e.preventDefault();
        v.currentTime = Math.max(0, v.currentTime - 10);
      } else if (key === "l") {
        e.preventDefault();
        v.currentTime = Math.min(v.duration || v.currentTime + 10, v.currentTime + 10);
      } else if (key === "m") {
        e.preventDefault();
        v.muted = !v.muted;
      } else if (key === "f") {
        e.preventDefault();
        toggleFullscreen();
      } else if (key === "c") {
        e.preventDefault();
        if (selectedSubId) {
          setSelectedSubId(null);
          updatePrefs({ disabled: true });
        } else if (defaultSubId) {
          setSelectedSubId(defaultSubId);
          setSubOffsetSec(loadSubOffsetForId(defaultSubId));
          updatePrefs({ disabled: false });
        }
      } else if (key === "g") {
        e.preventDefault();
        updateSubOffset((prev) => prev - 0.25);
      } else if (key === "h") {
        e.preventDefault();
        updateSubOffset((prev) => prev + 0.25);
      }
      bumpControls();
    },
    [bumpControls, defaultSubId, selectedSubId, toggleFullscreen, updatePrefs, updateSubOffset],
  );

  const cueSizeClass =
    prefs.size === "sm"
      ? "[&_video::cue]:text-[15px]"
      : prefs.size === "lg"
        ? "[&_video::cue]:text-[24px]"
        : "[&_video::cue]:text-[19px]";

  const srcWithReload = reload?.url === url ? `${url}${url.includes("?") ? "&" : "?"}_r=${reload.nonce}` : url;

  // Suspense may construct the detached <video> hundreds of milliseconds
  // before it commits. A local stream can already fire loadedmetadata and
  // autoplay in that gap. Attach the source only once the handlers are live.
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (video && video.src !== srcWithReload) video.src = srcWithReload;
  }, [srcWithReload]);

  return (
    <div
      ref={fullscreenShellRef}
      data-testid="cinema-web-player"
      className={`overflow-hidden bg-black outline-none ${cueSizeClass}`}
      onMouseMove={bumpControls}
      onKeyDown={handleKeyDown}
      tabIndex={0}
    >
      <VideoPlayer title={title}>
        <Container className="group relative aspect-video w-full bg-black select-none">
          {/* NOTE: NEVER set crossOrigin="use-credentials" — 115/123/Tianyi/Guangya 302 CDN redirects fail CORS */}
          <Video
            ref={videoRef}
            playsInline
            autoPlay={shouldAutoPlay}
            className="h-full w-full bg-black object-contain"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              v.playbackRate = playbackRate;
              const sourceSwitch = pendingSourceSwitchRef.current;
              if (sourceSwitch && sourceSwitch.mediaSourceId !== activeMediaSourceId) return;
              const desiredPosition = pendingRecoverySeekRef.current ?? startSeconds;
              const isRecovery = pendingRecoverySeekRef.current !== null;
              pendingRecoverySeekRef.current = null;
              pendingSourceSwitchRef.current = null;

              // Source changes are not startup resumes: preserve even early or near-end positions.
              const targetSeek = sourceSwitch && Number.isFinite(v.duration)
                ? Math.min(desiredPosition, Math.max(0, v.duration - 0.1))
                : desiredPosition;
              const canSeek = sourceSwitch
                ? targetSeek > 0
                : targetSeek >= PLAYBACK_RESUME_MIN_SECONDS &&
                  Number.isFinite(v.duration) && v.duration > 0 &&
                  !shouldResetResumeOnStartup(targetSeek, v.duration);
              if (sourceSwitch) {
                const track = trackRef.current?.track;
                if (track && useNativeVtt) track.mode = "showing";
              }

              if (canSeek) {
                pendingInitialSeekRef.current = targetSeek;
                v.currentTime = targetSeek;
                if (!isRecovery) {
                  setResumeBannerSeconds(targetSeek);
                  if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
                  resumeTimerRef.current = setTimeout(() => {
                    resumeTimerRef.current = null;
                    setResumeBannerSeconds(null);
                  }, 6_000);
                }
                if (seekFallbackTimerRef.current) clearTimeout(seekFallbackTimerRef.current);
                seekFallbackTimerRef.current = setTimeout(() => {
                  seekFallbackTimerRef.current = null;
                  const cur = videoRef.current;
                  if (
                    cur &&
                    !cur.seeking &&
                    (pendingInitialSeekRef.current === null || Math.abs(cur.currentTime - targetSeek) < 1)
                  ) {
                    readyToSyncRef.current = true;
                    pendingInitialSeekRef.current = null;
                  }
                }, 2_500);
              } else {
                pendingInitialSeekRef.current = null;
                readyToSyncRef.current = true;
              }
              if (sourceSwitch?.wasPlaying) void v.play().catch(() => undefined);
            }}
            onPlay={() => {
              if (!pendingSourceSwitchRef.current) setShouldAutoPlay(true);
              setAutoAdvanceCountdown(null);
            }}
            onPlaying={() => {
              autoRetryCountRef.current = 0;
              setAutoAdvanceCountdown(null);
            }}
            onSeeking={() => {
              setAutoAdvanceCountdown(null);
            }}
            onSeeked={() => {
              const v = videoRef.current;
              if (!v) return;
              if (pendingInitialSeekRef.current !== null) {
                // Ignore spurious `t = 0` seek events fired before the resume seek lands
                if (Math.abs(v.currentTime - pendingInitialSeekRef.current) < 5) {
                  pendingInitialSeekRef.current = null;
                  readyToSyncRef.current = true;
                  if (v.currentTime > 0) lastKnownGoodPosRef.current = Math.floor(v.currentTime);
                }
                return;
              }
              readyToSyncRef.current = true;
              if (Number.isFinite(v.currentTime)) {
                lastKnownGoodPosRef.current = Math.max(0, Math.floor(v.currentTime));
              }
              sendProgress("seek", { force: true });
            }}
            onTimeUpdate={() => {
              const v = videoRef.current;
              if (v && readyToSyncRef.current && Number.isFinite(v.currentTime) && v.currentTime > 0) {
                lastKnownGoodPosRef.current = Math.floor(v.currentTime);
              }
              sendProgress("timeupdate");
            }}
            onPause={() => {
              setControlsVisible(true);
              sendProgress("pause", { force: true });
            }}
            onEnded={() => {
              setControlsVisible(true);
              sendProgress("ended", { explicitPlayed: true, force: true });
              if (nextEpisodeRef.current) {
                setAutoAdvanceCountdown(AUTO_ADVANCE_SECONDS);
              }
            }}
            onError={(e) => {
              const code = e.currentTarget.error?.code;
              setControlsVisible(true);
              if (code === 2) {
                // Filmly-style transparent network recovery: preserve exact live/last-good position across retries
                const livePos = getLiveSeconds();
                const recoverPos =
                  livePos > 0 ? livePos : (pendingRecoverySeekRef.current ?? lastKnownGoodPosRef.current);
                if (autoRetryCountRef.current < MAX_AUTO_NETWORK_RETRIES) {
                  autoRetryCountRef.current += 1;
                  pendingRecoverySeekRef.current = recoverPos;
                  if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
                  retryTimerRef.current = setTimeout(() => {
                    retryTimerRef.current = null;
                    reloadStream();
                  }, autoRetryCountRef.current * 1_000);
                  return;
                }
                pendingRecoverySeekRef.current = recoverPos;
                setErrorBanner({
                  kind: "network",
                  message: "播放连接中断或链接已过期，可点击重试原位续播，或切换外部播放器。",
                });
              } else {
                setErrorBanner({
                  kind: "codec",
                  message: "当前浏览器不支持此视频封装或编码（如 MKV / 杜比视界 / 高码率无损音轨），请切换桌面硬解或外部播放器。",
                });
                // Probe stream status so 401 token expiry or 403 LAN-only proxy denial is reported honestly
                // instead of being mislabeled as a codec incompatibility.
                if (!isDemo && url) {
                  void fetch(url, {
                    method: "HEAD",
                    cache: "no-store",
                    redirect: "manual",
                  })
                    .then((res) => {
                      if (res.status === 401) {
                        setErrorBanner({
                          kind: "network",
                          message: "播放凭证已过期，请关闭后重新点击播放获取新链接。",
                        });
                      } else if (res.status === 403) {
                        setErrorBanner({
                          kind: "network",
                          message: "当前网盘仅支持在家庭局域网内播放，外网环境暂不可代理串流。",
                        });
                      }
                    })
                    .catch(() => undefined);
                }
              }
            }}
          >
            {useNativeVtt && selectedSub ? (
              <track
                ref={trackRef}
                key={selectedSub.id}
                kind="subtitles"
                label={selectedSub.displayTitle}
                srcLang={selectedSub.language || "zh"}
                src={`/api/subtitles/${encodeURIComponent(selectedSub.id)}?format=vtt`}
                default
                onLoad={(ev) => {
                  const track = ev.currentTarget.track;
                  track.mode = "showing";
                  if (Math.abs(subOffsetRef.current) >= 0.001) {
                    applyVttOffsetToTrack(track, subOffsetRef.current);
                  }
                }}
              />
            ) : null}
          </Video>

          {/* ASS/SSA DOM/SVG Subtitle Overlay — inside <Container> so it stays visible in fullscreen! */}
          <div ref={assOverlayRef} className="pointer-events-none absolute inset-0 overflow-hidden" />

          {/* Portal mount host inside <Container> so Radix Popovers stay visible in fullscreen top-layer */}
          <div ref={setPortalContainer} className="pointer-events-none absolute inset-0 z-30" />

          {/* Top Cinema Bar */}
          <div
            className={`absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/40 to-transparent px-4 py-3 transition-opacity duration-200 ${
              controlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs text-white/90">
              <span className="truncate font-medium">{title}</span>
              {selectedSub ? (
                <span className="shrink-0 rounded-full bg-white/15 px-2 py-0.5 text-[10px] text-white/80">
                  {useAssRenderer ? "特效字幕" : "字幕"} · {selectedSub.displayTitle}
                  {subOffsetSec !== 0 ? ` (${subOffsetSec > 0 ? "+" : ""}${subOffsetSec.toFixed(2)}s)` : ""}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {/* External player handoff Popover (Desktop mpv / IINA / Infuse / PotPlayer / Copy) */}
              <Popover.Root open={handoffOpen} onOpenChange={setHandoffOpen}>
                <Popover.Trigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-7 rounded-full border-white/15 bg-black/50 px-2.5 text-[11px] text-white hover:bg-black/75"
                  >
                    {desktopMpvReady ? (
                      <>
                        <MonitorPlay size={12} aria-hidden="true" />
                        切换播放器
                      </>
                    ) : (
                      <>
                        <ExternalLink size={12} aria-hidden="true" />
                        外部播放
                      </>
                    )}
                    <ChevronDown size={11} aria-hidden="true" />
                  </Button>
                </Popover.Trigger>
                <Popover.Portal container={isFullscreen ? (portalContainer ?? fullscreenShellRef.current ?? undefined) : undefined}>
                  <Popover.Content
                    side="bottom"
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    {...popoverEvents}
                    className="pointer-events-auto z-[600] w-44 rounded-[12px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-1.5 text-xs text-[var(--m2-ink)] shadow-2xl"
                  >
                    {desktopMpvReady ? (
                      <button
                        type="button"
                        onClick={() => handleHandoff("mpv")}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] px-2.5 py-2 text-left hover:bg-[var(--m2-paper-1)]"
                      >
                        <MonitorPlay size={13} className="text-[var(--m2-accent-text)]" />
                        巡影桌面硬解（续播）
                      </button>
                    ) : null}
                    {EXTERNAL_PLAYERS.map((player) => (
                      <a
                        key={player}
                        href={externalPlayerHref(player, url)}
                        onClick={() => handleHandoff(player)}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] px-2.5 py-2 text-left no-underline hover:bg-[var(--m2-paper-1)]"
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        {`用 ${player} 打开${player === "PotPlayer" ? " (Win)" : ""}`}
                      </a>
                    ))}
                    <div className="my-1 h-px bg-[var(--m2-rule-subtle)]" />
                    <button
                      type="button"
                      onClick={() => handleHandoff("copy")}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)] hover:text-[var(--m2-ink)]"
                    >
                      <Copy size={13} />
                      复制播放地址
                    </button>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>

              <button
                type="button"
                aria-label="收起播放器"
                onClick={onClose}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-black/50 text-white/80 hover:bg-black/80 hover:text-white"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          {/* Resume Pill */}
          {resumeBannerSeconds !== null ? (
            <div className="absolute bottom-16 left-4 z-20 flex items-center gap-2.5 rounded-full border border-white/15 bg-black/80 px-3.5 py-1.5 text-xs text-white backdrop-blur-md">
              <span className="m2-tabular">已从 {formatTimeLabel(resumeBannerSeconds)} 继续观看</span>
              <button
                type="button"
                onClick={() => {
                  if (videoRef.current) {
                    pendingInitialSeekRef.current = null;
                    readyToSyncRef.current = true;
                    videoRef.current.currentTime = 0;
                    setResumeBannerSeconds(null);
                  }
                }}
                className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--m2-accent)] hover:underline"
              >
                <RotateCcw size={11} aria-hidden="true" />
                从头播放
              </button>
            </div>
          ) : null}

          {/* Auto-Advance Next Episode Pill (Filmly 5s countdown) */}
          {autoAdvanceCountdown !== null && nextEpisode ? (
            <div className="absolute right-4 bottom-16 z-20 flex items-center gap-3 rounded-full border border-white/15 bg-black/85 px-4 py-2 text-xs text-white shadow-xl backdrop-blur-md">
              <span className="m2-tabular">
                {autoAdvanceCountdown} 秒后自动播放 {nextEpisode.label}
              </span>
              <button
                type="button"
                onClick={() => {
                  setAutoAdvanceCountdown(null);
                  nextEpisode.onPlay();
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--m2-accent)] px-2.5 py-1 font-medium text-black hover:opacity-90"
              >
                <SkipForward size={12} aria-hidden="true" />
                立即播放
              </button>
              <button
                type="button"
                onClick={() => setAutoAdvanceCountdown(null)}
                className="cursor-pointer text-white/70 hover:text-white"
              >
                取消
              </button>
            </div>
          ) : null}

          {/* Bottom Cinema Controls powered by @videojs/react headless primitives */}
          <div
            className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-4 pt-6 pb-3 transition-opacity duration-200 ${
              controlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            {/* Accessible Time Slider — >=32px pointer/touch hit target around sleek 4px track */}
            <TimeSlider.Root className="group/slider relative -mt-1.5 mb-1 flex h-8 w-full cursor-pointer touch-none items-center py-2">
              <TimeSlider.Track className="relative h-1 w-full rounded-full bg-white/25 transition-all group-hover/slider:h-1.5">
                <TimeSlider.Buffer className="absolute inset-y-0 left-0 w-[var(--media-slider-buffer,0%)] rounded-full bg-white/35" />
                <TimeSlider.Fill className="absolute inset-y-0 left-0 w-[var(--media-slider-fill,0%)] rounded-full bg-[var(--m2-accent)]" />
              </TimeSlider.Track>
              <TimeSlider.Thumb className="absolute top-1/2 left-[var(--media-slider-fill,0%)] h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow transition-transform before:absolute before:-inset-2.5 before:content-[''] group-hover/slider:scale-125" />
            </TimeSlider.Root>

            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-white">
              <div className="flex items-center gap-1.5">
                <PlayButton
                  render={(btnProps, state) => (
                    <button
                      {...btnProps}
                      type="button"
                      aria-label={state.paused ? "播放" : "暂停"}
                      className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white hover:bg-white/15"
                    >
                      {state.paused ? <Play size={16} fill="currentColor" /> : <Pause size={16} fill="currentColor" />}
                    </button>
                  )}
                />

                <div className="flex items-center gap-1.5">
                  <MuteButton
                    render={(btnProps, state) => (
                      <button
                        {...btnProps}
                        type="button"
                        aria-label={state.muted ? "取消静音" : "静音"}
                        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/90 hover:bg-white/15"
                      >
                        {state.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
                      </button>
                    )}
                  />
                  <VolumeSlider.Root className="group/vol relative hidden h-8 w-16 cursor-pointer touch-none items-center py-2 sm:flex">
                    <VolumeSlider.Track className="relative h-1 w-full rounded-full bg-white/25 transition-all group-hover/vol:h-1.5">
                      <VolumeSlider.Fill className="absolute inset-y-0 left-0 w-[var(--media-slider-fill,0%)] rounded-full bg-white" />
                    </VolumeSlider.Track>
                    <VolumeSlider.Thumb className="absolute top-1/2 left-[var(--media-slider-fill,0%)] h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white before:absolute before:-inset-3 before:content-['']" />
                  </VolumeSlider.Root>
                </div>

                <div className="m2-tabular ml-0.5 flex items-center gap-1 text-xs text-white/85">
                  <Time.Value type="current" />
                  <span className="text-white/45">/</span>
                  <Time.Value type="duration" />
                </div>
              </div>

              <div className="ml-auto flex items-center gap-1.5">
                {/* Playback speed cycle */}
                <button
                  type="button"
                  onClick={() => {
                    const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
                    const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
                    setPlaybackRate(next);
                    if (videoRef.current) videoRef.current.playbackRate = next;
                  }}
                  className="m2-tabular inline-flex h-8 min-w-8 cursor-pointer items-center justify-center rounded-full px-2.5 text-xs text-white/85 hover:bg-white/15"
                  title="切换倍速"
                >
                  {playbackRate}×
                </button>

                {sources && sources.length >= 2 && onSelectSource ? (
                  <Popover.Root>
                    <Popover.Trigger asChild>
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-label="选择播放片源"
                        className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs text-white/85 hover:bg-white/15"
                      >
                        片源 <ChevronDown size={12} aria-hidden="true" />
                      </button>
                    </Popover.Trigger>
                    <Popover.Portal container={isFullscreen ? (portalContainer ?? fullscreenShellRef.current ?? undefined) : undefined}>
                      <Popover.Content
                        side="top"
                        align="end"
                        sideOffset={10}
                        collisionPadding={12}
                        {...popoverEvents}
                        onKeyDown={stopPlayerEvent}
                        className="pointer-events-auto z-[600] max-h-[var(--radix-popover-content-available-height)] w-[min(280px,calc(100vw-24px))] overflow-y-auto rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-1.5 text-xs text-[var(--m2-ink)] shadow-2xl"
                      >
                        <div role="menu" aria-label="选择播放片源" onKeyDown={handleSourceMenuNavigation}>
                          {sources.map((source, index) => {
                            const selected = source.mediaSourceId === (activeMediaSourceId ?? sources[0]?.mediaSourceId);
                            return (
                              <Popover.Close asChild key={source.mediaSourceId}>
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={selected}
                                  tabIndex={selected ? 0 : -1}
                                  onClick={() => selectPlaybackSource(source.mediaSourceId)}
                                  className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[8px] px-2.5 py-2 text-left hover:bg-[var(--m2-paper-3)] aria-checked:text-[var(--m2-accent-text)]"
                                >
                                  <span>{formatSourceLabel(source, sources)}</span>
                                  <span className="shrink-0 text-[11px]">
                                    {selected ? "正在播放" : null}{index === 0 ? `${selected ? " · " : ""}默认` : null}
                                  </span>
                                </button>
                              </Popover.Close>
                            );
                          })}
                        </div>
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>
                ) : null}

                {/* Unified Subtitle & Offset Popover (Radix — Portaled inside fullscreen <Container>) */}
                <Popover.Root>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      aria-label="字幕与偏移设置"
                      className={`inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 text-xs transition-colors ${
                        selectedSub
                          ? "bg-[var(--m2-accent)]/25 text-[var(--m2-accent)] hover:bg-[var(--m2-accent)]/35"
                          : "text-white/85 hover:bg-white/15"
                      }`}
                    >
                      <Captions size={15} />
                      <span className="hidden sm:inline">{selectedSub ? "字幕" : "无字幕"}</span>
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal container={isFullscreen ? (portalContainer ?? fullscreenShellRef.current ?? undefined) : undefined}>
                    <Popover.Content
                      side="top"
                      align="end"
                      sideOffset={10}
                      collisionPadding={12}
                      {...popoverEvents}
                      className="pointer-events-auto z-[600] w-[min(304px,calc(100vw-24px))] rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-3 text-xs text-[var(--m2-ink)] shadow-2xl"
                    >
                      <div className="mb-2 flex items-center justify-between">
                        <span className="font-semibold text-[var(--m2-ink)]">外挂字幕</span>
                        {selectedSub && (selectedSub.ext === "ass" || selectedSub.ext === "ssa") ? (
                          <button
                            type="button"
                            onClick={() => updatePrefs({ preferStyledAss: !prefs.preferStyledAss })}
                            className="cursor-pointer rounded-full border border-[var(--m2-rule)] px-2 py-0.5 text-[11px] text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                          >
                            {prefs.preferStyledAss ? "特效渲染：开" : "简洁字幕"}
                          </button>
                        ) : null}
                      </div>

                      <div className="max-h-40 space-y-1 overflow-y-auto">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedSubId(null);
                            updatePrefs({ disabled: true });
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left ${
                            selectedSubId === null
                              ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                              : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)]"
                          }`}
                        >
                          <span>关闭字幕</span>
                          {selectedSubId === null ? <span>✓</span> : null}
                        </button>

                        {playableSubs.map((sub) => (
                          <button
                            key={sub.id}
                            type="button"
                            onClick={() => {
                              setSelectedSubId(sub.id);
                              setSubOffsetSec(loadSubOffsetForId(sub.id));
                              updatePrefs({ disabled: false });
                            }}
                            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left ${
                              selectedSubId === sub.id
                                ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                                : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)]"
                            }`}
                          >
                            <span className="truncate">{sub.displayTitle}</span>
                            <span className="shrink-0 text-[10px] uppercase opacity-70">{sub.ext}</span>
                          </button>
                        ))}

                        {bitmapSubs.map((sub) => (
                          <div
                            key={sub.id}
                            className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-[var(--m2-ink-3)] opacity-70"
                            title="图形字幕请切换桌面播放器 / IINA / Infuse 播放"
                          >
                            <span className="truncate">{sub.displayTitle}</span>
                            <span className="shrink-0 text-[10px]">图形字幕 · 外部播</span>
                          </div>
                        ))}
                      </div>

                      {selectedSub ? (
                        <>
                          <div className="mt-3 border-t border-[var(--m2-rule-subtle)] pt-2.5">
                            <div className="mb-1.5 flex items-center justify-between text-[var(--m2-ink-2)]">
                              <span>时间偏移（仅当前字幕）</span>
                              <span className="m2-tabular font-medium text-[var(--m2-ink)]">
                                {subOffsetSec > 0 ? `+${subOffsetSec.toFixed(2)}s` : `${subOffsetSec.toFixed(2)}s`}
                              </span>
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev - 2)}
                                className="flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                −2s
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev - 0.25)}
                                className="flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                −0.25s
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset(0)}
                                className="cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-2 py-1 hover:border-[var(--m2-rule)]"
                              >
                                重置
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev + 0.25)}
                                className="flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                +0.25s
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev + 2)}
                                className="flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                +2s
                              </button>
                            </div>
                          </div>

                          {!useAssRenderer ? (
                            <div className="mt-2.5 flex items-center justify-between border-t border-[var(--m2-rule-subtle)] pt-2.5">
                              <span className="text-[var(--m2-ink-2)]">字号</span>
                              <div className="flex gap-1">
                                {(
                                  [
                                    { id: "sm", label: "小" },
                                    { id: "md", label: "中" },
                                    { id: "lg", label: "大" },
                                  ] as const
                                ).map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => updatePrefs({ size: opt.id })}
                                    className={`cursor-pointer rounded-[6px] px-2 py-0.5 ${
                                      prefs.size === opt.id
                                        ? "bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                                        : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-1)]"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </>
                      ) : null}
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>

                <PiPButton
                  render={(btnProps) => (
                    <button
                      {...btnProps}
                      type="button"
                      aria-label="画中画"
                      className="hidden h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/85 hover:bg-white/15 sm:flex"
                    >
                      <PictureInPicture2 size={15} />
                    </button>
                  )}
                />

                <FullscreenButton
                  render={(btnProps, state) => (
                    <button
                      {...btnProps}
                      type="button"
                      aria-label={state.fullscreen ? "退出全屏" : "全屏"}
                      className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/90 hover:bg-white/15"
                    >
                      {state.fullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
                    </button>
                  )}
                />
              </div>
            </div>
          </div>
        </Container>
      </VideoPlayer>

      {/* Codec / Silent Audio / Network Health Banner */}
      {errorBanner ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--m2-warn)]/30 bg-[var(--m2-warn)]/12 px-4 py-3 text-xs text-[var(--m2-ink)]">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0 text-[var(--m2-warn)]" aria-hidden="true" />
            {errorBanner.message}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {errorBanner.kind === "network" ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const livePos = getLiveSeconds();
                  pendingRecoverySeekRef.current =
                    livePos > 0 ? livePos : (pendingRecoverySeekRef.current ?? lastKnownGoodPosRef.current);
                  autoRetryCountRef.current = 0;
                  setErrorBanner(null);
                  reloadStream();
                }}
              >
                重试加载
              </Button>
            ) : null}
            {desktopMpvReady ? (
              <Button variant="primary" size="sm" onClick={() => handleHandoff("mpv")}>
                巡影桌面硬解
              </Button>
            ) : null}
            {EXTERNAL_PLAYERS.map((player) => (
              <Button key={player} asChild variant="secondary" size="sm" className="no-underline">
                <a href={externalPlayerHref(player, url)} onClick={() => handleHandoff(player)}>
                  {player}
                </a>
              </Button>
            ))}
            {errorBanner.kind === "silent" || errorBanner.kind === "black" ? (
              <button
                type="button"
                aria-label="忽略提示"
                onClick={() => {
                  dismissedProbesRef.current.add(errorBanner.kind);
                  setErrorBanner(null);
                }}
                className="ml-1 cursor-pointer text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
