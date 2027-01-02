"use client";

import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref, type SyntheticEvent } from "react";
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
import { backupEdition, differentCut, isProviderPromoStub, PROVIDER_PROMO, switchedVersion, type Fallback } from "../lib/cinema-recovery";
import {
  computeResumeFloorSeconds,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
  PLAYBACK_RESUME_MIN_SECONDS,
  shouldResetResumeOnStartup,
} from "@media-track/workflow/playback-thresholds";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Captions,
  ChevronDown,
  Copy,
  ExternalLink,
  Maximize,
  Minimize,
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
import type { PlaybackReceipt } from "@media-track/workflow";
import { isPlaybackCutoffForView, PLAYBACK_CUTOFF_EVENT, type PlaybackUpdate } from "../lib/playback-updates";
import type { MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { PRIVATE_PLAYBACK_HINT } from "../lib/emby-endpoints";
import { copyPlaybackAddress, EXTERNAL_PLAYERS, externalPlayerHref, type ExternalPlayer } from "../lib/player-handoff";
import { readWebPlaybackPreferences, readWebPlayerPreferences, saveWebPlayerSubtitlePreferences } from "../lib/web-playback-preferences";
import { rankPlaybackSubtitles, subtitleLabel, subtitleMenu } from "../lib/subtitle-selection";
import { positionDialogue, showSingleTrack, useEmbeddedTracks } from "./media-sheet/browser-captions";
import { formatSourceLabel, handleSourceMenuNavigation } from "./media-sheet/playback-target";
import { Button } from "./ui/button";
import { PlaybackDownloads } from "./client-downloads";
import { TrialHint, type ReleaseForSync } from "./trial-hint";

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

export interface CinemaWebPlayerNextEpisode {
  label: string;
  title: string;
  onPlay: () => void;
}

const SAVE_STATUS_STYLES: Record<"saved" | "retrying" | "failed", { className: string; label: string }> = {
  failed: { className: "bg-[rgba(220,76,76,0.22)] text-[#ffd1d1]", label: "进度保存失败" },
  retrying: { className: "bg-[rgba(245,180,65,0.2)] text-[#ffe3ad]", label: "正在重试保存…" },
  saved: { className: "bg-[rgba(68,228,138,0.18)] text-[#87ffb5]", label: "已保存" },
};
const PROGRESS_POST_TIMEOUT_MS = 10_000;

export interface MediaSourceOption {
  multipart?: boolean;
  mediaSourceId: string;
  storageId: string;
  label: string;
  brandLabel: string;
  quality: string | null;
  sizeBytes: number | null;
  codec?: string | null;
  hdr?: string | null;
  durationSeconds?: number | null;
  durationDiffSeconds?: number | null;
  cutEvidence?: string | null;
  audioSummary?: string | null;
}

export interface CinemaWebPlayerHandle {
  selectSource: (mediaSourceId: string) => boolean;
  flushProgress: () => void;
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
  subtitleManager?: ReactNode;
  sources?: MediaSourceOption[];
  activeMediaSourceId?: string | undefined;
  fallback?: Fallback | undefined;
  knownDurationSeconds?: number;
  onSelectSource?: (mediaSourceId: string) => void;
  preferredSubSelection?: { id: string; seq: number } | null | undefined;
  isDemo: boolean;
  nextEpisode?: CinemaWebPlayerNextEpisode | null | undefined;
  onClose: () => void;
  releaseForSync: ReleaseForSync;
  viewScope?: string | undefined;
  viewGeneration?: number | undefined;
  onPlayback?: ((update: PlaybackUpdate) => void) | undefined;
  onToast?: (msg: string) => void;
}

function clampSubOffset(val: number): number {
  const clamped = Math.max(SUB_OFFSET_MIN, Math.min(SUB_OFFSET_MAX, val));
  return Math.round(clamped * 100) / 100;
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
  subtitleManager,
  sources,
  activeMediaSourceId,
  fallback,
  knownDurationSeconds = 0,
  onSelectSource,
  preferredSubSelection,
  isDemo,
  nextEpisode,
  onClose,
  releaseForSync,
  onPlayback,
  viewScope,
  viewGeneration,
  onToast,
}: CinemaWebPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const source = sources?.find(s => s.mediaSourceId === activeMediaSourceId) ?? sources?.[0];
  const reference = fallback?.duration || knownDurationSeconds || source?.durationSeconds || 0;
  const hold = useRef<"promo" | "cut" | null>(null);
  const [interruption, setInterruption] = useState<"promo" | "cut" | null>(null);
  const requestedPause = useRef<HTMLVideoElement | null>(null);
  const [pauseHint, setPauseHint] = useState(false);
  const promoFailedRef = useRef<Set<string>>(new Set());
  const [promoFailedIds, setPromoFailedIds] = useState<string[]>([]);
  const acceptedCutRef = useRef<Set<string>>(new Set());
  const prevItemIdRef = useRef(itemId);
  const [announcement, announce] = useState<string | null>(null);
  useEffect(() => {
    if (!announcement) return;
    const timer = setTimeout(() => announce(null), 3600);
    return () => clearTimeout(timer);
  }, [announcement]);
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
  const lastSyncAtRef = useRef<number>(0);
  const lastSentPositionRef = useRef(0);
  const sessionRef = useRef("");
  const playedClockRef = useRef(false);
  const startedRef = useRef(false);
  const revokedRef = useRef(false);
  const activeViewRef = useRef({ viewScope, viewGeneration });
  activeViewRef.current = { viewScope, viewGeneration };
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

  const [defaults, setDefaults] = useState(readWebPlayerPreferences);
  const [override, setOverride] = useState<{ itemId: string; values: Partial<typeof defaults> }>();
  const prefs = override?.itemId === itemId ? { ...defaults, ...override.values } : defaults;
  const [subtitleOpen, setSubtitleOpen] = useState(false);
  const [moreSubtitles, setMoreSubtitles] = useState(false);
  const [failedTracks, setFailedTracks] = useState<string[]>([]);
  const [saveState, setSaveState] = useState<"idle" | "saved" | "retrying" | "failed">("idle");
  const saveRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveReqSeqRef = useRef<number>(0);
  const bgSaveTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const mountedRef = useRef<boolean>(true);
  const onPlaybackRef = useRef(onPlayback);
  onPlaybackRef.current = onPlayback;
  const [plainTrack, setPlainTrack] = useState<string>();
  const embedded = useEmbeddedTracks(videoRef, url);
  const playableSubs = useMemo(() => rankPlaybackSubtitles([...embedded, ...subtitles], prefs.subtitleLanguage),
    [embedded, subtitles, prefs.subtitleLanguage]);
  const bitmapSubs = useMemo(() => subtitles.filter(s => s.ext === "sup"), [subtitles]);
  const automatic = playableSubs.find(sub => !failedTracks.includes(sub.id));
  const defaultSubId = automatic?.id ?? null;
  const autoDisabled = prefs.disabled && !automatic?.cinemaPreferred;

  const offsetKey = useCallback((id: string | null) => {
    if (!id) return null;
    if (id.startsWith("embedded:")) return null; // browser track numbers do not survive a reload
    return activeMediaSourceId ? JSON.stringify([itemId,activeMediaSourceId,id]) : id;
  },[itemId,activeMediaSourceId]);
  const manualSubSelectionRef = useRef(false);
  const [selectedSubId, setSelectedSubId] = useState<string | null>(() =>
    autoDisabled ? null : defaultSubId,
  );
  const [subOffsetSec, setSubOffsetSec] = useState<number>(() =>
    loadSubOffsetForId(offsetKey(autoDisabled ? null : defaultSubId)),
  );
  const subOffsetRef = useRef<number>(subOffsetSec);
  subOffsetRef.current = subOffsetSec;

  const [temporaryRate, setTemporaryRate] = useState<{ itemId: string; rate: number } | null>(null);
  const playbackRate = temporaryRate?.itemId === itemId ? temporaryRate.rate : prefs.speed;
  useLayoutEffect(() => { setTemporaryRate(null); setOverride(undefined); }, [itemId]);
  const [shouldAutoPlay, setShouldAutoPlay] = useState(true);
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const [reload, setReload] = useState<{ url: string; nonce: number } | null>(null);
  const reloadStream = () => setReload((prev) => ({ url, nonce: prev?.url === url ? prev.nonce + 1 : 1 }));
  const [resumeBannerSeconds, setResumeBannerSeconds] = useState<number | null>(null);
  const [autoAdvanceCountdown, setAutoAdvanceCountdown] = useState<number | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    kind: "network" | "codec" | "silent" | "black";
    message: string;
    restricted?: true;
  } | null>(null);

  const selectedSub = useMemo(
    () => playableSubs.find((s) => s.id === selectedSubId) ?? null,
    [playableSubs, selectedSubId],
  );
  const useAssRenderer = Boolean(
    selectedSub && plainTrack !== selectedSub.id && (selectedSub.ext === "ass" || selectedSub.ext === "ssa") && prefs.preferStyledAss,
  );
  const useNativeVtt = Boolean(selectedSub && !selectedSub.embedded && !useAssRenderer);
  const quickTracks = subtitleMenu(playableSubs, selectedSub);

  const handleTrackFailure = (id: string) => {
    if (id !== selectedSubId || failedTracks.includes(id)) return;
    setFailedTracks(old => [...old, id]);
    const fallback = manualSubSelectionRef.current ? null :
      playableSubs.find(s => s.id !== id && !failedTracks.includes(s.id))?.id ?? null;
    setSelectedSubId(fallback);
    setSubOffsetSec(loadSubOffsetForId(offsetKey(fallback)));
    onToast?.(fallback ? "字幕不可用，已尝试备用字幕" : "这份字幕不可用，可在字幕菜单中更换");
  };

  const updatePrefs = useCallback((patch: Parameters<typeof saveWebPlayerSubtitlePreferences>[0]) => {
    try {
      // HUD size and track selection belong to this item only. The renderer
      // preference is independent of the browser's playback defaults.
      if (patch.preferStyledAss !== undefined) saveWebPlayerSubtitlePreferences({ preferStyledAss: patch.preferStyledAss });
    } catch {
      // In-player changes remain available for the session when storage is blocked.
    }
    if (patch.preferStyledAss !== undefined) {
      const { preferStyledAss } = patch;
      setDefaults(prev => ({ ...prev, preferStyledAss }));
    }
    const itemPatch = { ...patch };
    delete itemPatch.preferStyledAss;
    if (Object.keys(itemPatch).length > 0) {
      setOverride(prev => ({ itemId, values: { ...(prev?.itemId === itemId ? prev.values : {}), ...itemPatch } }));
    }
  }, [itemId]);

  const selectSubtitle = useCallback((id: string | null) => {
    manualSubSelectionRef.current = true;
    if (id) setFailedTracks(old => old.filter(track => track !== id));
    setSelectedSubId(id);
    setSubOffsetSec(loadSubOffsetForId(offsetKey(id)));
    updatePrefs({ disabled: id === null });
  }, [updatePrefs,offsetKey]);

  const updateSubOffset = useCallback(
    (updater: number | ((prev: number) => number)) => {
      setSubOffsetSec((prev) => {
        const raw = typeof updater === "function" ? updater(prev) : updater;
        const clamped = clampSubOffset(raw);
        saveSubOffsetForId(offsetKey(selectedSubId), clamped);
        return clamped;
      });
    },
    [selectedSubId,offsetKey],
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
    if (saveRetryTimerRef.current) {
      clearTimeout(saveRetryTimerRef.current);
      saveRetryTimerRef.current = null;
    }
    if (saveStatusTimerRef.current) {
      clearTimeout(saveStatusTimerRef.current);
      saveStatusTimerRef.current = null;
    }
  }, []);

  // Reset a new stream before its first media event, but retain position and captions on a source switch.
  const prefsDisabledRef = useRef<boolean>(autoDisabled);
  prefsDisabledRef.current = autoDisabled;
  const defaultSubIdRef = useRef<string | null>(defaultSubId);
  defaultSubIdRef.current = defaultSubId;

  useLayoutEffect(() => {
    clearTransientTimers();
    hold.current = null;
    requestedPause.current = null;
    setPauseHint(false);
    setInterruption(null);
    announce(null);
    if (prevItemIdRef.current !== itemId) {
      prevItemIdRef.current = itemId;
      promoFailedRef.current.clear();
      setPromoFailedIds([]);
      acceptedCutRef.current.clear();
    }
    const pendingSwitch = pendingSourceSwitchRef.current;
    const isSourceSwitch = pendingSwitch?.itemId === itemId && pendingSwitch.mediaSourceId === activeMediaSourceId;
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    setControlsVisible(true);
    setSubtitleOpen(false);
    setMoreSubtitles(false);
    setFailedTracks([]);
    setPlainTrack(undefined);
    readyToSyncRef.current = !isSourceSwitch && startSeconds < PLAYBACK_RESUME_MIN_SECONDS;
    pendingInitialSeekRef.current = null;
    if (!isSourceSwitch) {
      pendingRecoverySeekRef.current = null;
      pendingSourceSwitchRef.current = null;
      lastKnownGoodPosRef.current = startSeconds;
    }
    if (!isSourceSwitch) {
      sessionRef.current = crypto.getRandomValues(new Uint32Array(4)).join("-");
      lastSyncAtRef.current = 0;
      lastSentPositionRef.current = 0;
      playedClockRef.current = false;
      startedRef.current = false;
    }
    lastFlushedKeyRef.current = "";
    autoRetryCountRef.current = 0;
    activePlayTicksRef.current = 0;
    dismissedProbesRef.current.clear();
    setErrorBanner(null);
    setResumeBannerSeconds(null);
    setAutoAdvanceCountdown(null);
    setSaveState("idle");
    saveReqSeqRef.current += 1;

    if (isSourceSwitch) {
      setSubOffsetSec(loadSubOffsetForId(offsetKey(selectedSubId)));
    } else {
      manualSubSelectionRef.current = false;
      const nextSub = prefsDisabledRef.current ? null : defaultSubIdRef.current;
      setSelectedSubId(nextSub);
      setSubOffsetSec(loadSubOffsetForId(offsetKey(nextSub)));
      setShouldAutoPlay(true);
    }
  }, [itemId, url, startSeconds, activeMediaSourceId, clearTransientTimers]);

  // Refresh automatic selection as tracks arrive, and keep any valid manual choice.
  useEffect(() => {
    if (manualSubSelectionRef.current && (selectedSubId === null || playableSubs.some((s) => s.id === selectedSubId))) return;
    manualSubSelectionRef.current = false;
    const fallback = autoDisabled ? null : defaultSubId;
    if (fallback === selectedSubId) return;
    setSelectedSubId(fallback);
    setSubOffsetSec(loadSubOffsetForId(offsetKey(fallback)));
  }, [playableSubs, selectedSubId, defaultSubId, autoDisabled, offsetKey]);

  // Honor explicit subtitle switch requests initiated from the parent detail sheet
  const lastAppliedSubSelectionSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!preferredSubSelection || preferredSubSelection.seq <= lastAppliedSubSelectionSeqRef.current) return;
    if (!playableSubs.some((s) => s.id === preferredSubSelection.id)) return;
    lastAppliedSubSelectionSeqRef.current = preferredSubSelection.seq;
    selectSubtitle(preferredSubSelection.id);
  }, [preferredSubSelection, playableSubs, selectSubtitle]);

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
    const livePos = hold.current ? lastKnownGoodPosRef.current : pendingRecoverySeekRef.current ?? pendingInitialSeekRef.current ?? getLiveSeconds();
    const wasPlaying = !!hold.current || (pending?.wasPlaying ?? Boolean(video && !video.paused && !video.ended));
    pendingSourceSwitchRef.current = { itemId, mediaSourceId, wasPlaying };
    pendingRecoverySeekRef.current = livePos;
    lastKnownGoodPosRef.current = livePos;
    readyToSyncRef.current = false;
    setShouldAutoPlay(wasPlaying);
    onSelectSource(mediaSourceId);
    return true;
  };

  const sendProgress = useCallback(
    (event: "timeupdate" | "pause" | "seek" | "ended" | "close") => {
      const v = videoRef.current;
      if (isDemo || revokedRef.current || !v || hold.current || !readyToSyncRef.current || v.seeking ||
          isProviderPromoStub(source, v.duration, reference)) return;
      const positionSeconds = Number.isFinite(v.currentTime) ? Math.max(0, v.currentTime) : 0;
      const durationSeconds = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      const clientSessionId = sessionRef.current;
      if (!clientSessionId) return;
      const item = { tmdbId, mediaType, seasonNumber, episodeNumber, clientSessionId };
      if (!playedClockRef.current) {
        if (!startedRef.current || positionSeconds <= 0) return;
        playedClockRef.current = true;
        onPlayback?.({ kind: "clock", clock: item, positionSeconds, durationSeconds });
      }
      if (durationSeconds <= 0 && event !== "ended") return;
      const now = Math.max(Date.now(), lastSyncAtRef.current + 1);
      const previous = lastSentPositionRef.current;
      const crossed = [PLAYBACK_RESUME_MIN_SECONDS, computeResumeFloorSeconds(durationSeconds)]
        .some(at => previous < at && positionSeconds >= at) ||
        (!hasReachedWatchedThreshold(previous, durationSeconds) && hasReachedWatchedThreshold(positionSeconds, durationSeconds));
      if (event === "timeupdate" && !crossed && now - lastSyncAtRef.current < 10_000) return;
      const keepalive = event === "close" || event === "ended";
      const dedupKey = `${event}:${Math.floor(positionSeconds)}`;
      if (keepalive && dedupKey === lastFlushedKeyRef.current && now - lastSyncAtRef.current < 1_500) return;
      lastFlushedKeyRef.current = keepalive ? dedupKey : "";
      lastSyncAtRef.current = now;
      lastSentPositionRef.current = positionSeconds;

      if (saveRetryTimerRef.current) {
        clearTimeout(saveRetryTimerRef.current);
        saveRetryTimerRef.current = null;
      }
      const reqSeq = ++saveReqSeqRef.current;
      const requestViewScope = viewScope;
      const requestViewGeneration = viewGeneration;
      const body = JSON.stringify({ ...item, positionSeconds, durationSeconds, event, clientTimestampMs: now, viewScope: requestViewScope });
      // Separate receipt delivery (still valid after switching episodes within the same view)
      // from active-session UI state & retry timer ownership.
      const isSameView = () => activeViewRef.current.viewScope === requestViewScope &&
        activeViewRef.current.viewGeneration === requestViewGeneration;
      const canDeliverReceipt = () => !revokedRef.current && isSameView();
      const isActiveUi = () => mountedRef.current && !revokedRef.current &&
        sessionRef.current === clientSessionId && saveReqSeqRef.current === reqSeq;
      const sendBeaconFallback = () => {
        if (keepalive && canDeliverReceipt() && typeof navigator !== "undefined") {
          navigator.sendBeacon?.("/api/playback/progress", new Blob([body], { type: "application/json" }));
        }
      };
      const scheduleRetry = (attempt: number) => {
        if (attempt > 2) {
          if (isActiveUi()) setSaveState("failed");
          return;
        }
        if (!mountedRef.current) {
          sendBeaconFallback();
          return;
        }
        if (!keepalive && !isActiveUi()) return;
        if (keepalive && !canDeliverReceipt()) return;
        if (isActiveUi()) {
          setSaveState("retrying");
          if (saveRetryTimerRef.current) clearTimeout(saveRetryTimerRef.current);
          saveRetryTimerRef.current = setTimeout(() => {
            saveRetryTimerRef.current = null;
            void attemptPost(attempt);
          }, attempt * 1_500);
          return;
        }
        const timer = setTimeout(() => {
          bgSaveTimersRef.current.delete(timer);
          void attemptPost(attempt);
        }, attempt * 1_500);
        bgSaveTimersRef.current.add(timer);
      };
      const attemptPost = async (attempt: number): Promise<void> => {
        if (!keepalive && !isActiveUi()) return;
        if (keepalive && !canDeliverReceipt()) return;
        const timeoutController = new AbortController();
        const timeoutTimer = setTimeout(() => timeoutController.abort(), PROGRESS_POST_TIMEOUT_MS);
        try {
          const response = await fetch("/api/playback/progress", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            keepalive,
            signal: timeoutController.signal,
          });
          if (!response.ok) {
            if (isSameView() && [401, 402, 403].includes(response.status)) {
              if (isActiveUi()) setSaveState("failed");
              window.dispatchEvent(new CustomEvent(PLAYBACK_CUTOFF_EVENT, {
                detail: {
                  viewScope: requestViewScope,
                  ...(requestViewGeneration !== undefined ? { viewGeneration: requestViewGeneration } : {}),
                },
              }));
              return;
            }
            if (response.status === 409) {
              if (isActiveUi()) setSaveState("failed");
              return;
            }
            if (response.status === 408 || response.status === 429 || response.status >= 500) {
              scheduleRetry(attempt + 1);
              return;
            }
            if (isActiveUi()) setSaveState("failed");
            return;
          }
          const saved = await response.json().catch(() => null) as (PlaybackReceipt & { ok: boolean; ignored?: string }) | null;
          if (!saved || saved.ok !== true) {
            scheduleRetry(attempt + 1);
            return;
          }
          if (saved.ignored) {
            // Never surface "已保存" for ignored writes, and clear any retrying spinner.
            if (isActiveUi()) setSaveState("idle");
            return;
          }
          if (saved.clientSessionId !== clientSessionId ||
              saved.clientTimestampMs !== now || saved.tmdbId !== tmdbId || saved.mediaType !== mediaType ||
              saved.seasonNumber !== seasonNumber || saved.episodeNumber !== episodeNumber ||
              typeof saved.played !== "boolean" || typeof saved.lastPlayedAt !== "string" ||
              !Number.isFinite(Date.parse(saved.lastPlayedAt)) ||
              ![saved.positionTicks, saved.durationTicks, saved.playCount, saved.progressPercent, saved.remainingMinutes]
                .every(n => Number.isSafeInteger(n) && n >= 0) ||
              saved.progressPercent > 100 ||
              (durationSeconds > 0 && saved.durationTicks <= 0) ||
              (saved.durationTicks > 0 && saved.positionTicks > saved.durationTicks)) {
            if (isActiveUi()) setSaveState("failed");
            return;
          }
          if (canDeliverReceipt()) {
            onPlaybackRef.current?.({ kind: "saved", receipt: saved, event });
          }
          if (isActiveUi()) {
            setSaveState("saved");
            if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
            saveStatusTimerRef.current = setTimeout(() => {
              saveStatusTimerRef.current = null;
              if (isActiveUi()) setSaveState(prev => (prev === "saved" ? "idle" : prev));
            }, 2_200);
          }
        } catch {
          if (!mountedRef.current) {
            sendBeaconFallback();
            return;
          }
          scheduleRetry(attempt + 1);
        } finally {
          clearTimeout(timeoutTimer);
        }
      };
      void attemptPost(0);
    },
    [episodeNumber, isDemo, mediaType, seasonNumber, tmdbId, viewGeneration, viewScope, source, reference],
  );

  useImperativeHandle(ref, () => ({
    selectSource: selectPlaybackSource,
    flushProgress: () => {
      if (!videoRef.current?.ended) sendProgress("close");
    },
  }));

  const flushLatestProgress = useEffectEvent(() => sendProgress("close"));
  // Navigation in the sheet flushes the previous item before changing src. Global event
  // listeners read the current item instead of flushing stale closures on episode changes.
  useLayoutEffect(() => {
    mountedRef.current = true;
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
      mountedRef.current = false;
      for (const timer of bgSaveTimersRef.current) clearTimeout(timer);
      bgSaveTimersRef.current.clear();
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
          setPlainTrack(selectedSub.id);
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
  }, [selectedSub, useAssRenderer, onToast, url]);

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
    if (trackRef.current?.track !== track) { track.mode = "showing"; return; }
    // Jellyfin Web Firefox workaround: toggle disabled -> showing next tick to clear stale active cues
    track.mode = "disabled";
    if (vttRefreshTimerRef.current) clearTimeout(vttRefreshTimerRef.current);
    vttRefreshTimerRef.current = setTimeout(() => {
      vttRefreshTimerRef.current = null;
      if (trackRef.current?.track === track && track.mode === "disabled") {
        track.mode = "showing";
      }
    }, 0);
  }, []);

  useEffect(() => {
    if (useAssRenderer && assInstanceRef.current) {
      assInstanceRef.current.delay = subOffsetSec;
      return;
    }
    if (selectedSub?.embedded) {
      applyVttOffsetToTrack(selectedSub.embedded, subOffsetSec);
    } else if (useNativeVtt && trackRef.current?.track) {
      const track = trackRef.current.track;
      if (track.cues && track.cues.length > 0) {
        applyVttOffsetToTrack(track, subOffsetSec);
      }
    }
  }, [subOffsetSec, useAssRenderer, useNativeVtt, selectedSub?.embedded, applyVttOffsetToTrack]);

  useEffect(() => {
    const tracks = videoRef.current?.textTracks;
    if (!tracks) return;
    const visible = selectedSub?.embedded ?? (useNativeVtt ? trackRef.current?.track : null);
    showSingleTrack(tracks, visible ?? null);
    if (selectedSub?.embedded) applyVttOffsetToTrack(selectedSub.embedded, subOffsetRef.current);
  }, [embedded, useNativeVtt, selectedSub, applyVttOffsetToTrack]);

  useEffect(() => {
    const track = selectedSub?.embedded ?? (useNativeVtt ? trackRef.current?.track : null);
    if (!track) return;
    const position = () => positionDialogue(track, controlsVisible || subtitleOpen, prefs.size);
    position();
    track.addEventListener("cuechange", position);
    return () => track.removeEventListener("cuechange", position);
  }, [selectedSub, controlsVisible, subtitleOpen, prefs.size, useNativeVtt]);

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
            message: "当前浏览器不支持该音轨解码（AC3 / DTS / TrueHD），可切换外部播放器继续观看。",
          });
        }
      }
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [errorBanner]);

  // Cancel retries, auto-advance countdowns and in-flight reloads immediately on Desktop playback cutoff.
  useEffect(() => {
    const cancelPlayback = (event?: Event) => {
      if (!isPlaybackCutoffForView(event, viewScope, viewGeneration)) return;
      revokedRef.current = true;
      clearTransientTimers();
      setAutoAdvanceCountdown(null);
      setReload(null);
      setShouldAutoPlay(false);
      pendingRecoverySeekRef.current = null;
      pendingSourceSwitchRef.current = null;
      autoRetryCountRef.current = MAX_AUTO_NETWORK_RETRIES;
      const v = videoRef.current;
      if (v) {
        v.pause();
        v.removeAttribute("src");
        v.load();
      }
    };
    const bridge = (window as unknown as { mediaryDesktop?: { onPlaybackCutoff?: (cb: () => void) => () => void } }).mediaryDesktop;
    const unsubscribe = bridge?.onPlaybackCutoff?.(() => cancelPlayback());
    window.addEventListener(PLAYBACK_CUTOFF_EVENT, cancelPlayback);
    return () => {
      unsubscribe?.();
      window.removeEventListener(PLAYBACK_CUTOFF_EVENT, cancelPlayback);
    };
  }, [clearTransientTimers, viewGeneration, viewScope]);

  // Auto-advance 5s countdown on episode end (Filmly `autoSwitchInterval = 5.0s`)
  // Uses `nextEpisodeRef` so parent re-renders NEVER reset the 1-second timer!
  useEffect(() => {
    if (autoAdvanceCountdown === null) return;
    if (!readWebPlaybackPreferences().autoplayNext) {
      setAutoAdvanceCountdown(null);
      return;
    }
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
    (mode: "copy" | ExternalPlayer) => {
      requestedPause.current = null;
      setPauseHint(false);
      if (mode !== "copy" && videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
      sendProgress("pause");
      void copyPlaybackAddress(url, onToast, mode === "copy" ? undefined : mode);
      setHandoffOpen(false);
    },
    [onToast, sendProgress, url],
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
      if (key === " " || key === "k") {
        if (e.altKey || e.ctrlKey || e.metaKey ||
            (key === " " && target?.closest("button, a, select, [role='slider'], [data-radix-popper-content-wrapper]"))) {
          return;
        }
        e.preventDefault();
        if (e.repeat) return;
        if (v.paused) void v.play().catch(() => undefined);
        else {
          requestedPause.current = v;
          v.pause();
        }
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
          selectSubtitle(null);
        } else if (defaultSubId) {
          selectSubtitle(defaultSubId);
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
    [bumpControls, defaultSubId, selectedSubId, selectSubtitle, toggleFullscreen, updateSubOffset],
  );

  const cueSizeClass =
    prefs.size === "sm"
      ? "[&_video::cue]:text-[15px]"
      : prefs.size === "lg"
        ? "[&_video::cue]:text-[24px]"
        : "[&_video::cue]:text-[19px]";

  const stopForPreview = (video: HTMLVideoElement) => {
    if (!isProviderPromoStub(source, video.duration, reference)) return false;
    if (source && !promoFailedRef.current.has(source.mediaSourceId)) {
      promoFailedRef.current.add(source.mediaSourceId);
      setPromoFailedIds([...promoFailedRef.current]);
    }
    hold.current = "promo";
    readyToSyncRef.current = false;
    clearTransientTimers();
    setAutoAdvanceCountdown(null);
    setInterruption("promo");
    setErrorBanner(null);
    video.pause();
    return true;
  };

  const resumeCut = (restart: boolean) => {
    const video = videoRef.current;
    if (!video || hold.current !== "cut" || revokedRef.current) return;
    if (source) acceptedCutRef.current.add(source.mediaSourceId);
    hold.current = null;
    setInterruption(null);
    const at = restart || !reference ? 0 : Math.min(video.duration - 0.1, startSeconds * video.duration / reference);
    pendingInitialSeekRef.current = at > 0 ? at : null;
    readyToSyncRef.current = at === 0;
    video.currentTime = at;
    void video.play().catch(() => undefined);
  };

  const failedPromoSet = new Set(promoFailedIds);
  if (source) failedPromoSet.add(source.mediaSourceId);
  const remainingSources = sources?.filter(s => !failedPromoSet.has(s.mediaSourceId)) ?? [];
  const excludedDrives = new Set(sources?.filter(s => failedPromoSet.has(s.mediaSourceId)).map(s => s.storageId) ?? []);
  if (source) excludedDrives.add(source.storageId);
  const alternative = source && remainingSources.length && onSelectSource
    ? backupEdition(remainingSources, excludedDrives, reference) ?? remainingSources[0]
    : undefined;
  const srcWithReload = reload?.url === url ? `${url}${url.includes("?") ? "&" : "?"}_r=${reload.nonce}` : url;

  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.defaultPlaybackRate = playbackRate;
    video.playbackRate = playbackRate;
  }, [playbackRate]);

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
      className={`relative overflow-hidden bg-black outline-none ${cueSizeClass}`}
      onMouseMove={bumpControls}
      onKeyDown={handleKeyDown}
      tabIndex={0}
    >
      <VideoPlayer title={title}>
        <Container className="group @container/player relative aspect-video w-full bg-black select-none">
          {/* NOTE: NEVER set crossOrigin="use-credentials" — 115/123/Tianyi/Guangya/PikPak 302 CDN redirects fail CORS */}
          <Video
            ref={videoRef}
            playsInline
            autoPlay={shouldAutoPlay}
            className="h-full w-full bg-black object-contain"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              v.playbackRate = playbackRate;
              if (stopForPreview(v)) return;
              if (fallback && source) {
                if (differentCut(reference, v.duration) && !acceptedCutRef.current.has(source.mediaSourceId)) {
                  hold.current = "cut";
                  readyToSyncRef.current = false;
                  setInterruption("cut");
                  v.pause();
                  return;
                }
                announce(switchedVersion(fallback.from, source));
              }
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
            onDurationChange={e => { if (!revokedRef.current) stopForPreview(e.currentTarget); }}
            onPlay={() => {
              requestedPause.current = null;
              setPauseHint(false);
              if (hold.current) { videoRef.current?.pause(); return; }
              if (!pendingSourceSwitchRef.current) setShouldAutoPlay(true);
              setAutoAdvanceCountdown(null);
            }}
            onPlaying={() => {
              if (hold.current) { videoRef.current?.pause(); return; }
              startedRef.current = true;
              sendProgress("timeupdate");
              autoRetryCountRef.current = 0;
              setAutoAdvanceCountdown(null);
            }}
            onSeeking={() => {
              requestedPause.current = null;
              setPauseHint(false);
              setAutoAdvanceCountdown(null);
            }}
            onSeeked={() => {
              if (hold.current) return;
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
              sendProgress("seek");
            }}
            onTimeUpdate={() => {
              if (hold.current) return;
              const v = videoRef.current;
              if (v && readyToSyncRef.current && Number.isFinite(v.currentTime) && v.currentTime > 0) {
                lastKnownGoodPosRef.current = Math.floor(v.currentTime);
              }
              sendProgress("timeupdate");
            }}
            onPause={() => {
              const v = videoRef.current;
              const requested = requestedPause.current;
              requestedPause.current = null;
              setPauseHint(!!v && v === requested && v.paused && !v.ended && !v.seeking && !v.error &&
                !isDemo && !errorBanner && !hold.current && !revokedRef.current && !pendingSourceSwitchRef.current &&
                startedRef.current && readyToSyncRef.current && isMeaningfulResumePosition(v.currentTime, v.duration));
              setControlsVisible(true);
              sendProgress("pause");
            }}
            onEnded={() => {
              requestedPause.current = null;
              setPauseHint(false);
              if (hold.current || (videoRef.current && stopForPreview(videoRef.current))) return;
              setControlsVisible(true);
              sendProgress("ended");
              if (nextEpisodeRef.current && readWebPlaybackPreferences().autoplayNext) {
                setAutoAdvanceCountdown(AUTO_ADVANCE_SECONDS);
              }
            }}
            onError={(e) => {
              requestedPause.current = null;
              setPauseHint(false);
              if (hold.current) return;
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
                // A failed stream request can surface as a browser codec error.
                if (!isDemo && url) {
                  const failedSrc = e.currentTarget.src;
                  void fetch(url, {
                    method: "HEAD",
                    cache: "no-store",
                    redirect: "manual",
                  })
                    .then((res) => {
                      if (videoRef.current?.src !== failedSrc) return;
                      if (res.status === 401) {
                        setErrorBanner({
                          kind: "network",
                          message: "播放凭证已过期，请关闭后重新点击播放获取新链接。",
                        });
                      } else if (res.status === 403) {
                        setErrorBanner({
                          kind: "network",
                          restricted: true,
                          message: "当前连接无法播放此片源。" + PRIVATE_PLAYBACK_HINT,
                        });
                      } else if (res.status === 502) {
                        setErrorBanner({
                          kind: "network",
                          message: "暂时无法读取片源，请检查网络和网盘登录状态后重试。",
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
                srcLang={selectedSub.language || "und"}
                src={`/api/subtitles/${encodeURIComponent(selectedSub.id)}?format=vtt`}
                default
                onError={ev => { ev.stopPropagation(); if(ev.currentTarget === trackRef.current) handleTrackFailure(selectedSub.id); }}
                onLoad={(ev) => {
                  if (ev.currentTarget !== trackRef.current) return;
                  const track = ev.currentTarget.track;
                  if (!track.cues?.length) { handleTrackFailure(selectedSub.id); return; }
                  track.mode = "showing";
                  positionDialogue(track, controlsVisible || subtitleOpen, prefs.size);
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
              (controlsVisible || subtitleOpen) ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs text-white/90">
              <span className="truncate font-medium">{title}</span>
              {selectedSub ? (
                <span className="hidden max-w-44 truncate text-xs text-white/75 sm:block">
                  {subtitleLabel(selectedSub)}
                  {subOffsetSec !== 0 ? ` (${subOffsetSec > 0 ? "+" : ""}${subOffsetSec.toFixed(2)}s)` : ""}
                </span>
              ) : null}
              {saveState !== "idle" ? (
                <span
                  role="status"
                  aria-live="polite"
                  data-save-status={saveState}
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${SAVE_STATUS_STYLES[saveState].className}`}
                >
                  {SAVE_STATUS_STYLES[saveState].label}
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {/* External player handoff */}
              <Popover.Root open={handoffOpen} onOpenChange={setHandoffOpen}>
                <Popover.Trigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-7 rounded-full border-white/15 bg-black/50 px-2.5 text-[11px] text-white hover:bg-black/75"
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                    外部播放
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

          <div className="m2-pause-hint" data-hidden={!(controlsVisible || subtitleOpen)} {...popoverEvents}>
            <TrialHint kind="pause" visible={pauseHint && !errorBanner && !interruption && !isDemo} release={releaseForSync} />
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
            className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-4 pt-6 pb-3 transition-opacity duration-200 @max-[420px]/player:px-2 @max-[420px]/player:pt-2 @max-[420px]/player:pb-1.5 ${
              (controlsVisible || subtitleOpen) ? "opacity-100" : "pointer-events-none opacity-0"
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

            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-white @max-[420px]/player:gap-x-0">
              <div className="flex items-center gap-1.5 @max-[420px]/player:gap-0.5">
                <PlayButton
                  render={(btnProps, state) => (
                    <button
                      {...btnProps}
                      type="button"
                      aria-label={state.paused ? "播放" : "暂停"}
                      onClickCapture={() => { requestedPause.current = state.paused ? null : videoRef.current; }}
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
                  <VolumeSlider.Root className="group/vol relative hidden h-8 w-16 cursor-pointer touch-none items-center py-2 @min-[570px]/player:flex">
                    <VolumeSlider.Track className="relative h-1 w-full rounded-full bg-white/25 transition-all group-hover/vol:h-1.5">
                      <VolumeSlider.Fill className="absolute inset-y-0 left-0 w-[var(--media-slider-fill,0%)] rounded-full bg-white" />
                    </VolumeSlider.Track>
                    <VolumeSlider.Thumb className="absolute top-1/2 left-[var(--media-slider-fill,0%)] h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white before:absolute before:-inset-3 before:content-['']" />
                  </VolumeSlider.Root>
                </div>

                <div className="m2-tabular ml-0.5 flex items-center gap-1 text-xs text-white/85 @max-[370px]/player:flex-col @max-[370px]/player:gap-0 @max-[420px]/player:text-[11px]">
                  <Time.Value type="current" />
                  <span className="text-white/45 @max-[370px]/player:hidden">/</span>
                  <span className="@max-[370px]/player:text-white/70"><Time.Value type="duration" /></span>
                </div>
              </div>

              <div className="ml-auto flex items-center gap-1.5 @max-[420px]/player:gap-0.5">
                {/* Playback speed cycle */}
                <button
                  type="button"
                  onClick={() => {
                    const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
                    const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
                    setTemporaryRate({ itemId, rate: next });
                    if (videoRef.current) videoRef.current.playbackRate = next;
                  }}
                  className="m2-tabular inline-flex h-8 min-w-8 cursor-pointer items-center justify-center rounded-full px-2.5 text-xs text-white/85 hover:bg-white/15 @max-[420px]/player:px-1"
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
                        className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs text-white/85 hover:bg-white/15 @max-[420px]/player:px-1"
                      >
                        片源 <ChevronDown size={12} aria-hidden="true" className="@max-[420px]/player:hidden" />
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

                <Popover.Root open={subtitleOpen} onOpenChange={open=>{setSubtitleOpen(open);setMoreSubtitles(false);bumpControls();}}>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      aria-label="字幕"
                      className={`inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 text-xs transition-colors ${
                        selectedSub
                          ? "bg-[var(--m2-accent)]/25 text-[var(--m2-accent)] hover:bg-[var(--m2-accent)]/35"
                          : "text-white/85 hover:bg-white/15"
                      }`}
                    >
                      <Captions size={15} />
                      <span className="hidden @min-[570px]/player:inline">字幕</span>
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal container={isFullscreen ? (portalContainer ?? fullscreenShellRef.current ?? undefined) : undefined}>
                    <Popover.Content
                      side="top"
                      align="end"
                      sideOffset={10}
                      collisionPadding={12}
                      {...popoverEvents}
                      aria-label={moreSubtitles ? "更多字幕" : "字幕"}
                      onKeyDown={stopPlayerEvent}
                      className="pointer-events-auto z-[600] max-h-[min(72dvh,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain rounded-2xl bg-[var(--m2-paper-2)] p-3 text-[13px] text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)] outline-none"
                      style={{width: moreSubtitles ? "min(380px,calc(100vw - 24px))" : "min(258px,calc(100vw - 24px))"}}
                    >
                      {moreSubtitles && (
                        <button type="button" onClick={()=>setMoreSubtitles(false)}
                          className="mb-1 flex min-h-10 w-full cursor-pointer items-center gap-2 px-2 text-left font-semibold">
                          <ArrowLeft size={16} aria-hidden="true"/>更多字幕
                        </button>
                      )}
                      <button type="button" onClick={()=>{selectSubtitle(null);setSubtitleOpen(false);}}
                        className="flex min-h-10 w-full cursor-pointer items-center justify-between rounded-lg px-2.5 text-left hover:bg-[var(--m2-paper-3)]"
                        aria-pressed={!selectedSub}>
                        <span>关闭字幕</span>
                        {!selectedSub && <Check size={16} aria-hidden="true" className="text-[var(--m2-accent-text)]"/>}
                      </button>
                      {(moreSubtitles ? playableSubs : quickTracks).map((sub, idx, list) => {
                        const baseName = subtitleLabel(sub);
                        const sameLabel = moreSubtitles && !sub.versionLabel && list.filter(item => subtitleLabel(item) === baseName).length > 1;
                        const rankSame = sameLabel ? list.slice(0, idx + 1).filter(item => subtitleLabel(item) === baseName).length : 0;
                        const rawEmbeddedName = sub.embedded && sub.displayTitle && sub.displayTitle !== baseName ? sub.displayTitle : "";
                        const primaryName = sameLabel
                          ? (sub.embedded ? (rawEmbeddedName || `${baseName} · 轨道 ${rankSame}`) : `${baseName} #${rankSame}`)
                          : baseName;
                        return (
                        <button key={sub.id} type="button" aria-pressed={selectedSubId===sub.id}
                          onClick={()=>{selectSubtitle(sub.id);setSubtitleOpen(false);}}
                          className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--m2-paper-3)]">
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium">{primaryName}{moreSubtitles && !sub.embedded ? ` · ${sub.ext.toUpperCase()}` : ""}</span>
                            {moreSubtitles && <small className="mt-1 block break-words text-xs text-[var(--m2-ink-2)]">
                              {[sub.embedded ? "内嵌" : sub.source === "drive" ? "随片" : sub.origin === "cinema" ? "影院共享" : "本机",
                                sub.versionLabel, sub.isForced && "强制", sub.isHearingImpaired && "听障",
                                sub.cinemaPreferred ? "影院首选" : sub.userDefault && "本机首选"].filter(Boolean).join(" · ")}
                            </small>}
                          </span>
                          {selectedSubId===sub.id && <Check size={16} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden="true"/>}
                        </button>
                      );})}
                      {!moreSubtitles && <button type="button" onClick={()=>setMoreSubtitles(true)}
                        className="mt-1 flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)]">
                        <span>更多字幕</span><ChevronRight size={16} aria-hidden="true"/>
                      </button>}
                      {moreSubtitles && <>
                        {bitmapSubs.length>0 && <p className="mx-2.5 text-xs text-[var(--m2-ink-2)]">另有 {bitmapSubs.length} 份图形字幕，可在桌面播放器使用。</p>}
                        {selectedSub && (selectedSub.ext === "ass" || selectedSub.ext === "ssa") && (
                          <button type="button" onClick={()=>{setPlainTrack(undefined);updatePrefs({preferStyledAss:!useAssRenderer});}}
                            className="flex min-h-10 w-full cursor-pointer items-center justify-between px-2.5 text-[var(--m2-ink-2)]">
                            <span>字幕样式</span><span>{useAssRenderer?"原版特效":"简洁"}</span>
                          </button>
                        )}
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
                                className="min-h-9 flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                −2s
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev - 0.25)}
                                className="min-h-9 flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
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
                                className="min-h-9 flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
                              >
                                +0.25s
                              </button>
                              <button
                                type="button"
                                onClick={() => updateSubOffset((prev) => prev + 2)}
                                className="min-h-9 flex-1 cursor-pointer rounded-[7px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] py-1 text-center hover:border-[var(--m2-rule)]"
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
                        <div className="mt-3 border-t border-[var(--m2-rule-subtle)] pt-3">
                          {subtitleManager}
                        </div>
                      </>}
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>

                <PiPButton
                  render={(btnProps) => (
                    <button
                      {...btnProps}
                      type="button"
                      aria-label="画中画"
                      className="hidden h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/85 hover:bg-white/15 @min-[570px]/player:flex"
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
          {announcement && !interruption && (
            <div className="pointer-events-none absolute top-[18%] left-1/2 z-40 w-max max-w-[90%] -translate-x-1/2 rounded-2xl bg-black/75 px-4 py-2 text-center text-[13px] font-medium text-white backdrop-blur-md" role="status">
              {announcement}
            </div>
          )}
          {interruption && (
            <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-black/85 px-5 text-center text-white"
              role="alert" onKeyDown={stopPlayerEvent}>
              <p className="m-0 max-w-[28em] text-[15px] leading-relaxed text-balance @max-[460px]/player:text-[13px]">
                {interruption === "cut" ? "这个版本的片长不同，原进度可能对应不同画面。" :
                  !alternative && (sources?.length ?? 0) > 1 ? "其他版本也暂时没有返回正片，请稍后重试。" :
                  Math.abs((videoRef.current?.duration ?? 0) - 60) <= 5 ? PROVIDER_PROMO : "该网盘暂时没有返回正片，请重试或切换其他版本。"}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {interruption === "promo" ? <>
                  {alternative && <Button size="sm" onClick={() => selectPlaybackSource(alternative.mediaSourceId)}>切换其他版本</Button>}
                  <Button size="sm" variant={alternative ? "secondary" : "primary"} onClick={() => {
                    if (revokedRef.current) return;
                    hold.current = null;
                    setInterruption(null);
                    pendingRecoverySeekRef.current = lastKnownGoodPosRef.current;
                    setShouldAutoPlay(true);
                    reloadStream();
                  }}>重试</Button>
                </> : <>
                  {startSeconds > 0 && <Button size="sm" onClick={() => resumeCut(false)}>按比例继续</Button>}
                  <Button size="sm" variant="secondary" onClick={() => resumeCut(true)}>从头播放</Button>
                </>}
                <Button size="sm" variant="ghost" onClick={onClose}>返回</Button>
              </div>
            </div>
          )}
        </Container>
      </VideoPlayer>

      {/* Codec / Silent Audio / Network Health Banner */}
      {errorBanner ? (
        <div role={errorBanner.kind === "network" || errorBanner.kind === "codec" ? "alert" : "status"}
          className="m2-player-issue" onKeyDown={stopPlayerEvent}>
          <span className="inline-flex items-center gap-2 text-left text-pretty">
            <AlertTriangle size={14} className="shrink-0 text-[var(--m2-warn)]" aria-hidden="true" />
            {errorBanner.message}
          </span>
          <div className="flex flex-wrap items-center justify-center gap-1.5">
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
          {!isDemo && (errorBanner.kind !== "network" || errorBanner.restricted) && <PlaybackDownloads release={releaseForSync} />}
        </div>
      ) : null}
    </div>
  );
}
