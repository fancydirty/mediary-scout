"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Film,
  Loader2,
  MonitorPlay,
  Play,
  RefreshCw,
  X,
} from "lucide-react";
import {
  PLAYBACK_TICKS_PER_SECOND,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import {
  requestSeasonAction,
  requestSeriesAction,
  requestTrackingAction,
} from "../app/actions";
import { copyPlaybackAddress, EXTERNAL_PLAYERS, externalPlayerHref, type ExternalPlayer } from "../lib/player-handoff";
import type { LocalSubtitleClientItem } from "../lib/subtitle-api-auth";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { ACTIVITY_REFRESH_EVENT, useCinemaOverlay, type MediaSheetTarget } from "./cinema-overlay-context";
import type { CinemaWebPlayerHandle, CinemaWebPlayerSyncInfo, MediaSourceOption } from "./cinema-web-player";
import { CueFace } from "./mediary-brand";
import type { SideChatTopic } from "./feed/feed-side-chat";
import { EpisodeGuide } from "./media-sheet/episode-guide";
import {
  episodeNumFromCode,
  formatRemainingMinutes,
  formatSourceLabel,
  pickPlaybackSource,
  playableMediaSources,
  resolveConsecutivePlayableQueueAfter,
  resolveNextConsecutivePlayableEpisode,
  resolvePrimaryPlaybackTarget,
} from "./media-sheet/playback-target";
import { SubtitleSection } from "./media-sheet/subtitle-section";
import { UntrackFooter } from "./media-sheet/untrack-footer";

const CinemaWebPlayer = dynamic(
  () => import("./cinema-web-player").then((m) => m.CinemaWebPlayer),
  { ssr: false, loading: () => <div className="grid aspect-video w-full place-items-center bg-black" role="status"><Loader2 className="animate-spin" /><span className="sr-only">准备播放…</span></div> },
);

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
  onMpvEvent?: (cb: (ev: DesktopMpvEvent) => void) => () => void;
}

function getDesktopBridge(): DesktopMpvBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { mediaryDesktop?: DesktopMpvBridge };
  return w.mediaryDesktop ?? null;
}

type PlayerMode = "mpv" | "web" | "copy";

function buildPlayUrl(embyItemId: string, token: string, mediaSourceId?: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const source = mediaSourceId ? `&MediaSourceId=${encodeURIComponent(mediaSourceId)}` : "";
  return `${origin}/emby/Videos/${encodeURIComponent(embyItemId)}/stream?Static=true&api_key=${encodeURIComponent(token)}${source}`;
}

function normalizeSubtitleScopeKey(seasonNumber: number, episodeCode: string): string {
  const cleaned = episodeCode.trim().toUpperCase();
  const epMatch = /^(?:S\d{1,3})?E(\d{1,4})$/i.exec(cleaned);
  const normCode = epMatch ? `E${String(Number(epMatch[1])).padStart(2, "0")}` : cleaned;
  return `${Math.trunc(seasonNumber)}:${normCode}`;
}

function matchSubtitlesForPlay(
  all: MediaSheetSubtitle[] | undefined,
  kind: "movie" | "tv",
  seasonNumber: number,
  episodeNumber: number,
): MediaSheetSubtitle[] {
  if (!all || all.length === 0) return [];
  if (kind === "movie") return all;
  const padded = `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
  return all.filter(
    (s) =>
      (s.seasonNumber === seasonNumber && s.episodeCode.toUpperCase() === padded) ||
      (s.seasonNumber === seasonNumber && episodeNumFromCode(s.episodeCode) === episodeNumber),
  );
}

function pickInitialSeasonNumber(response: MediaSheetResponse): number {
  if (response.view.kind !== "tv" || response.view.seasons.length === 0) return 1;
  const target = resolvePrimaryPlaybackTarget(response);
  if (
    target &&
    response.view.seasons.some((season) => season.seasonNumber === target.seasonNumber)
  ) {
    return target.seasonNumber;
  }
  const firstObtainedTracked = response.view.seasons.find((s) => s.tracked && s.obtainedCount > 0);
  if (firstObtainedTracked) return firstObtainedTracked.seasonNumber;
  const firstTracked = response.view.seasons.find((s) => s.tracked);
  if (firstTracked) return firstTracked.seasonNumber;
  return response.view.seasons[0]!.seasonNumber;
}

interface ActivePlayTarget {
  embyItemId: string;
  token: string;
  title: string;
  url: string;
  mediaSourceId?: string | undefined;
  seasonNumber: number;
  episodeNumber: number;
  startSeconds: number;
}

const TitleChat = dynamic(() => import("./feed/feed-side-chat").then((module) => module.FeedSideChatSession), {
  loading: () => <div className="m-auto" role="status"><CueFace size={42} /><span className="sr-only">打开影伴…</span></div>,
});

function matchesTarget(target: MediaSheetTarget, view: MediaSheetResponse["view"]) {
  return target.tmdbId === view.tmdbId && (!target.mediaType || (target.mediaType === "movie") === (view.kind === "movie"));
}

export function MediaDetailSheet({
  storageId,
  initialPayload = null,
}: {
  storageId?: string | undefined;
  initialPayload?: MediaSheetResponse | null;
}) {
  const router = useRouter();
  const { mediaTarget, closeMediaSheet, dismissMediaSheetForNavigation, refreshActivity, showToast } = useCinemaOverlay();
  const [chat, setChat] = useState<SideChatTopic | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const guideRef = useRef<HTMLElement>(null);
  const returnPoint = useRef<{ trigger: HTMLButtonElement; scrollTop: number } | null>(null);
  useLayoutEffect(() => {
    if (chat || !returnPoint.current) return;
    const { trigger, scrollTop } = returnPoint.current;
    returnPoint.current = null;
    if (!trigger?.isConnected) return;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollTop;
    trigger.focus({ preventScroll: true });
  }, [chat]);
  const [loading, setLoading] = useState(false);
  const [payload, setPayload] = useState<MediaSheetResponse | null>(initialPayload);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeSeason, setActiveSeason] = useState<number>(() =>
    initialPayload ? pickInitialSeasonNumber(initialPayload) : 1,
  );
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [playMenuOpen, setPlayMenuOpen] = useState(false);
  const [webPlayItem, setWebPlayItem] = useState<ActivePlayTarget | null>(null);
  const webPlayerRef = useRef<CinemaWebPlayerHandle>(null);
  const playerOrigin = useRef<{ top: number; trigger: Element | null; auto: boolean } | null>(null);
  const [selectedMovieSource, setSelectedMovieSource] = useState<string>();
  const [preferredStorageId, setPreferredStorageId] = useState<string>();
  const [episodeSourceOverrides, setEpisodeSourceOverrides] = useState<Record<string, string>>({});
  const movieSourceGroupName = useId();
  const [isDesktopEnv, setIsDesktopEnv] = useState(false);
  const [desktopMpvReady, setDesktopMpvReady] = useState(false);
  const [desktopMpvHint, setDesktopMpvHint] = useState<string>(
    "macOS: brew install mpv · Windows: winget install shinchiro.mpv",
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isIndexingPlayback, setIsIndexingPlayback] = useState(false);
  const [indexSettledSessionKey, setIndexSettledSessionKey] = useState<string | null>(null);

  const [subtitleDetailsById, setSubtitleDetailsById] = useState<Record<string, LocalSubtitleClientItem>>({});
  const [preferredSubSelection, setPreferredSubSelection] = useState<{ id: string; seq: number } | null>(null);

  const playedDuringSessionRef = useRef(false);
  const reloadAbortRef = useRef<AbortController | null>(null);
  const subDetailsAbortRef = useRef<AbortController | null>(null);
  const playbackIndexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoIndexedKeyRef = useRef<string | null>(null);
  const openSessionSeqRef = useRef(0);
  const pendingAutoPlayTargetRef = useRef<MediaSheetTarget | null>(null);

  const probeDesktopMpv = useCallback(async (): Promise<boolean> => {
    const bridge = getDesktopBridge();
    if (!bridge) return false;
    setIsDesktopEnv(Boolean(bridge.isDesktop));
    if (!bridge.isMpvAvailable) return false;
    try {
      const res = await bridge.isMpvAvailable();
      const ready = Boolean(res.available);
      setDesktopMpvReady(ready);
      if (res.installHint) setDesktopMpvHint(res.installHint);
      return ready;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    void probeDesktopMpv();
  }, [probeDesktopMpv]);

  const fetchSubtitleDetails = useCallback(
    (tmdbId: number, mt: "movie" | "tv" | "anime", isDemo: boolean) => {
      subDetailsAbortRef.current?.abort();
      if (isDemo) {
        setSubtitleDetailsById({});
        return;
      }
      const ctrl = new AbortController();
      subDetailsAbortRef.current = ctrl;
      const qs = new URLSearchParams({ tmdbId: String(tmdbId), mediaType: mt });
      void fetch(`/api/subtitles?${qs.toString()}`, { cache: "no-store", signal: ctrl.signal })
        .then((res) => (res.ok ? (res.json() as Promise<{ subtitles?: LocalSubtitleClientItem[] }>) : null))
        .then((data) => {
          if (ctrl.signal.aborted || !data?.subtitles) return;
          const next: Record<string, LocalSubtitleClientItem> = {};
          for (const item of data.subtitles) next[item.id] = item;
          setSubtitleDetailsById(next);
        })
        .catch(() => undefined);
    },
    [],
  );

  const reloadMediaSheet = useCallback(() => {
    if (!mediaTarget) return;
    reloadAbortRef.current?.abort();
    const ctrl = new AbortController();
    reloadAbortRef.current = ctrl;
    const expectedTmdbId = mediaTarget.tmdbId;
    const qs = new URLSearchParams();
    if (mediaTarget.mediaType) qs.set("t", mediaTarget.mediaType);
    if (storageId) qs.set("w", storageId);
    void fetch(`/api/media/${expectedTmdbId}?${qs.toString()}`, {
      cache: "no-store",
      signal: ctrl.signal,
    })
      .then((res) => (res.ok ? (res.json() as Promise<MediaSheetResponse>) : null))
      .then((json) => {
        if (!ctrl.signal.aborted && json?.view && matchesTarget(mediaTarget, json.view)) {
          setPayload(json);
          const mt: "movie" | "tv" | "anime" =
            json.view.kind === "movie" ? "movie" : (json.view.mediaType ?? "tv");
          fetchSubtitleDetails(json.view.tmdbId, mt, json.isDemo);
        }
      })
      .catch(() => undefined);
  }, [fetchSubtitleDetails, mediaTarget, storageId]);

  useEffect(() => {
    return () => {
      reloadAbortRef.current?.abort();
      subDetailsAbortRef.current?.abort();
      if (playbackIndexPollTimerRef.current) {
        clearTimeout(playbackIndexPollTimerRef.current);
        playbackIndexPollTimerRef.current = null;
      }
    };
  }, [mediaTarget]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.onMpvEvent) return;
    return bridge.onMpvEvent((ev) => {
      if (ev.type === "error" && ev.message) {
        showToast(ev.message);
      } else if (ev.type === "ended") {
        playedDuringSessionRef.current = true;
        if (mediaTarget) {
          reloadMediaSheet();
        } else {
          router.refresh();
        }
        refreshActivity();
      }
    });
  }, [mediaTarget, refreshActivity, reloadMediaSheet, router, showToast]);

  useEffect(() => {
    openSessionSeqRef.current += 1;
    pendingAutoPlayTargetRef.current = null;
    if (mediaTarget?.autoPlay) void import("./cinema-web-player");
    playerOrigin.current = null;
    returnPoint.current = null;
    setChat(null);
    setBusyAction(null);
    if (!mediaTarget) {
      setPayload(null);
      setPlayMenuOpen(false);
      setWebPlayItem(null);
      setIsIndexingPlayback(false);
      setIndexSettledSessionKey(null);
      autoIndexedKeyRef.current = null;
      return;
    }
    let alive = true;
    setLoading(true);
    setErrorText(null);
    setPayload(null);
    setOverviewExpanded(false);
    setPlayMenuOpen(false);
    setWebPlayItem(null);
    setSelectedMovieSource(undefined);
    setPreferredStorageId(undefined);
    setEpisodeSourceOverrides({});
    setIsIndexingPlayback(false);
    setIndexSettledSessionKey(null);
    setSubtitleDetailsById({});

    const qs = new URLSearchParams();
    if (mediaTarget.mediaType) qs.set("t", mediaTarget.mediaType);
    if (storageId) qs.set("w", storageId);

    fetch(`/api/media/${mediaTarget.tmdbId}?${qs.toString()}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error("暂时读取不到这部影片的详细信息");
        return (await res.json()) as MediaSheetResponse;
      })
      .then((json) => {
        if (!alive) return;
        if (!json.view || !matchesTarget(mediaTarget, json.view)) throw new Error("无法核实这部作品，请重试。");
        // A second open can render with the previous response for this same title.
        // Only this request can arm autoplay, after the current files have been checked.
        pendingAutoPlayTargetRef.current = mediaTarget.autoPlay ? mediaTarget : null;
        setPayload(json);
        const selectedSeason = mediaTarget.seasonNumber;
        setActiveSeason(selectedSeason && json.view.kind === "tv" && json.view.seasons.some(s => s.seasonNumber === selectedSeason)
          ? selectedSeason : pickInitialSeasonNumber(json));
        const mt: "movie" | "tv" | "anime" =
          json.view.kind === "movie" ? "movie" : (json.view.mediaType ?? "tv");
        fetchSubtitleDetails(json.view.tmdbId, mt, json.isDemo);
      })
      .catch((err) => {
        if (alive) setErrorText(err instanceof Error ? err.message : "加载失败");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [fetchSubtitleDetails, mediaTarget, storageId]);

  const view = payload?.view ?? null;
  const mediaType: "movie" | "tv" | "anime" = view
    ? view.kind === "movie"
      ? "movie"
      : (view.mediaType ?? "tv")
    : "movie";

  useEffect(() => {
    if (!view?.acquiring) return;
    const onChange = () => reloadMediaSheet();
    window.addEventListener(ACTIVITY_REFRESH_EVENT, onChange);
    return () => window.removeEventListener(ACTIVITY_REFRESH_EVENT, onChange);
  }, [view?.acquiring, reloadMediaSheet]);

  const currentSessionKey = view ? `${openSessionSeqRef.current}:${mediaType}:${view.tmdbId}` : null;
  const indexAttemptSettled = Boolean(currentSessionKey && indexSettledSessionKey === currentSessionKey);

  // Silent background playback-index self-healing (zero user chore buttons, zero toast spam)
  const startTargetedPlaybackIndex = useCallback(async (sessionKey: string) => {
    if (!view || !payload || payload.isDemo || isIndexingPlayback) return;
    if (playbackIndexPollTimerRef.current) {
      clearTimeout(playbackIndexPollTimerRef.current);
      playbackIndexPollTimerRef.current = null;
    }
    const targetTmdbId = view.tmdbId;
    const targetMediaType = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
    setIsIndexingPlayback(true);
    try {
      const res = await fetch(`/api/media/${targetTmdbId}/playback-index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaType: targetMediaType }),
      });
      if (!res.ok) {
        setIsIndexingPlayback(false);
        setIndexSettledSessionKey(sessionKey);
        return;
      }
      const poll = async (): Promise<void> => {
        const status = (await fetch(`/api/media/${targetTmdbId}/playback-index`, { cache: "no-store" })
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null)) as {
          snapshot?: {
            status?: string;
          };
        } | null;
        if (status?.snapshot?.status === "completed" || status?.snapshot?.status === "failed") {
          playbackIndexPollTimerRef.current = null;
          setIsIndexingPlayback(false);
          setIndexSettledSessionKey(sessionKey);
          reloadMediaSheet();
        } else if (status?.snapshot?.status === "running") {
          playbackIndexPollTimerRef.current = setTimeout(() => {
            void poll();
          }, 1500);
        } else {
          playbackIndexPollTimerRef.current = null;
          setIsIndexingPlayback(false);
          setIndexSettledSessionKey(sessionKey);
          reloadMediaSheet();
        }
      };
      playbackIndexPollTimerRef.current = setTimeout(() => {
        void poll();
      }, 1000);
    } catch {
      setIsIndexingPlayback(false);
      setIndexSettledSessionKey(sessionKey);
    }
  }, [isIndexingPlayback, payload, reloadMediaSheet, view]);

  useEffect(() => {
    if (!mediaTarget || loading || !payload || !view || payload.isDemo || !currentSessionKey) return;
    if (!matchesTarget(mediaTarget, view)) return;
    if (!payload.virtualEmbyEnabled || !payload.playbackIndex.repairable) return;
    if (payload.playbackIndex.unindexedEpisodes <= 0) return;

    if (autoIndexedKeyRef.current === currentSessionKey) return;
    autoIndexedKeyRef.current = currentSessionKey;
    void startTargetedPlaybackIndex(currentSessionKey);
  }, [currentSessionKey, loading, mediaTarget, payload, startTargetedPlaybackIndex, view]);

  const isTracked = view
    ? view.kind === "movie"
      ? view.state !== "untracked"
      : view.aggregate !== "untracked" || view.seasons.some((s) => s.tracked)
    : false;
  const backdropUrl = view ? tmdbImageUrl(view.backdropPath ?? view.posterPath, "w1280") : null;

  const effectiveSubtitles = useMemo<MediaSheetSubtitle[]>(
    () => payload?.subtitles ?? [],
    [payload],
  );

  const timelineEpisode = mediaTarget?.fromTimeline && view?.kind === "tv"
    ? mediaTarget.seasonNumber === activeSeason ? mediaTarget.episodeNumber ?? null : null
    : undefined;
  const primaryTarget = useMemo(
    () => resolvePrimaryPlaybackTarget(payload, { isIndexingPlayback, indexAttemptSettled, seasonNumber: activeSeason,
      ...(mediaTarget?.fromTimeline ? { timelineEpisode: mediaTarget.episodeNumber ?? null, timelineSeason: mediaTarget.seasonNumber } : {}) }),
    [activeSeason, indexAttemptSettled, isIndexingPlayback, payload, mediaTarget],
  );
  const primaryPlay = primaryTarget?.status === "playable" ? primaryTarget : null;

  const handleWebProgressSynced = useCallback((info: CinemaWebPlayerSyncInfo) => {
    playedDuringSessionRef.current = true;
    setPayload((prev) => {
      if (!prev) return prev;
      const key = `${info.seasonNumber}:${info.episodeNumber}`;
      const existing = prev.progressByEpisode[key];
      const durationTicks =
        info.durationSeconds > 0
          ? Math.round(info.durationSeconds * PLAYBACK_TICKS_PER_SECOND)
          : (existing?.durationTicks ?? 0);
      const durSec = durationTicks / PLAYBACK_TICKS_PER_SECOND;
      const effectivePlayed = Boolean(
        info.played || existing?.played || hasReachedWatchedThreshold(info.positionSeconds, durSec),
      );
      const positionTicks = effectivePlayed ? 0 : Math.round(info.positionSeconds * PLAYBACK_TICKS_PER_SECOND);
      const posSec = positionTicks / PLAYBACK_TICKS_PER_SECOND;
      const hasResume = !effectivePlayed && isMeaningfulResumePosition(posSec, durSec);
      const progressPercent =
        info.progressPercent ??
        (effectivePlayed
          ? 100
          : hasResume && durationTicks > 0
            ? Math.min(99, Math.max(1, Math.round((positionTicks / durationTicks) * 100)))
            : 0);
      const remainingMinutes =
        info.remainingMinutes ??
        (effectivePlayed || !hasResume || durationTicks <= positionTicks
          ? 0
          : Math.max(1, Math.ceil((durationTicks - positionTicks) / PLAYBACK_TICKS_PER_SECOND / 60)));
      return {
        ...prev,
        progressByEpisode: {
          ...prev.progressByEpisode,
          [key]: {
            seasonNumber: info.seasonNumber,
            episodeNumber: info.episodeNumber,
            played: effectivePlayed,
            positionTicks,
            durationTicks,
            progressPercent,
            remainingMinutes,
            lastPlayedAt: new Date().toISOString(),
          },
        },
      };
    });
  }, []);

  const movieBadges = view?.kind === "movie" ? view.driveBadges : undefined;
  const movieSources = useMemo(() => playableMediaSources(movieBadges), [movieBadges]);
  const activeMovieSource = pickPlaybackSource(movieSources, undefined, selectedMovieSource);

  const sourcesForItem = useCallback((seasonNumber: number, episodeNumber: number) => {
    if (view?.kind === "movie") return movieSources;
    const episode = view?.seasons.find((s) => s.seasonNumber === seasonNumber)?.episodes.find(
      (ep) => episodeNumFromCode(ep.episodeCode) === episodeNumber,
    );
    return playableMediaSources(episode?.driveBadges);
  }, [movieSources, view]);

  const rememberPlaybackSource = useCallback((source: MediaSourceOption, seasonNumber: number, episodeNumber: number) => {
    if (view?.kind === "movie") {
      setSelectedMovieSource(source.mediaSourceId);
    } else {
      setPreferredStorageId(source.storageId);
      setEpisodeSourceOverrides((prev) => ({ ...prev, [`${seasonNumber}:${episodeNumber}`]: source.mediaSourceId }));
    }
  }, [view?.kind]);

  const resolvePlaybackSource = useCallback((seasonNumber: number, episodeNumber: number, mediaSourceId?: string) => {
    const sources = sourcesForItem(seasonNumber, episodeNumber);
    return sources.find((option) => option.mediaSourceId === mediaSourceId) ??
      (view?.kind === "movie" ? activeMovieSource : pickPlaybackSource(
        sources, preferredStorageId, episodeSourceOverrides[`${seasonNumber}:${episodeNumber}`],
      ));
  }, [activeMovieSource, episodeSourceOverrides, preferredStorageId, sourcesForItem, view?.kind]);
  const primaryPlayUrl = primaryPlay ? buildPlayUrl(
    primaryPlay.embyItemId, primaryPlay.token, resolvePlaybackSource(primaryPlay.seasonNumber, primaryPlay.episodeNumber)?.mediaSourceId,
  ) : "";

  const launchPlayer = useCallback(
    (
      embyItemId: string,
      token: string,
      title: string,
      mode: PlayerMode,
      meta?: {
        seasonNumber?: number;
        episodeNumber?: number;
        startSeconds?: number;
        mediaSourceId?: string | undefined;
        rememberSource?: boolean | undefined;
        auto?: boolean;
      },
    ) => {
      if (mode !== "copy") {
        pendingAutoPlayTargetRef.current = null;
      }
      const seasonNumber = meta?.seasonNumber ?? 1;
      const episodeNumber = meta?.episodeNumber ?? 1;
      const startSeconds = meta?.startSeconds ?? 0;
      const source = resolvePlaybackSource(seasonNumber, episodeNumber, meta?.mediaSourceId);
      const queuePreferredStorage = meta?.rememberSource && source ? source.storageId : preferredStorageId;
      if (meta?.rememberSource && source) rememberPlaybackSource(source, seasonNumber, episodeNumber);
      const url = buildPlayUrl(embyItemId, token, source?.mediaSourceId);
      const matchedSubs = view
        ? matchSubtitlesForPlay(effectiveSubtitles, view.kind === "movie" ? "movie" : "tv", seasonNumber, episodeNumber)
        : [];

      if (mode === "mpv") {
        const bridge = getDesktopBridge();
        setPlayMenuOpen(false);
        if (!bridge?.playWithMpv || !view) {
          showToast("当前不在桌面端，请选用 IINA / Infuse / PotPlayer 或网页播放");
          return;
        }
        const resolvedMediaType: "movie" | "tv" | "anime" =
          view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
        const progEntry = payload?.progressByEpisode[`${seasonNumber}:${episodeNumber}`];
        const knownDurationSeconds =
          progEntry && progEntry.durationTicks > 0
            ? Math.round(progEntry.durationTicks / PLAYBACK_TICKS_PER_SECOND)
            : undefined;
        const queue =
          view.kind === "tv" && payload
            ? resolveConsecutivePlayableQueueAfter(
                view,
                payload.playbackTokens,
                payload.progressByEpisode,
                seasonNumber,
                episodeNumber,
              ).map((q) => {
                const qSubs = matchSubtitlesForPlay(effectiveSubtitles, "tv", q.seasonNumber, q.episodeNumber);
                const queueSource = pickPlaybackSource(
                  sourcesForItem(q.seasonNumber, q.episodeNumber),
                  queuePreferredStorage,
                  episodeSourceOverrides[`${q.seasonNumber}:${q.episodeNumber}`],
                );
                return {
                  url: buildPlayUrl(q.embyItemId, q.token, queueSource?.mediaSourceId),
                  title: q.title,
                  startSeconds: q.startSeconds,
                  ...(q.knownDurationSeconds !== undefined ? { knownDurationSeconds: q.knownDurationSeconds } : {}),
                  ...(qSubs.length > 0
                    ? {
                        subtitles: qSubs.map((s) => ({
                          id: s.id,
                          ext: s.ext,
                          displayTitle: s.displayTitle,
                          language: s.language,
                          isDefault: s.isDefault,
                        })),
                      }
                    : {}),
                  embyItemId: q.embyItemId,
                  tmdbId: view.tmdbId,
                  mediaType: resolvedMediaType,
                  seasonNumber: q.seasonNumber,
                  episodeNumber: q.episodeNumber,
                };
              })
            : [];
        void bridge
          .playWithMpv({
            url,
            title,
            startSeconds,
            ...(knownDurationSeconds !== undefined ? { knownDurationSeconds } : {}),
            subtitles: matchedSubs.map((s) => ({
              id: s.id,
              ext: s.ext,
              displayTitle: s.displayTitle,
              language: s.language,
              isDefault: s.isDefault,
            })),
            ...(queue.length > 0 ? { queue } : {}),
            embyItemId,
            tmdbId: view.tmdbId,
            mediaType: resolvedMediaType,
            seasonNumber,
            episodeNumber,
          })
          .then((res) => {
            if (!res.ok) {
              showToast(res.error ?? "启动桌面硬解播放器失败");
            } else {
              showToast(`已启动巡影桌面播放器：${title}`);
            }
          })
          .catch(() => showToast("启动桌面播放器失败"));
        return;
      }

      if (mode === "web") {
        if (!getDesktopBridge()?.isDesktop && !playerOrigin.current) {
          playerOrigin.current = { top: scrollRef.current?.scrollTop ?? 0, trigger: document.activeElement, auto: Boolean(meta?.auto) };
        }
        webPlayerRef.current?.flushProgress();
        setWebPlayItem({
          embyItemId,
          token,
          title,
          url,
          mediaSourceId: source?.mediaSourceId,
          seasonNumber,
          episodeNumber,
          startSeconds,
        });
        setPlayMenuOpen(false);
        return;
      }
      void copyPlaybackAddress(url, showToast).then((ok) => {
        if (!ok) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    },
    [effectiveSubtitles, episodeSourceOverrides, payload?.playbackTokens, payload?.progressByEpisode,
      preferredStorageId, rememberPlaybackSource, resolvePlaybackSource, showToast, sourcesForItem, view],
  );

  const launchPrimaryPlayer = (mode: PlayerMode) => {
    if (primaryPlay) launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, mode, primaryPlay);
  };

  const launchPrimaryExternalPlayer = (player: ExternalPlayer) => {
    // Let the anchor take the native navigation; copy that exact URL too.
    pendingAutoPlayTargetRef.current = null;
    void copyPlaybackAddress(primaryPlayUrl, showToast, player);
    setPlayMenuOpen(false);
  };

  // Auto-play once per `mediaTarget` — including seamlessly after silent playback-index heal completes!
  useEffect(() => {
    if (!mediaTarget?.autoPlay || loading || !payload || !view || !matchesTarget(mediaTarget, view)) return;
    if (pendingAutoPlayTargetRef.current !== mediaTarget || primaryTarget?.status === "preparing") return;
    pendingAutoPlayTargetRef.current = null;
    if (mediaTarget.fromTimeline && view.kind === "tv") {
      if (primaryPlay?.seasonNumber !== mediaTarget.seasonNumber || primaryPlay?.episodeNumber !== mediaTarget.episodeNumber) return;
    } else if (mediaTarget.episodeNumber != null) {
      const fresh = resolvePrimaryPlaybackTarget(payload, { isIndexingPlayback, indexAttemptSettled });
      if (!primaryPlay || fresh?.status !== "playable" || fresh.episodeNumber !== mediaTarget.episodeNumber ||
          fresh.seasonNumber !== mediaTarget.seasonNumber || primaryPlay.embyItemId !== fresh.embyItemId) {
        showToast("观看进度或片源已更新，请重新选择分集。");
        return;
      }
    }
    if (!primaryPlay) return;
    launchPlayer(
      primaryPlay.embyItemId,
      primaryPlay.token,
      primaryPlay.title,
      desktopMpvReady ? "mpv" : "web",
      {
        seasonNumber: primaryPlay.seasonNumber,
        episodeNumber: primaryPlay.episodeNumber,
        startSeconds: primaryPlay.startSeconds,
        auto: true,
      },
    );
  }, [desktopMpvReady, indexAttemptSettled, isIndexingPlayback, launchPlayer, loading, mediaTarget, payload, primaryPlay, primaryTarget, showToast, view]);

  const handleAcquisitionResult = (status: string, session: number) => {
    refreshActivity();
    if (session !== openSessionSeqRef.current) return;
    if (status === "reserved") {
      reloadMediaSheet();
    } else if (["requested", "queued", "active_workflow"].includes(status)) {
      setPayload((prev) => prev ? { ...prev, view: { ...prev.view, acquiring: true,
        acquisitionStatus: status === "active_workflow" ? "running" : "queued" } } : prev);
      reloadMediaSheet();
    }
  };

  const acquireSeason = async (seasonNumber: number) => {
    if (!view || payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可直接一键获取");
      return;
    }
    const session = openSessionSeqRef.current;
    setBusyAction(`season-${seasonNumber}`);
    try {
      const res = await requestSeasonAction({ tmdbId: view.tmdbId, title: view.title, seasonNumber, storageId });
      showToast(res.message);
      handleAcquisitionResult(res.status, session);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      if (session === openSessionSeqRef.current) setBusyAction(null);
    }
  };

  const acquireTitle = async () => {
    if (!view || payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可直接一键获取");
      return;
    }
    const session = openSessionSeqRef.current;
    setBusyAction("title");
    try {
      const res =
        view.kind === "movie"
          ? await requestTrackingAction({
              title: view.title,
              candidateId: `tmdb_movie_${view.tmdbId}`,
              currentState: view.canReserve ? "can_reserve" : view.state === "untracked" || view.state === "missing" ? "can_request" : "already_tracked",
              ...(storageId ? { storageId } : {}),
            })
          : await requestSeriesAction({
              title: view.title,
              candidateId: `tmdb_tv_${view.tmdbId}_s${view.seasons[0]?.seasonNumber ?? 1}`,
              storageId,
            });
      showToast(res.message);
      handleAcquisitionResult(res.status, session);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      if (session === openSessionSeqRef.current) setBusyAction(null);
    }
  };

  const currentSeasonObj =
    view?.kind === "tv"
      ? view.seasons.find((s) => s.seasonNumber === activeSeason) ?? view.seasons[0] ?? null
      : null;

  const trackedSeasons = useMemo(
    () => (view?.kind === "tv" ? view.seasons.filter((s) => s.tracked).map((s) => s.seasonNumber) : []),
    [view],
  );

  const applyReturnedSubtitles = useCallback((rows: LocalSubtitleClientItem[] | undefined) => {
    if (!Array.isArray(rows)) return;
    const next: Record<string, LocalSubtitleClientItem> = {};
    for (const item of rows) next[item.id] = item;
    setSubtitleDetailsById(next);
  }, []);

  const handleDeleteLocalSubtitleOptimistic = useCallback((id: string) => {
    setSubtitleDetailsById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPayload((prev) =>
      prev
        ? {
            ...prev,
            subtitles: prev.subtitles.filter((s) => s.id !== id),
            subtitleCount: Math.max(0, prev.subtitleCount - 1),
          }
        : prev,
    );
  }, []);

  const handleDefaultSubtitleSaved = useCallback(
    (targetScope: string, nextDefaultId: string, nextIsDefault: boolean, switchLive: boolean) => {
      setPayload((prev) =>
        prev
          ? {
              ...prev,
              subtitles: prev.subtitles.map((item) =>
                normalizeSubtitleScopeKey(item.seasonNumber, item.episodeCode) === targetScope
                  ? { ...item, isDefault: nextIsDefault && item.id === nextDefaultId }
                  : item,
              ),
            }
          : prev,
      );
      if (switchLive) {
        setPreferredSubSelection((prev) => ({ id: nextDefaultId, seq: (prev?.seq ?? 0) + 1 }));
      }
    },
    [],
  );

  const handleCloseSheet = useCallback(() => {
    const shouldRefresh = playedDuringSessionRef.current;
    playedDuringSessionRef.current = false;
    webPlayerRef.current?.flushProgress();
    setWebPlayItem(null);
    closeMediaSheet();
    if (shouldRefresh) {
      router.refresh();
    }
  }, [closeMediaSheet, router]);

  const closeWebPlayer = () => {
    webPlayerRef.current?.flushProgress(true);
    if (playerOrigin.current?.auto) handleCloseSheet();
    else setWebPlayItem(null);
  };

  // Keep the same video element through source changes and automatic next episodes.
  // Returning from the player restores the exact row which opened it.
  useLayoutEffect(() => {
    const origin = playerOrigin.current;
    if (!origin || !scrollRef.current) return;
    scrollRef.current.scrollTop = webPlayItem?.embyItemId ? 0 : origin.top;
    if (!webPlayItem?.embyItemId) {
      playerOrigin.current = null;
      if (origin.trigger?.isConnected && origin.trigger instanceof HTMLElement) origin.trigger.focus({ preventScroll: true });
    }
  }, [webPlayItem?.embyItemId]);

  const liveWebSubtitles = useMemo(() => {
    if (!webPlayItem || !view) return [];
    return matchSubtitlesForPlay(
      effectiveSubtitles,
      view.kind === "movie" ? "movie" : "tv",
      webPlayItem.seasonNumber,
      webPlayItem.episodeNumber,
    );
  }, [effectiveSubtitles, view, webPlayItem]);

  const hasUsableObtainedMedia = useMemo(() => {
    if (!view) return false;
    if (view.kind === "movie") return view.obtained && !view.allMissingOnDrive;
    return view.seasons.some((s) => s.episodes.some((ep) => ep.obtained && !ep.allMissingOnDrive));
  }, [view]);

  const allObtainedMissingOnDrive = useMemo(() => {
    if (!view) return false;
    if (view.kind === "movie") return Boolean(view.obtained && view.allMissingOnDrive);
    const anyObtained = view.seasons.some((s) => s.episodes.some((ep) => ep.obtained));
    return anyObtained && !hasUsableObtainedMedia;
  }, [hasUsableObtainedMedia, view]);

  const cinemaMetaSummary = useMemo(() => {
    if (!view) return null;
    const typeLabel =
      view.kind === "movie" ? "电影" : view.mediaType === "anime" ? "动画" : "剧集";
    const genres = (payload?.genres ?? view.genres ?? [])
      .map((g) => g.trim())
      .filter(
        (g) =>
          g.length > 0 &&
          g !== typeLabel &&
          !(typeLabel === "动画" && g.toLowerCase() === "animation"),
      )
      .slice(0, 2);
    const runtimeMins = payload?.runtimeMinutes ?? view.runtimeMinutes ?? null;

    if (view.kind === "movie") {
      const movieProg = payload?.progressByEpisode["1:1"];
      const liveWatchLabel = movieProg
        ? movieProg.played
          ? "已看完"
          : movieProg.progressPercent > 0
            ? movieProg.remainingMinutes > 0
              ? `已看 ${movieProg.progressPercent}% · 还剩 ${formatRemainingMinutes(movieProg.remainingMinutes)}`
              : `已看 ${movieProg.progressPercent}%`
            : view.progressLabel
        : view.progressLabel;

      const statusText = view.acquiring
        ? view.acquisitionStatus === "queued" ? "排队中" : "正在获取"
        : view.obtained && !view.allMissingOnDrive
          ? "已入库"
          : view.state === "reserved"
            ? view.releaseDate
              ? `已预定（${view.releaseDate} 上映）`
              : "已预定"
            : view.state === "untracked"
              ? "未追踪"
              : "待补齐";

      return {
        items: [
          view.year > 0 ? String(view.year) : null,
          genres.length > 0 ? `${typeLabel} · ${genres.join(" / ")}` : typeLabel,
          runtimeMins && runtimeMins > 0 ? `${runtimeMins} 分钟` : null,
          statusText,
        ].filter((v): v is string => Boolean(v)),
        watchProgress: liveWatchLabel ?? null,
        missingAiredCount: 0,
        missingOnDrive: Boolean(view.allMissingOnDrive),
      };
    }

    const relevantSeasons = view.seasons.some((s) => s.tracked)
      ? view.seasons.filter((s) => s.tracked)
      : view.seasons;
    const totalObtained = relevantSeasons.reduce((sum, s) => sum + s.obtainedCount, 0);
    const totalAired = relevantSeasons.reduce(
      (sum, s) => sum + Math.min(s.latestAiredEpisode, s.totalEpisodes),
      0,
    );
    const totalEpisodes = relevantSeasons.reduce((sum, s) => sum + s.totalEpisodes, 0);
    const totalMissingAired = relevantSeasons.reduce((sum, s) => sum + s.missingAiredCount, 0);

    const statusLine = !isTracked
      ? `未追踪（共 ${totalEpisodes} 集）`
      : view.acquiring
        ? `${view.acquisitionStatus === "queued" ? "排队中" : "正在获取新集"}（已入库 ${totalObtained} / 已播 ${totalAired} / 共 ${totalEpisodes} 集）`
        : view.airing
          ? `追更中（已入库 ${totalObtained} / 已播 ${totalAired} / 共 ${totalEpisodes} 集）`
          : view.aggregate === "complete"
            ? `已收齐（共 ${totalObtained} 集）`
            : `已入库 ${totalObtained} / 已播 ${totalAired} / 共 ${totalEpisodes} 集`;

    return {
      items: [
        view.year > 0 ? String(view.year) : null,
        genres.length > 0 ? `${typeLabel} · ${genres.join(" / ")}` : typeLabel,
        `共 ${view.seasons.length} 季`,
        statusLine,
      ].filter((v): v is string => Boolean(v)),
      watchProgress: primaryTarget?.status === "choose_episode" && primaryTarget.episodeNumber
        ? primaryTarget.fromTimeline
          ? `第 ${primaryTarget.seasonNumber} 季第 ${primaryTarget.episodeNumber} 集暂时不可播放`
          : `${primaryTarget.played ? "已看完" : "上次看到"} · 第 ${primaryTarget.seasonNumber} 季第 ${primaryTarget.episodeNumber} 集`
        : null,
      missingAiredCount: isTracked ? totalMissingAired : 0,
      missingOnDrive: allObtainedMissingOnDrive,
    };
  }, [allObtainedMissingOnDrive, isTracked, payload?.genres, payload?.progressByEpisode, payload?.runtimeMinutes, primaryTarget, view]);

  const discuss = (trigger: HTMLButtonElement, episodeNumber?: number) => {
    if (!view) return;
    const seasonNumber = currentSeasonObj?.seasonNumber;
    const episode = currentSeasonObj?.episodes.find(ep => episodeNumFromCode(ep.episodeCode) === episodeNumber);
    returnPoint.current = { trigger, scrollTop: scrollRef.current?.scrollTop ?? 0 };
    setChat({
      sessionKey: `detail:${currentSessionKey}:${seasonNumber ?? ""}:${episodeNumber ?? ""}`,
      title: view.title,
      mediaContext: {
        tmdbId: view.tmdbId, mediaType, title: view.title.slice(0, 160),
        ...(view.year > 0 ? { year: view.year } : {}),
        ...(seasonNumber && seasonNumber > 0 ? { seasonNumber, episodeNumber } : {}),
      },
      posterPath: view.posterPath,
      subtitle: episode?.realTitle ?? undefined,
      starterPrompts: view.kind === "movie"
        ? ["不剧透，聊聊这部的看点", "还有气质相近的电影吗？"]
        : episodeNumber ? ["这集有别的片源吗？", "帮我回顾一下前情"]
          : ["看看最新一集有没有资源", "帮我回顾一下前情"],
    });
  };

  const navigateToEnablePlayback = useCallback(() => {
    handleCloseSheet();
    const qs = new URLSearchParams({ tab: "playback" });
    if (storageId) qs.set("w", storageId);
    router.push(`/settings?${qs.toString()}#virtual-emby`);
  }, [handleCloseSheet, router, storageId]);

  const notifyDemoPlay = useCallback(() => {
    showToast("演示站不连接真实网盘，自部署后可一键呼起 IINA / Infuse / 网页播放");
  }, [showToast]);

  const webPlayer = webPlayItem && view ? (() => {
    const sources = sourcesForItem(webPlayItem.seasonNumber, webPlayItem.episodeNumber);
    let nextEp: { label: string; title: string; onPlay: () => void } | null = null;
    if (view.kind === "tv" && payload) {
      const resolved = resolveNextConsecutivePlayableEpisode(
        view,
        payload.playbackTokens,
        payload.progressByEpisode,
        webPlayItem.seasonNumber,
        webPlayItem.episodeNumber,
      );
      if (resolved) {
        nextEp = {
          label: resolved.label,
          title: resolved.title,
          onPlay: () =>
            launchPlayer(resolved.embyItemId, resolved.token, resolved.title, "web", {
              seasonNumber: resolved.seasonNumber,
              episodeNumber: resolved.episodeNumber,
              startSeconds: resolved.startSeconds,
            }),
        };
      }
    }
    return (
      <div className={isDesktopEnv ? "mt-5 mb-6" : "aspect-video w-full bg-black"}>
        <CinemaWebPlayer
          ref={webPlayerRef}
          itemId={webPlayItem.embyItemId}
          url={webPlayItem.url}
          title={webPlayItem.title}
          tmdbId={view.tmdbId}
          mediaType={mediaType}
          seasonNumber={webPlayItem.seasonNumber}
          episodeNumber={webPlayItem.episodeNumber}
          startSeconds={webPlayItem.startSeconds}
          subtitles={liveWebSubtitles}
          sources={sources}
          activeMediaSourceId={webPlayItem.mediaSourceId}
          onSelectSource={(mediaSourceId) => {
            const source = sources.find((option) => option.mediaSourceId === mediaSourceId);
            if (!source) return;
            rememberPlaybackSource(source, webPlayItem.seasonNumber, webPlayItem.episodeNumber);
            setWebPlayItem((prev) => prev && prev.embyItemId === webPlayItem.embyItemId ? {
              ...prev, mediaSourceId, url: buildPlayUrl(prev.embyItemId, prev.token, mediaSourceId),
            } : prev);
          }}
          preferredSubSelection={preferredSubSelection}
          isDemo={Boolean(payload?.isDemo)}
          desktopMpvReady={desktopMpvReady}
          nextEpisode={nextEp}
          onClose={closeWebPlayer}
          onDesktopHandoff={(liveSeconds) => {
            launchPlayer(webPlayItem.embyItemId, webPlayItem.token, webPlayItem.title, "mpv", {
              seasonNumber: webPlayItem.seasonNumber,
              episodeNumber: webPlayItem.episodeNumber,
              startSeconds: liveSeconds,
              mediaSourceId: webPlayItem.mediaSourceId,
            });
          }}
          onProgressSynced={handleWebProgressSynced}
          onToast={showToast}
        />
      </div>
    );
  })() : null;

  return (
    <Dialog open={mediaTarget !== null} onOpenChange={(open) => {
      if (!open) {
        if (chat) setChat(null);
        else if (webPlayItem && !isDesktopEnv) closeWebPlayer();
        else handleCloseSheet();
      }
    }}>
      <DialogContent
        size="theater"
        data-testid="media-detail-sheet"
        data-playing={webPlayItem && !isDesktopEnv && !chat ? "true" : undefined}
        onEscapeKeyDown={event => {
          if (document.fullscreenElement) event.preventDefault();
        }}
        className={chat
          ? "flex h-[min(88dvh,920px)] w-[min(1480px,calc(100vw-32px))] flex-row p-0 max-md:h-[92dvh]"
          : "flex flex-col p-0"}
      >
        <DialogTitle className="sr-only">{view?.title ?? "影片详情"}</DialogTitle>

        {loading ? (
          <div className="flex min-h-[360px] items-center justify-center gap-2 text-sm text-[var(--m2-ink-2)]">
            <Loader2 size={18} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
            正在读取影片信息…
          </div>
        ) : errorText || !view ? (
          <div className="flex min-h-[260px] flex-col items-center justify-center gap-3 p-8 text-center">
            <Film size={24} className="text-[var(--m2-ink-3)]" aria-hidden="true" />
            <p className="m-0 text-sm text-[var(--m2-ink-2)]">{errorText ?? "未找到该影片"}</p>
            <Button variant="secondary" size="sm" onClick={handleCloseSheet}>
              关闭
            </Button>
          </div>
        ) : (
          <div ref={scrollRef} className={`m2-theater-scroll min-w-0 flex-1 overflow-y-auto${chat ? " max-lg:invisible" : ""}`}>
            {!isDesktopEnv ? webPlayer : null}
            <div
              hidden={Boolean(webPlayItem && !isDesktopEnv)}
              className={`relative bg-[var(--m2-paper-2)] ${
                backdropUrl
                  ? "h-[210px] sm:h-[270px] md:h-[310px]"
                  : "h-[76px] bg-gradient-to-b from-[var(--m2-paper-2)] to-[var(--m2-paper-1)]"
              }`}
            >
              {backdropUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={backdropUrl}
                  alt={view.title}
                  className="h-full w-full object-cover object-[center_22%]"
                />
              ) : null}
              <div className="m2-hero-scrim-bottom" aria-hidden="true" />
              <button
                type="button"
                onClick={handleCloseSheet}
                aria-label="关闭详情"
                className="absolute top-4 right-4 inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-hero-btn-bg)] text-[var(--m2-ink)] backdrop-blur-md hover:bg-[var(--m2-hero-btn-hover)]"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            <div className="p-5 sm:p-7">
              <h2 className="m2-display m-0 text-2xl font-semibold tracking-[-0.025em] text-[var(--m2-ink)] sm:text-[28px]">
                {view.title}
              </h2>

              {cinemaMetaSummary ? (
                <div className="m2-tabular mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs font-medium text-[var(--m2-ink-2)] sm:text-[13px]">
                  {cinemaMetaSummary.items.map((item, idx) => (
                    <span key={idx} className="inline-flex items-center gap-2">
                      {idx > 0 ? (
                        <span className="text-[var(--m2-ink-3)]" aria-hidden="true">
                          ·
                        </span>
                      ) : null}
                      <span>{item}</span>
                    </span>
                  ))}
                  {cinemaMetaSummary.watchProgress ? (
                    <>
                      <span className="text-[var(--m2-ink-3)]" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-[var(--m2-accent-text)]">{cinemaMetaSummary.watchProgress}</span>
                    </>
                  ) : null}
                  {cinemaMetaSummary.missingAiredCount > 0 ? (
                    <span className="m2-badge m2-badge-warn px-2.5 py-0.5 text-[11px]">
                      缺 {cinemaMetaSummary.missingAiredCount} 集待补
                    </span>
                  ) : null}
                  {cinemaMetaSummary.missingOnDrive ? (
                    <span className="m2-badge m2-badge-danger px-2.5 py-0.5 text-[11px]">
                      盘内文件已移除
                    </span>
                  ) : null}
                </div>
              ) : null}

              {view.overview ? (() => {
                const isLongOverview = view.overview.length > 160;
                return (
                  <div className="mt-3.5 max-w-[68ch]">
                    <p
                      className={`m-0 text-[14px] leading-relaxed text-[var(--m2-ink-2)] ${
                        isLongOverview && !overviewExpanded ? "line-clamp-3" : ""
                      }`}
                    >
                      {view.overview}
                    </p>
                    {isLongOverview ? (
                      <button
                        type="button"
                        onClick={() => setOverviewExpanded((v) => !v)}
                        className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-[var(--m2-accent-text)] hover:underline"
                      >
                        {overviewExpanded ? "收起" : "展开全文"}
                      </button>
                    ) : null}
                  </div>
                );
              })() : null}

              {movieBadges?.length === 1 ? (
                <p className="m2-tabular mt-3.5 mb-0 text-xs text-[var(--m2-ink-2)]">
                  片源：{formatSourceLabel(movieBadges[0]!, movieBadges)}
                </p>
              ) : movieBadges && movieBadges.length >= 2 ? (
                <div role="radiogroup" aria-label="选择播放片源" className="m2-tabular mt-3.5 flex flex-wrap items-center gap-1.5">
                  {movieBadges.map((badge, idx) => (
                    <label key={badge.mediaSourceId ?? `${badge.storageId}:${idx}`} className="relative">
                      <input
                        type="radio"
                        name={movieSourceGroupName}
                        value={badge.mediaSourceId}
                        checked={Boolean(badge.mediaSourceId && badge.mediaSourceId === activeMovieSource?.mediaSourceId)}
                        disabled={!badge.playable || !badge.mediaSourceId}
                        onChange={() => {
                          if (!badge.mediaSourceId) return;
                          if (!webPlayerRef.current?.selectSource(badge.mediaSourceId)) {
                            setSelectedMovieSource(badge.mediaSourceId);
                          }
                        }}
                        className="peer sr-only"
                      />
                      <span className="inline-flex min-h-8 cursor-pointer items-center rounded-full border border-[var(--m2-rule)] px-3 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)] peer-checked:border-[var(--m2-accent)]/45 peer-checked:bg-[var(--m2-accent-soft)] peer-checked:text-[var(--m2-accent-text)] peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--m2-accent)] peer-disabled:cursor-default peer-disabled:opacity-55">
                        {formatSourceLabel(badge, movieBadges)}
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}

              {isDesktopEnv ? webPlayer : null}

              {/* Primary Action Row */}
              <div className="mt-5 grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:flex sm:gap-2.5">
                {primaryPlay ? (
                  <Popover.Root open={playMenuOpen} onOpenChange={setPlayMenuOpen}>
                    {isDesktopEnv ? (
                      <Popover.Trigger asChild>
                        <Button variant="primary" className="w-full justify-center sm:w-auto">
                          <Play size={14} fill="currentColor" aria-hidden="true" />
                          <span>{primaryPlay.label}</span>
                        </Button>
                      </Popover.Trigger>
                    ) : (
                      <div className="flex items-center gap-px">
                        <Button variant="primary" className="min-w-0 flex-1 rounded-r-none px-2 sm:flex-none sm:px-5" onClick={() => launchPrimaryPlayer("web")}>
                          <Play size={14} fill="currentColor" aria-hidden="true" />
                          {primaryPlay.label}
                        </Button>
                        <Popover.Trigger asChild>
                          <Button variant="primary" className="w-11 rounded-l-none p-0" aria-label="其他播放方式">
                            <ChevronDown size={16} aria-hidden="true" />
                          </Button>
                        </Popover.Trigger>
                      </div>
                    )}
                    <Popover.Portal>
                      <Popover.Content
                        side="bottom"
                        align="start"
                        sideOffset={8}
                        collisionPadding={12}
                        className="z-[580] w-[min(272px,calc(100vw-24px))] overflow-hidden rounded-[16px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
                      >
                        {desktopMpvReady ? (
                          <button
                            type="button"
                            onClick={() => launchPrimaryPlayer("mpv")}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] font-medium text-[var(--m2-accent-text)] hover:bg-[var(--m2-paper-3)]"
                          >
                            <MonitorPlay size={14} aria-hidden="true" />
                            巡影桌面原生播放（硬解）
                          </button>
                        ) : isDesktopEnv ? (
                          <div className="mb-1 rounded-[10px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-3 py-2 text-[11px] text-[var(--m2-ink-2)]">
                            <div className="font-medium text-[var(--m2-ink)]">安装 mpv 启用桌面 4K 硬解</div>
                            <div className="mt-0.5 text-[var(--m2-ink-3)]">{desktopMpvHint}</div>
                            <button
                              type="button"
                              onClick={() => {
                                void probeDesktopMpv().then((ready) =>
                                  showToast(
                                    ready
                                      ? "已检测到本机 mpv，可直接桌面 4K 硬解播放"
                                      : "仍未检测到本机 mpv，请按提示安装后再试",
                                  ),
                                );
                              }}
                              className="mt-1.5 inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--m2-accent-text)] hover:underline"
                            >
                              <RefreshCw size={11} aria-hidden="true" />
                              重新检测
                            </button>
                          </div>
                        ) : null}
                        {EXTERNAL_PLAYERS.map((player) => (
                          <a
                            key={player}
                            href={externalPlayerHref(player, primaryPlayUrl)}
                            onClick={() => launchPrimaryExternalPlayer(player)}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] no-underline hover:bg-[var(--m2-paper-3)]"
                          >
                            <ExternalLink size={13} aria-hidden="true" />
                            {`用 ${player} 打开`}
                          </a>
                        ))}
                        {isDesktopEnv && <button
                          type="button"
                          onClick={() => launchPrimaryPlayer("web")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                        >
                          <Play size={13} aria-hidden="true" />
                          在网页中播放
                        </button>}
                        <button
                          type="button"
                          onClick={() => launchPrimaryPlayer("copy")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                        >
                          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                          {copied ? "已复制地址" : "复制播放地址"}
                        </button>
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>
                ) : primaryTarget?.status === "preparing" ? (
                  <Button variant="primary" className="w-full justify-center sm:w-auto" disabled>
                    <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
                    <span>{primaryTarget.preparingLabel}</span>
                  </Button>
                ) : primaryTarget?.status === "choose_episode" && hasUsableObtainedMedia && currentSeasonObj ? (
                  <Button variant="primary" className="w-full sm:w-auto" onClick={() => {
                    guideRef.current?.focus({ preventScroll: true });
                    guideRef.current?.scrollIntoView({ block: "start" });
                  }}>选择分集</Button>
                ) : view.acquiring ? (
                  <Button variant="secondary" className="w-full justify-center sm:w-auto" onClick={() => {
                    dismissMediaSheetForNavigation();
                    router.push("/feed");
                  }}>查看动态</Button>
                ) : view.kind === "movie" && view.state === "reserved" && !view.obtained ? (
                  <Button variant="secondary" className="w-full justify-center sm:w-auto" disabled>等待上映</Button>
                ) : primaryTarget?.status === "unplayable_target" ? (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    disabled={busyAction === `season-${primaryTarget.seasonNumber}`}
                    onClick={() => void acquireSeason(primaryTarget.seasonNumber)}
                  >
                    <span>{primaryTarget.unplayableLabel}</span>
                  </Button>
                ) : !hasUsableObtainedMedia ? (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    disabled={busyAction === "title"}
                    onClick={() => void acquireTitle()}
                  >
                    {view.kind === "movie" && view.canReserve
                      ? "预约上映"
                      : allObtainedMissingOnDrive
                        ? "立即补齐"
                        : view.kind === "tv" && view.aggregate !== "untracked"
                          ? "立即补齐剧集"
                          : "一键获取"}
                  </Button>
                ) : payload?.isDemo ? (
                  <Button variant="primary" className="w-full justify-center sm:w-auto" onClick={notifyDemoPlay}>
                    <Play size={14} fill="currentColor" aria-hidden="true" />
                    演示模式暂不可直播
                  </Button>
                ) : !payload?.virtualEmbyEnabled ? (
                  <Button variant="primary" className="w-full justify-center sm:w-auto" onClick={navigateToEnablePlayback}>
                    去开启播放直连
                  </Button>
                ) : (
                  <Button variant="secondary" className="w-full justify-center sm:w-auto" disabled>
                    暂无可播放文件
                  </Button>
                )}

                <Button
                  variant="secondary"
                  size="icon"
                  className="size-11 shrink-0"
                  title="聊聊这部"
                  aria-label="聊聊这部"
                  aria-expanded={Boolean(chat)}
                  onClick={(event) => chat ? setChat(null) : discuss(event.currentTarget, timelineEpisode ?? undefined)}
                >
                  <CueFace size={26} />
                </Button>
              </div>

              {/* Paramount+ / Infuse-Grade Episode Guide */}
              {view.kind === "tv" && currentSeasonObj ? (
                <EpisodeGuide
                  ref={guideRef}
                  showTitle={view.title}
                  preferredStorageId={preferredStorageId}
                  episodeSourceOverrides={episodeSourceOverrides}
                  seasons={view.seasons}
                  currentSeason={currentSeasonObj}
                  acquiring={view.acquiring}
                  busyAction={busyAction}
                  playbackTokens={payload?.playbackTokens ?? {}}
                  progressByEpisode={payload?.progressByEpisode ?? {}}
                  isDemo={Boolean(payload?.isDemo)}
                  virtualEmbyEnabled={Boolean(payload?.virtualEmbyEnabled)}
                  playbackIndexRepairable={Boolean(payload?.playbackIndex.repairable)}
                  isIndexingPlayback={isIndexingPlayback}
                  indexAttemptSettled={indexAttemptSettled}
                  onSelectSeason={(seasonNumber) => {
                    pendingAutoPlayTargetRef.current = null;
                    if (chat && seasonNumber !== activeSeason) {
                      returnPoint.current = null;
                      setChat(null);
                    }
                    setActiveSeason(seasonNumber);
                  }}
                  onDiscuss={(episodeNumber, trigger) => discuss(trigger, episodeNumber)}
                  onAcquireSeason={(seasonNumber) => void acquireSeason(seasonNumber)}
                  onPlayEpisode={(epTarget) => {
                    if (epTarget.rememberSource && epTarget.mediaSourceId && epTarget.embyItemId === webPlayItem?.embyItemId &&
                      webPlayerRef.current?.selectSource(epTarget.mediaSourceId)) return;
                    launchPlayer(
                      epTarget.embyItemId,
                      epTarget.token,
                      epTarget.title,
                      desktopMpvReady ? "mpv" : "web",
                      epTarget,
                    );
                  }}
                  onDemoPlay={notifyDemoPlay}
                  onEnablePlayback={navigateToEnablePlayback}
                />
              ) : null}

              {/* Collapsible External Subtitles & Quiet Two-Step Untrack */}
              {isTracked ? (
                <>
                  <SubtitleSection
                    view={view}
                    mediaType={mediaType}
                    isDemo={Boolean(payload?.isDemo)}
                    storageId={storageId}
                    currentSeasonObj={currentSeasonObj}
                    trackedSeasons={trackedSeasons}
                    effectiveSubtitles={effectiveSubtitles}
                    subtitleDetailsById={subtitleDetailsById}
                    webPlayScope={
                      webPlayItem
                        ? { seasonNumber: webPlayItem.seasonNumber, episodeNumber: webPlayItem.episodeNumber }
                        : null
                    }
                    onApplyReturnedSubtitles={applyReturnedSubtitles}
                    onDeleteLocalSubtitleOptimistic={handleDeleteLocalSubtitleOptimistic}
                    onDefaultSubtitleSaved={handleDefaultSubtitleSaved}
                    onReloadSheet={reloadMediaSheet}
                    onCloseSheet={closeMediaSheet}
                    onToast={showToast}
                  />

                  <UntrackFooter
                    view={view}
                    isDemo={Boolean(payload?.isDemo)}
                    storageId={storageId}
                    currentSeasonObj={currentSeasonObj}
                    trackedSeasons={trackedSeasons}
                    onCloseAfterFullUntrack={() => {
                      setWebPlayItem(null);
                      closeMediaSheet();
                      router.refresh();
                    }}
                    onSeasonUntracked={() => {
                      reloadMediaSheet();
                      router.refresh();
                    }}
                    onRefreshRouter={() => router.refresh()}
                    onToast={showToast}
                  />
                </>
              ) : null}
            </div>
          </div>
        )}
        {chat && view && !loading ? (
          <aside
            aria-label={`和 Cue 聊《${chat.title}》`}
            className="m2-film-chat flex min-h-0 flex-col bg-[var(--m2-paper)] max-lg:absolute max-lg:inset-0 lg:w-[clamp(370px,32vw,448px)] lg:shrink-0 lg:border-l lg:border-[var(--m2-rule-subtle)]"
          >
            <TitleChat
              key={chat.sessionKey}
              topic={chat}
              storageId={storageId}
              isDemo={Boolean(payload?.isDemo)}
              onClose={() => setChat(null)}
              onAction={reloadMediaSheet}
            />
          </aside>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
