"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { backupEdition, type Fallback } from "../lib/cinema-recovery";
import { desktopCinema, getDesktopBridge } from "../lib/desktop-player";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import {
  ArrowLeft,
  Captions,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Film,
  Loader2,
  Play,
  Star,
  X,
} from "lucide-react";
import { PLAYBACK_TICKS_PER_SECOND } from "@media-track/workflow/playback-thresholds";
import { PRIVATE_PLAYBACK_HINT } from "../lib/emby-endpoints";
import { PlaybackDownloads } from "./client-downloads";
import type { ReleaseForSync } from "./trial-hint";
import { isPlaybackCutoffForView, PLAYBACK_CUTOFF_EVENT, withSavedProgress } from "../lib/playback-updates";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import {
  requestCopyRepairAction,
  recheckTitleFilesAction,
  requestSeasonAction,
  requestSeriesAction,
  requestTrackingAction,
} from "../app/actions";
import { copyPlaybackAddress, EXTERNAL_PLAYERS, externalPlayerHref, type ExternalPlayer } from "../lib/player-handoff";
import { desktopSubtitles, playbackSubtitles } from "../lib/subtitle-selection";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { ACTIVITY_CHANGE_EVENT, activityKey, type ActivityChange } from "../lib/activity-observation";
import { CATALOG_CHANGE_EVENT } from "../lib/activity-poll";
import { useCinemaOverlay, type MediaSheetTarget } from "./cinema-overlay-context";
import type { CinemaWebPlayerHandle, MediaSourceOption } from "./cinema-web-player";
import { CueFace } from "./mediary-brand";
import { SourceSetupLink } from "./source-setup-link";
import type { SourceSetup } from "../lib/cue/source-setup";
import type { SideChatTopic } from "./feed/feed-side-chat";
import { Synopsis, Credits } from "./media-sheet/title-artwork";
import {
  ArtworkLruCache,
  artworkSnapshot,
  fillMissingArtwork,
} from "./media-sheet/artwork-snapshot";
import { EpisodeGuide } from "./media-sheet/episode-guide";
import {
  episodeNumFromCode,
  formatRemainingMinutes,
  formatSourceLabel,
  pickPlaybackSource,
  playableMediaSources,
  requiresPrivateNetwork,
  resolveConsecutivePlayableQueueAfter,
  resolveNextConsecutivePlayableEpisode,
  resolvePrimaryPlaybackTarget,
} from "./media-sheet/playback-target";
import { SubtitleManager, type SubtitleModalHeader } from "./media-sheet/subtitle-manager";
import { UntrackFooter } from "./media-sheet/untrack-footer";
import { resumeSeconds } from "../lib/episode-continuation";

const CinemaWebPlayer = dynamic(
  () => import("./cinema-web-player").then((m) => m.CinemaWebPlayer),
  { ssr: false, loading: () => <div className="grid aspect-video w-full place-items-center bg-black" role="status"><Loader2 className="animate-spin" /><span className="sr-only">准备播放…</span></div> },
);

const ENRICHMENT_RECHECK_MS = [350, 900, 1800, 3500, 6000, 10000] as const;

type PlayerMode = "mpv" | "web" | "copy";

function HeroArtwork({ src }: { src: string }) {
  return (
    <>
      {/* Both layers use the same authenticated, cached image URL. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" className="m2-detail-glow" onError={event => { event.currentTarget.hidden = true; }} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" fetchPriority="high" className="m2-detail-still" onError={event => { event.currentTarget.hidden = true; }} />
    </>
  );
}

function buildPlayUrl(embyItemId: string, token: string, mediaSourceId?: string, local = false, strictSource = false): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const source = mediaSourceId ? `&MediaSourceId=${encodeURIComponent(mediaSourceId)}` : "";
  const strict = mediaSourceId && strictSource ? "&strictSource=1" : "";
  if (local) return `${origin}/api/playback/local/${encodeURIComponent(embyItemId)}?ticket=${encodeURIComponent(token)}${source}${strict}`;
  return `${origin}/emby/Videos/${encodeURIComponent(embyItemId)}/stream?Static=true&api_key=${encodeURIComponent(token)}${source}${strict}`;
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
  fallback?: Fallback | undefined;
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
  subtitleRevision,
}: {
  storageId?: string | undefined;
  subtitleRevision?: number | undefined;
  initialPayload?: MediaSheetResponse | null;
}) {
  const router = useRouter();
  const { mediaTarget, closeMediaSheet, closeSearch, dismissMediaSheetForNavigation, refreshActivity, showToast,
    recentPlayback, publishPlayback, viewScope, viewGeneration } = useCinemaOverlay();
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
  const [loading, setLoading] = useState(Boolean(mediaTarget && !initialPayload));
  const [response, setPayload] = useState<MediaSheetResponse | null>(initialPayload);
  const artworkCacheRef = useRef<ArtworkLruCache | null>(null);
  if (!artworkCacheRef.current) artworkCacheRef.current = new ArtworkLruCache();
  const preview = artworkCacheRef.current.peekTitle(viewScope, mediaTarget);
  useEffect(() => {
    const cache = artworkCacheRef.current;
    if (!cache) return;
    cache.syncScope(viewScope);
    if (mediaTarget) cache.getTitle(mediaTarget, viewScope);
  }, [mediaTarget, viewScope]);
  const requestKey = useMemo(() => ({ mediaTarget, viewScope, storageId }), [mediaTarget, viewScope, storageId]);
  const responseKey = useRef(requestKey);
  const payload = useMemo(() => responseKey.current === requestKey ? withSavedProgress(response, recentPlayback) : null,
    [response, recentPlayback, requestKey]);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeSeason, setActiveSeason] = useState<number>(() =>
    initialPayload ? pickInitialSeasonNumber(initialPayload) : 1,
  );
  const [playMenuOpen, setPlayMenuOpen] = useState(false);
  const [webPlayItem, setWebPlayItem] = useState<ActivePlayTarget | null>(null);
  const webPlayerRef = useRef<CinemaWebPlayerHandle>(null);
  const playerOrigin = useRef<{ top: number; trigger: Element | null; auto: boolean } | null>(null);
  const [selectedMovieSource, setSelectedMovieSource] = useState<string>();
  const [preferredStorageId, setPreferredStorageId] = useState<string>();
  const [episodeSourceOverrides, setEpisodeSourceOverrides] = useState<Record<string, string>>({});
  const movieSourceGroupName = useId();
  const desktop = Boolean(payload?.desktopPlayback);
  const playbackEnabled = desktop || Boolean(payload?.virtualEmbyEnabled);
  const pendingNative = useRef<{ item: string; auto: boolean } | null>(null);
  const [openingNative, setOpeningNative] = useState(false);
  const [setup, setSetup] = useState<{ state: SourceSetup; message: string }>();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isIndexingPlayback, setIsIndexingPlayback] = useState(false);
  const [indexSettledSessionKey, setIndexSettledSessionKey] = useState<string | null>(null);

  const [subtitlesOpen, setSubtitlesOpen] = useState(false);
  const [subtitleEpisodeTarget, setSubtitleEpisodeTarget] = useState<{ seasonNumber: number; episodeNumber: number } | null>(null);
  const [subtitleHeader, setSubtitleHeader] = useState<SubtitleModalHeader>({ title: "更多字幕" });
  const [preferredSubSelection, setPreferredSubSelection] = useState<{ id: string; seq: number } | null>(null);
  const subtitleTriggerRef = useRef<HTMLButtonElement | null>(null);

  const reloadAbortRef = useRef<AbortController | null>(null);
  const launchCheck = useRef<AbortController | null>(null);
  const initialLoadInFlightRef = useRef(false);
  const activityChangedDuringLoad = useRef(false);
  const playbackIndexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoIndexedKeyRef = useRef<string | null>(null);
  const openSessionSeqRef = useRef(0);
  const pendingAutoPlayTargetRef = useRef<MediaSheetTarget | null>(null);

  const loadMediaSheet = useCallback((initial: boolean) => {
    if (!mediaTarget) return;
    reloadAbortRef.current?.abort();
    const ctrl = new AbortController();
    reloadAbortRef.current = ctrl;
    if (initial) initialLoadInFlightRef.current = true;
    const qs = new URLSearchParams();
    if (mediaTarget.mediaType) qs.set("t", mediaTarget.mediaType);
    if (storageId) qs.set("w", storageId);
    const playbackOnly = initial && mediaTarget.autoPlay;
    if (playbackOnly) qs.set("intent", "play");
    const url = `/api/media/${mediaTarget.tmdbId}?${qs.toString()}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    ctrl.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const read = async (attempt: number) => {
      if (ctrl.signal.aborted) return;
      try {
        const res = await fetch(url, { cache: "no-store", signal: ctrl.signal,
          ...(viewScope ? { headers: { "X-Mediary-View": viewScope } } : {}) });
        if (ctrl.signal.aborted) return;
        if ([401, 402, 403, 404].includes(res.status)) {
          artworkCacheRef.current?.clear();
          pendingAutoPlayTargetRef.current = null;
          setWebPlayItem(null);
          setPayload(null);
          setErrorText("暂时读取不到这部影片的详细信息");
          return;
        }
        if (!res.ok) throw new Error("暂时读取不到这部影片的详细信息");
        const data = await res.json() as MediaSheetResponse;
        if (ctrl.signal.aborted) return;
        if (!data.view || !matchesTarget(mediaTarget, data.view)) throw new Error("无法核实这部作品，请重试。");
        const prior = artworkCacheRef.current?.getTitle(mediaTarget, viewScope) ?? null;
        const next = data.enrichmentPending || playbackOnly ? fillMissingArtwork(data, prior) : data;
        artworkCacheRef.current?.setTitle(artworkSnapshot(next, viewScope));
        responseKey.current = requestKey;
        setPayload(next);
        setErrorText(null);
        if (initial && attempt === 0) {
          // Only the fresh, authenticated initial request can arm autoplay.
          pendingAutoPlayTargetRef.current = playbackOnly ? mediaTarget : null;
          const selected = mediaTarget.seasonNumber;
          setActiveSeason(selected !== null && selected !== undefined && next.view.kind === "tv" && next.view.seasons.some(s => s.seasonNumber === selected)
            ? selected : pickInitialSeasonNumber(next));
        }
        if (!next.enrichmentPending || playbackOnly) return;
      } catch (error) {
        if (ctrl.signal.aborted) return;
        if (initial && !attempt) setErrorText(error instanceof Error ? error.message : "加载失败");
        if (!attempt) return;
      } finally {
        if (!ctrl.signal.aborted && !attempt) {
          if (initial) initialLoadInFlightRef.current = false;
          setLoading(false);
        }
      }
      const delay = ENRICHMENT_RECHECK_MS[attempt];
      if (delay !== undefined) timer = setTimeout(() => { void read(attempt + 1); }, delay);
    };
    void read(0);
  }, [mediaTarget, requestKey, storageId, viewScope]);

  const reloadMediaSheet = useCallback(() => loadMediaSheet(false), [loadMediaSheet]);
  const seenSubtitleRevision = useRef(subtitleRevision);
  const subtitleDirtyRef = useRef(false);
  useEffect(() => {
    const previous = seenSubtitleRevision.current;
    seenSubtitleRevision.current = subtitleRevision;
    if (subtitleRevision !== undefined && previous !== subtitleRevision) {
      if (webPlayItem || subtitlesOpen) {
        subtitleDirtyRef.current = false;
        reloadMediaSheet();
      } else {
        subtitleDirtyRef.current = true;
      }
    }
  }, [subtitleRevision, webPlayItem, subtitlesOpen, reloadMediaSheet]);
  useEffect(() => {
    if (subtitleDirtyRef.current && (webPlayItem || subtitlesOpen)) {
      subtitleDirtyRef.current = false;
      reloadMediaSheet();
    }
  }, [webPlayItem, subtitlesOpen, reloadMediaSheet]);

  useLayoutEffect(() => {
    const clear = (event: Event) => {
      if (!isPlaybackCutoffForView(event, viewScope, viewGeneration)) return;
      artworkCacheRef.current?.clear();
      launchCheck.current?.abort();
      reloadAbortRef.current?.abort();
      setPayload(null);
      setWebPlayItem(null);
    };
    window.addEventListener(PLAYBACK_CUTOFF_EVENT, clear);
    return () => window.removeEventListener(PLAYBACK_CUTOFF_EVENT, clear);
  }, [viewGeneration, viewScope]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.onMpvEvent) return;
    return bridge.onMpvEvent((ev) => {
      if (ev.type === "error") {
        pendingNative.current = null;
        setOpeningNative(false);
        showToast(ev.message ?? "视频打开失败，请重试。");
        if (mediaTarget?.autoPlay) reloadMediaSheet();
      } else if (ev.type === "started" && ev.embyItemId === pendingNative.current?.item) {
        const auto = pendingNative.current?.auto;
        pendingNative.current = null;
        setOpeningNative(false);
        if (auto) closeMediaSheet();
      } else if (ev.type === "ended") {
        if (mediaTarget && ev.reason !== "sync_locked" && (!ev.tmdbId || ev.tmdbId === mediaTarget.tmdbId)) {
          if (initialLoadInFlightRef.current) activityChangedDuringLoad.current = true;
          else reloadMediaSheet();
        }
        refreshActivity();
      }
    });
  }, [closeMediaSheet, mediaTarget, refreshActivity, reloadMediaSheet, showToast]);

  useLayoutEffect(() => {
    launchCheck.current?.abort();
    openSessionSeqRef.current += 1;
    activityChangedDuringLoad.current = false;
    pendingAutoPlayTargetRef.current = null;
    pendingNative.current = null;
    setOpeningNative(false);
    if (mediaTarget?.autoPlay && !getDesktopBridge()?.isDesktop) void import("./cinema-web-player");
    playerOrigin.current = null;
    returnPoint.current = null;
    setChat(null);
    setSetup(undefined);
    setBusyAction(null);
    if (!mediaTarget) {
      initialLoadInFlightRef.current = false;
      setPayload(null);
      setPlayMenuOpen(false);
      setWebPlayItem(null);
      setIsIndexingPlayback(false);
      setIndexSettledSessionKey(null);
      autoIndexedKeyRef.current = null;
      return;
    }
    setLoading(true);
    setErrorText(null);
    setPayload(null);
    setPlayMenuOpen(false);
    setWebPlayItem(null);
    setSelectedMovieSource(undefined);
    setPreferredStorageId(undefined);
    setEpisodeSourceOverrides({});
    setIsIndexingPlayback(false);
    setIndexSettledSessionKey(null);
    setSubtitlesOpen(false);
    setSubtitleEpisodeTarget(null);
    setSubtitleHeader({ title: "更多字幕" });
    setPreferredSubSelection(null);

    loadMediaSheet(true);
    return () => {
      launchCheck.current?.abort();
      reloadAbortRef.current?.abort();
      if (playbackIndexPollTimerRef.current) {
        clearTimeout(playbackIndexPollTimerRef.current);
        playbackIndexPollTimerRef.current = null;
      }
    };
  }, [mediaTarget, loadMediaSheet, viewScope]);

  const view = payload?.view ?? null;
  const mediaType: "movie" | "tv" | "anime" = view
    ? view.kind === "movie"
      ? "movie"
      : (view.mediaType ?? "tv")
    : "movie";

  useEffect(() => {
    if (!mediaTarget) return;
    const kind = mediaTarget.mediaType ?? view?.kind;
    const refresh = () => {
      if (loading || !view) activityChangedDuringLoad.current = true;
      else reloadMediaSheet();
    };
    const onChange = (event: Event) => {
      const { changedKeys, unidentified } = (event as CustomEvent<ActivityChange>).detail;
      const relevant = kind ? changedKeys.includes(activityKey(kind, mediaTarget.tmdbId))
        : changedKeys.some(key => key === activityKey("tv", mediaTarget.tmdbId) || key === activityKey("movie", mediaTarget.tmdbId));
      if (!relevant && !(unidentified && view?.acquiring)) return;
      // Never let the initial response overwrite a newer snapshot or re-arm autoplay.
      refresh();
    };
    window.addEventListener(ACTIVITY_CHANGE_EVENT, onChange);
    window.addEventListener(CATALOG_CHANGE_EVENT, refresh);
    if (!loading && view && activityChangedDuringLoad.current) {
      activityChangedDuringLoad.current = false;
      reloadMediaSheet();
    }
    return () => {
      window.removeEventListener(ACTIVITY_CHANGE_EVENT, onChange);
      window.removeEventListener(CATALOG_CHANGE_EVENT, refresh);
    };
  }, [mediaTarget, view, loading, reloadMediaSheet]);

  const currentSessionKey = view ? `${openSessionSeqRef.current}:${mediaType}:${view.tmdbId}` : null;
  const indexAttemptSettled = Boolean(currentSessionKey && indexSettledSessionKey === currentSessionKey);

  // Silent background playback-index self-healing (zero user chore buttons, zero toast spam)
  const startTargetedPlaybackIndex = useCallback(async (sessionKey: string) => {
    if (!view || !payload || payload.isDemo || isIndexingPlayback) return;
    if (playbackIndexPollTimerRef.current) {
      clearTimeout(playbackIndexPollTimerRef.current);
      playbackIndexPollTimerRef.current = null;
    }
    const session = openSessionSeqRef.current;
    const targetTmdbId = view.tmdbId;
    const targetMediaType = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
    setIsIndexingPlayback(true);
    try {
      const res = await fetch(`/api/media/${targetTmdbId}/playback-index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaType: targetMediaType }),
      });
      if (session !== openSessionSeqRef.current) return;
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
        if (session !== openSessionSeqRef.current) return;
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
      if (session !== openSessionSeqRef.current) return;
      setIsIndexingPlayback(false);
      setIndexSettledSessionKey(sessionKey);
    }
  }, [isIndexingPlayback, payload, reloadMediaSheet, view]);

  useEffect(() => {
    if (!mediaTarget || loading || !payload || !view || payload.isDemo || !currentSessionKey) return;
    if (!matchesTarget(mediaTarget, view)) return;
    if (!playbackEnabled || !payload.playbackIndex.repairable) return;
    if (payload.playbackIndex.unindexedEpisodes <= 0) return;

    if (autoIndexedKeyRef.current === currentSessionKey) return;
    autoIndexedKeyRef.current = currentSessionKey;
    void startTargetedPlaybackIndex(currentSessionKey);
  }, [currentSessionKey, loading, mediaTarget, payload, playbackEnabled, startTargetedPlaybackIndex, view]);

  const isTracked = view
    ? view.kind === "movie"
      ? view.state !== "untracked"
      : view.aggregate !== "untracked" || view.seasons.some((s) => s.tracked)
    : false;
  const art = view ?? preview;
  const backdropUrl = art ? tmdbImageUrl(art.backdropPath ?? art.posterPath, art.backdropPath ? "w1280" : "w500", viewScope) : null;

  const effectiveSubtitles = useMemo<MediaSheetSubtitle[]>(
    () => payload?.subtitles ?? [],
    [payload],
  );

  const localEpisode = mediaTarget?.localStart && view?.kind === "tv" &&
    !Object.values(payload?.progressByEpisode ?? {}).some(row => row.played || row.positionTicks > 0);
  const exactEpisode = mediaTarget?.fromTimeline || localEpisode;
  const timelineEpisode = mediaTarget?.fromTimeline && view?.kind === "tv"
    ? mediaTarget.seasonNumber === activeSeason ? mediaTarget.episodeNumber ?? null : null
    : undefined;
  const primaryTarget = useMemo(
    () => resolvePrimaryPlaybackTarget(payload, { isIndexingPlayback, indexAttemptSettled, seasonNumber: activeSeason,
      ...(exactEpisode && mediaTarget ? { timelineEpisode: mediaTarget.episodeNumber ?? null, timelineSeason: mediaTarget.seasonNumber } : {}) }),
    [activeSeason, exactEpisode, indexAttemptSettled, isIndexingPlayback, payload, mediaTarget],
  );
  const primaryPlay = primaryTarget?.status === "playable" ? primaryTarget : null;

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
  const primaryStrictSource = primaryPlay
    ? Boolean(
        view?.kind === "movie"
          ? selectedMovieSource
          : episodeSourceOverrides[`${primaryPlay.seasonNumber}:${primaryPlay.episodeNumber}`],
      )
    : false;
  const primaryPlayUrl = primaryPlay && !desktop ? buildPlayUrl(
    primaryPlay.embyItemId,
    primaryPlay.token,
    resolvePlaybackSource(primaryPlay.seasonNumber, primaryPlay.episodeNumber)?.mediaSourceId,
    false,
    primaryStrictSource,
  ) : "";

  const launchPlayer = useCallback(
    async (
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
        overrideSubtitleId?: string | undefined;
        extraSubtitle?: MediaSheetSubtitle | undefined;
        auto?: boolean;
      },
    ) => {
      if (mode !== "copy") {
        pendingAutoPlayTargetRef.current = null;
      }
      const seasonNumber = meta?.seasonNumber ?? 1;
      const episodeNumber = meta?.episodeNumber ?? 1;
      const startSeconds = meta?.startSeconds ?? 0;
      const effectiveSubId = meta?.overrideSubtitleId ?? preferredSubSelection?.id;
      let source = resolvePlaybackSource(seasonNumber, episodeNumber, meta?.mediaSourceId);
      const isStrictSource = Boolean(meta?.rememberSource || (view?.kind === "movie"
        ? selectedMovieSource : episodeSourceOverrides[`${seasonNumber}:${episodeNumber}`]));
      if (isStrictSource && meta?.mediaSourceId && source?.mediaSourceId !== meta.mediaSourceId) {
        showToast("刚才选择的版本已不可用，请重新选择。");
        return;
      }
      let fallback: Fallback | undefined;
      if (mode !== "copy") {
        launchCheck.current?.abort();
        const check = launchCheck.current = new AbortController();
        const badges = view?.kind === "movie" ? view.driveBadges : view?.seasons.find(s => s.seasonNumber === seasonNumber)
          ?.episodes.find(e => episodeNumFromCode(e.episodeCode) === episodeNumber)?.driveBadges;
        const preferred = badges?.find(b => b.storageId === preferredStorageId) ?? badges?.[0];
        const editions = sourcesForItem(seasonNumber, episodeNumber);
        if (!isStrictSource && source) {
          const prior = (payload?.progressByEpisode[`${seasonNumber}:${episodeNumber}`]?.durationTicks ?? 0) / PLAYBACK_TICKS_PER_SECOND;
          const excluded = new Set<string>();
          if (preferred?.fileStatus === "missing_on_drive") {
            fallback = { from: preferred.brandLabel || preferred.label, duration: preferred.durationSeconds || prior };
            excluded.add(preferred.storageId);
            source = backupEdition(editions, excluded, fallback.duration) ?? source;
          }
          // Check only the exact, authenticated item. Gateway 404s and playback
          // denials never carry a resolver's confirmed missing-file marker.
          while (source && source.mediaSourceId.startsWith("ms_") && editions.some(e => e.storageId !== source?.storageId && !excluded.has(e.storageId))) {
            const probe = await fetch(buildPlayUrl(embyItemId, token, source.mediaSourceId, desktop, true), {
              method: "HEAD", redirect: "manual", cache: "no-store", signal: check.signal,
              ...(desktop && { headers: { "X-Mediary-Prepare": "1" } }),
            }).catch(() => null);
            if (check.signal.aborted) return;
            if (probe?.status !== 404 || probe.headers.get("X-Mediary-Copy") !== "missing") break;
            fallback ??= { from: source.brandLabel, duration: source.durationSeconds || prior };
            excluded.add(source.storageId);
            const next: MediaSourceOption | undefined = backupEdition(editions, excluded, fallback.duration);
            if (!next) break;
            source = next;
          }
        }
      }
      const queuePreferredStorage = meta?.rememberSource && source ? source.storageId : preferredStorageId;
      if (meta?.rememberSource && source) rememberPlaybackSource(source, seasonNumber, episodeNumber);
      const url = buildPlayUrl(embyItemId, token, source?.mediaSourceId, desktop, isStrictSource ||
        (mode === "web" && Boolean(source?.mediaSourceId.startsWith("ms_"))));
      const baseMatchedSubs = view
        ? playbackSubtitles(effectiveSubtitles, view.kind, seasonNumber, episodeNumber, source?.mediaSourceId)
        : [];
      const matchedSubs =
        meta?.extraSubtitle && !baseMatchedSubs.some((s) => s.id === meta.extraSubtitle!.id)
          ? [...baseMatchedSubs, meta.extraSubtitle]
          : baseMatchedSubs;

      if (mode === "mpv") {
        const bridge = getDesktopBridge();
        setPlayMenuOpen(false);
        if (!bridge?.playWithMpv || !view) {
          showToast("请在巡影桌面应用内打开这部作品。");
          return;
        }
        if (pendingNative.current?.item === embyItemId) return;
        const pending = { item: embyItemId, auto: Boolean(meta?.auto) };
        pendingNative.current = pending;
        setOpeningNative(true);
        const failed = (error?: string) => {
          if (pendingNative.current !== pending) return;
          pendingNative.current = null;
          setOpeningNative(false);
          showToast(error ?? "无法启动播放器，请重试。");
        };
        const resolvedMediaType: "movie" | "tv" | "anime" =
          view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
        const progEntry = payload?.progressByEpisode[`${seasonNumber}:${episodeNumber}`];
        const knownDurationSeconds =
          progEntry && progEntry.durationTicks > 0
            ? Math.round(progEntry.durationTicks / PLAYBACK_TICKS_PER_SECOND)
            : undefined;
        const rawCinema = payload && desktop ? desktopCinema(payload, episodeSourceOverrides, queuePreferredStorage) : undefined;
        const expectedCinemaItemId = resolvedMediaType === "movie"
          ? `mov_${view.tmdbId}`
          : `ep_${resolvedMediaType === "anime" ? "an" : "tv"}_${view.tmdbId}_${seasonNumber}_${episodeNumber}`;
        const hasCinemaLaunch = Boolean(
          rawCinema &&
          source &&
          /^ms_[A-Za-z0-9_-]{1,1024}$/.test(source.mediaSourceId) &&
          embyItemId === expectedCinemaItemId &&
          rawCinema.episodes.some(
            (ep) =>
              ep.itemId === embyItemId &&
              ep.seasonNumber === seasonNumber &&
              ep.episodeNumber === episodeNumber &&
              ep.editions.some(
                (ed) =>
                  ed.mediaSourceId === source.mediaSourceId &&
                  typeof ed.storageId === "string" &&
                  ed.storageId.length > 0 &&
                  ed.storageId.length <= 256,
              ),
          ),
        );
        const cinema = hasCinemaLaunch ? rawCinema : undefined;
        if (cinema && fallback) cinema.fallback = fallback;
        const queue =
          !hasCinemaLaunch && view.kind === "tv" && payload && payload.autoplayNext !== false
            ? resolveConsecutivePlayableQueueAfter(
                view,
                payload.playbackTokens,
                payload.progressByEpisode,
                seasonNumber,
                episodeNumber,
              ).map((q) => {
                const queueSource = pickPlaybackSource(
                  sourcesForItem(q.seasonNumber, q.episodeNumber),
                  queuePreferredStorage,
                  episodeSourceOverrides[`${q.seasonNumber}:${q.episodeNumber}`],
                );
                const qSubs = playbackSubtitles(effectiveSubtitles, "tv", q.seasonNumber, q.episodeNumber, queueSource?.mediaSourceId);
                return {
                  url: buildPlayUrl(q.embyItemId, q.token, queueSource?.mediaSourceId, desktop),
                  title: q.title,
                  startSeconds: q.startSeconds,
                  ...(q.knownDurationSeconds !== undefined ? { knownDurationSeconds: q.knownDurationSeconds } : {}),
                  ...(qSubs.length > 0
                    ? {
                        subtitles: desktopSubtitles(qSubs, effectiveSubId),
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
        const explicitPreferredSubId =
          effectiveSubId && matchedSubs.some((s) => s.id === effectiveSubId)
            ? effectiveSubId
            : undefined;
        void bridge
          .playWithMpv({
            url,
            title,
            startSeconds,
            ...(knownDurationSeconds !== undefined ? { knownDurationSeconds } : {}),
            subtitles: desktopSubtitles(matchedSubs, effectiveSubId),
            ...(explicitPreferredSubId ? { preferredSubtitleId: explicitPreferredSubId } : {}),
            ...(cinema ? { cinema } : {}),
            ...(queue.length > 0 ? { queue } : {}),
            embyItemId,
            tmdbId: view.tmdbId,
            mediaType: resolvedMediaType,
            seasonNumber,
            episodeNumber,
          })
          .then(res => { if (!res.ok) failed(res.error); })
          .catch(() => failed());
        return;
      }

      if (mode === "web") {
        if (!playerOrigin.current) {
          playerOrigin.current = { top: scrollRef.current?.scrollTop ?? 0, trigger: document.activeElement, auto: Boolean(meta?.auto) };
        }
        webPlayerRef.current?.flushProgress();
        setWebPlayItem({
          embyItemId,
          token,
          title,
          url,
          mediaSourceId: source?.mediaSourceId,
          fallback,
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
    [desktop, effectiveSubtitles, episodeSourceOverrides, payload, preferredSubSelection,
      preferredStorageId, rememberPlaybackSource, resolvePlaybackSource, selectedMovieSource, showToast, sourcesForItem, view],
  );

  const launchPrimaryPlayer = (mode: PlayerMode) => {
    if (primaryPlay) void launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, mode, primaryPlay);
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
    if (exactEpisode && view.kind === "tv") {
      if (primaryPlay?.seasonNumber !== mediaTarget.seasonNumber || primaryPlay?.episodeNumber !== mediaTarget.episodeNumber) {
        reloadMediaSheet();
        return;
      }
    } else if (view.kind === "tv" && mediaTarget.episodeNumber !== null && mediaTarget.episodeNumber !== undefined) {
      const fresh = resolvePrimaryPlaybackTarget(payload, { isIndexingPlayback, indexAttemptSettled });
      if (!primaryPlay || fresh?.status !== "playable" || fresh.episodeNumber !== mediaTarget.episodeNumber ||
          fresh.seasonNumber !== mediaTarget.seasonNumber || primaryPlay.embyItemId !== fresh.embyItemId) {
        reloadMediaSheet();
        showToast("观看进度或片源已更新，请重新选择分集。");
        return;
      }
    }
    if (!primaryPlay) {
      reloadMediaSheet();
      return;
    }
    void launchPlayer(
      primaryPlay.embyItemId,
      primaryPlay.token,
      primaryPlay.title,
      desktop ? "mpv" : "web",
      {
        seasonNumber: primaryPlay.seasonNumber,
        episodeNumber: primaryPlay.episodeNumber,
        startSeconds: primaryPlay.startSeconds,
        auto: true,
      },
    );
  }, [desktop, exactEpisode, indexAttemptSettled, isIndexingPlayback, launchPlayer, loading, mediaTarget, payload, primaryPlay, primaryTarget, reloadMediaSheet, showToast, view]);

  const handleAcquisitionResult = (result: Awaited<ReturnType<typeof requestTrackingAction>>, session: number) => {
    const { status } = result;
    const accepted = ["requested", "active_workflow", "reserved", "already_tracked"].includes(status);
    refreshActivity(accepted && view ? activityKey(view.kind, view.tmdbId) : undefined);
    if (session !== openSessionSeqRef.current) return;
    const next = status === "unsupported" && payload?.canConfigureSources ? acquisitionSetup(result.code) : undefined;
    setSetup(next ? { state: next, message: result.message } : undefined);
    if (!next) showToast(result.message);
    if (status === "reserved" || status === "restored") {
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
      const tracked = view.kind === "tv" && view.seasons.some(s => s.tracked && s.seasonNumber === seasonNumber);
      const res = tracked ? await requestCopyRepairAction({ tmdbId: view.tmdbId, mediaType, seasonNumber, viewScope })
        : await requestSeasonAction({ tmdbId: view.tmdbId, title: view.title, seasonNumber, storageId });
      handleAcquisitionResult(res, session);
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
      const res = isTracked && !(view.kind === "movie" && view.canReserve)
        ? await requestCopyRepairAction({ tmdbId: view.tmdbId, mediaType, viewScope })
        : view.kind === "movie"
          ? await requestTrackingAction({
              title: view.title,
              candidateId: `tmdb_movie_${view.tmdbId}`,
              currentState: view.canReserve ? "can_reserve" : "can_request",
              ...(storageId ? { storageId } : {}),
            })
          : await requestSeriesAction({
              title: view.title,
              candidateId: `tmdb_tv_${view.tmdbId}_s${view.seasons[0]?.seasonNumber ?? 1}`,
              storageId,
            });
      handleAcquisitionResult(res, session);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      if (session === openSessionSeqRef.current) setBusyAction(null);
    }
  };

  const recheckFiles = async () => {
    if (!view || busyAction || payload?.isDemo) return;
    const session = openSessionSeqRef.current;
    setBusyAction("recheck");
    try {
      const response = await recheckTitleFilesAction({ tmdbId: view.tmdbId, mediaType, viewScope });
      if (session !== openSessionSeqRef.current) return;
      showToast(response.message);
      reloadMediaSheet();
      refreshActivity();
      router.refresh();
    } catch {
      if (session === openSessionSeqRef.current) showToast("暂时无法核对文件，请稍后重试。");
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

  const handleCloseSheet = useCallback(() => {
    webPlayerRef.current?.flushProgress();
    setWebPlayItem(null);
    closeMediaSheet();
  }, [closeMediaSheet]);

  // The search dialog normally reopens beneath a result. Close it too, and
  // let Radix retire this focus scope before mounting the next modal.
  const afterClose = useRef<(() => void) | null>(null);
  useEffect(() => () => { afterClose.current = null; }, []);
  const releaseForSync: ReleaseForSync = open => {
    if (afterClose.current) return;
    afterClose.current = open;
    launchCheck.current?.abort();
    closeSearch();
    handleCloseSheet();
  };

  const closeWebPlayer = () => {
    launchCheck.current?.abort();
    webPlayerRef.current?.flushProgress();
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
    return playbackSubtitles(
      effectiveSubtitles,
      view.kind === "movie" ? "movie" : "tv",
      webPlayItem.seasonNumber,
      webPlayItem.episodeNumber,
      webPlayItem.mediaSourceId,
    );
  }, [effectiveSubtitles, view, webPlayItem]);

  const hasUsableObtainedMedia = useMemo(() => {
    if (!view) return false;
    if (view.kind === "movie") return view.obtained && !view.allMissingOnDrive &&
      Boolean(!playbackEnabled || payload?.isDemo || view.embyItemId || view.driveBadges?.length);
    return view.seasons.some((s) => s.episodes.some((ep) => ep.obtained && !ep.allMissingOnDrive));
  }, [view, playbackEnabled, payload?.isDemo]);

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
            : null
        : view.progressLabel;

      const statusText = view.acquiring
        ? view.acquisitionStatus === "queued" ? "排队中" : "正在获取"
        : view.obtained || view.allMissingOnDrive
          ? null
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
        ].filter((v): v is string => Boolean(v)),
        status: statusText,
        watchProgress: liveWatchLabel ?? null,
      };
    }

    const relevantSeasons = view.seasons.some((s) => s.tracked)
      ? view.seasons.filter((s) => s.tracked)
      : view.seasons;
    const totalEpisodes = relevantSeasons.reduce((sum, s) => sum + s.totalEpisodes, 0);
    const countLabel = relevantSeasons[0]?.broadcastStatus === "ongoing" &&
      relevantSeasons[0].latestAiredEpisode >= totalEpisodes ? `已播 ${totalEpisodes} 集` : `共 ${totalEpisodes} 集`;
    const minutes = primaryTarget && currentSeasonObj?.episodes.find(ep =>
      episodeNumFromCode(ep.episodeCode) === primaryTarget.episodeNumber)?.runtimeMinutes;

    return {
      items: [
        view.year > 0 ? String(view.year) : null,
        genres.length > 0 ? `${typeLabel} · ${genres.join(" / ")}` : typeLabel,
        view.seasons.length > 1 ? `共 ${view.seasons.length} 季` : totalEpisodes > 0 ? countLabel : null,
        minutes ? `本集 ${minutes} 分钟` : runtimeMins ? `约 ${runtimeMins} 分钟 / 集` : null,
      ].filter((v): v is string => Boolean(v)),
      status: null,
      watchProgress: primaryTarget?.status === "choose_episode" && primaryTarget.episodeNumber
        ? primaryTarget.fromTimeline
          ? `第 ${primaryTarget.seasonNumber} 季第 ${primaryTarget.episodeNumber} 集暂时不可播放`
          : `${primaryTarget.played ? "已看完" : "上次看到"} · 第 ${primaryTarget.seasonNumber} 季第 ${primaryTarget.episodeNumber} 集`
        : null,
    };
  }, [currentSeasonObj, payload?.genres, payload?.progressByEpisode, payload?.runtimeMinutes, primaryTarget, view]);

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

  const resolveWatchTarget = useCallback((targetSeason: number, targetEp: number) => {
    if (!view || !payload) return null;
    if (view.kind === "movie") {
      if (!view.obtained || view.allMissingOnDrive) return null;
      const badges = view.driveBadges ?? [];
      if (badges.length > 0 && badges.every((b) => b.playable === false)) return null;
      const token = view.embyItemId ? payload.playbackTokens[view.embyItemId] : undefined;
      if (!view.embyItemId || !token) return null;
      return {
        embyItemId: view.embyItemId,
        token,
        title: view.title,
        seasonNumber: 1,
        episodeNumber: 1,
        startSeconds: resumeSeconds(payload.progressByEpisode["1:1"]),
      };
    }
    const targetSeasonObj = view.seasons.find((s) => s.seasonNumber === targetSeason);
    const targetEpisodeObj = targetSeasonObj?.episodes.find((ep) => episodeNumFromCode(ep.episodeCode) === targetEp);
    if (!targetEpisodeObj?.obtained || targetEpisodeObj.allMissingOnDrive) return null;
    const badges = targetEpisodeObj.driveBadges ?? [];
    if (badges.length > 0 && badges.every((b) => b.playable === false)) return null;
    const token = targetEpisodeObj.embyItemId ? payload.playbackTokens[targetEpisodeObj.embyItemId] : undefined;
    if (!targetEpisodeObj.embyItemId || !token) return null;
    return {
      embyItemId: targetEpisodeObj.embyItemId,
      token,
      title: `${view.title} S${targetSeason}E${targetEp}`,
      seasonNumber: targetSeason,
      episodeNumber: targetEp,
      startSeconds: resumeSeconds(payload.progressByEpisode[`${targetSeason}:${targetEp}`]),
    };
  }, [payload, view]);

  function subtitleManager(
    seasonNumber: number,
    episodeNumber: number,
    tracks: MediaSheetSubtitle[],
    modalHeader = false,
  ) {
    if (!view) return null;
    const season = view.kind === "tv" ? view.seasons.find(s=>s.seasonNumber === seasonNumber) : null;
    const episodeMap = new Map<number, NonNullable<typeof season>["episodes"][number]>();
    for (const ep of season?.episodes ?? []) {
      const n = episodeNumFromCode(ep.episodeCode);
      if (n && !episodeMap.has(n)) episodeMap.set(n, ep);
    }
    const episodeNumbers = Array.from(episodeMap.keys());
    const session = openSessionSeqRef.current;
      return (
        <SubtitleManager
          key={`${viewScope}:${view.tmdbId}:${seasonNumber}:${episodeNumber}`}
          tmdbId={view.tmdbId}
          mediaType={mediaType}
          title={view.title}
          originalTitle={view.originalTitle !== view.title ? view.originalTitle : undefined}
          viewScope={viewScope}
          capabilities={payload?.subtitleCapabilities}
          artwork={view.backdropPath ?? view.posterPath}
          releaseForEpisode={n => {
            const source = resolvePlaybackSource(seasonNumber, n);
            return [source?.quality, source?.codec, source?.hdr].filter(Boolean).join(" ");
          }}
          episodeInfo={n => {
            const episode = episodeMap.get(n);
            return { name: episode?.realTitle, still: episode?.stillPath };
          }}
          canPlayEpisode={(s, e) => Boolean(resolveWatchTarget(s, e))}
          onSelect={id => {
            if (session === openSessionSeqRef.current) {
              setPreferredSubSelection(old => ({ id, seq: (old?.seq ?? 0) + 1 }));
            }
          }}
          onWatch={({ seasonNumber: targetSeason, episodeNumber: targetEp, subtitleId, selectedTrack }) => {
            if (session !== openSessionSeqRef.current) return;
            const watchTarget = resolveWatchTarget(targetSeason, targetEp);
            if (!watchTarget) {
              showToast("该集暂不可播放，请先检查片源或等待准备完成。");
              return;
            }
            if (!desktop && selectedTrack?.ext.toLowerCase() === "sup") {
              showToast("网页端暂不支持 SUP 图形字幕，请先选择其他字幕轨。");
              return;
            }
            setSubtitlesOpen(false);
            setSubtitleEpisodeTarget(null);
            if (subtitleId) {
              setPreferredSubSelection(old => ({ id: subtitleId, seq: (old?.seq ?? 0) + 1 }));
            }
            const extraSubtitle: MediaSheetSubtitle | undefined = selectedTrack
              ? {
                  id: selectedTrack.id,
                  displayTitle: selectedTrack.title || selectedTrack.fileName,
                  ...(selectedTrack.versionLabel ? { versionLabel: selectedTrack.versionLabel } : {}),
                  ...(selectedTrack.cinemaPreferred ? { cinemaPreferred: true } : {}),
                  language: selectedTrack.language,
                  ext: selectedTrack.ext,
                  seasonNumber: selectedTrack.seasonNumber,
                  episodeCode: selectedTrack.episodeCode,
                  isDefault: true,
                  userDefault: true,
                  isForced: selectedTrack.isForced,
                  isHearingImpaired: selectedTrack.isHearingImpaired,
                  source: "local",
                  ...(selectedTrack.origin ? { origin: selectedTrack.origin } : {}),
                  ...(selectedTrack.syncPending ? { syncPending: true } : {}),
                  ...(selectedTrack.availability ? { availability: selectedTrack.availability } : {}),
                  deletable: Boolean(selectedTrack.deletable),
                }
              : undefined;
            if (extraSubtitle) {
              setPayload((prev) =>
                prev && !prev.subtitles.some((s) => s.id === extraSubtitle.id)
                  ? { ...prev, subtitleCount: prev.subtitleCount + 1, subtitles: [...prev.subtitles, extraSubtitle] }
                  : prev,
              );
            }
            void launchPlayer(watchTarget.embyItemId, watchTarget.token, watchTarget.title, desktop ? "mpv" : "web", {
              seasonNumber: watchTarget.seasonNumber,
              episodeNumber: watchTarget.episodeNumber,
              startSeconds: watchTarget.startSeconds,
              overrideSubtitleId: subtitleId,
              extraSubtitle,
            });
          }}
          {...(modalHeader ? { onHeaderChange: setSubtitleHeader } : {})}
          seasonNumber={seasonNumber}
          episodeNumber={episodeNumber}
          episodeNumbers={episodeNumbers}
          subtitles={tracks}
          tracksForEpisode={n => playbackSubtitles(effectiveSubtitles, view.kind, seasonNumber, n,
            resolvePlaybackSource(seasonNumber, n)?.mediaSourceId)}
          desktop={desktop}
          isDemo={Boolean(payload?.isDemo)}
          storageId={storageId}
          onCloseSheet={handleCloseSheet}
          onReload={() => { if (session === openSessionSeqRef.current) reloadMediaSheet(); }}
          onDefault={(sub, enabled) => {
            if (session !== openSessionSeqRef.current) return;
            if (desktop) {
              setPreferredSubSelection(null);
            } else if (enabled && sub.ext !== "sup") {
              setPreferredSubSelection(old => ({ id: sub.id, seq: (old?.seq ?? 0) + 1 }));
            } else if (!enabled) {
              setPreferredSubSelection(old => (old && old.id === sub.id ? { id: "", seq: old.seq + 1 } : old));
            }
          }}
        />
      );
  }

  const activeSubSeason = subtitleEpisodeTarget?.seasonNumber ?? primaryPlay?.seasonNumber ?? currentSeasonObj?.seasonNumber ?? 1;
  const activeSubEpisode = subtitleEpisodeTarget?.episodeNumber ?? primaryPlay?.episodeNumber ?? 1;
  const subtitleTriggerButton = primaryPlay && view && !payload?.isDemo ? (
    <Button
      variant="heroGhost"
      className="m2-launch-btn"
      onClick={(event) => {
        subtitleTriggerRef.current = event.currentTarget;
        setSubtitleEpisodeTarget(null);
        setSubtitlesOpen(true);
      }}
    >
      <Captions size={18} aria-hidden="true" />
      更多字幕
    </Button>
  ) : null;
  const subtitleDialog = view && !payload?.isDemo ? (
    <Dialog
      open={subtitlesOpen && Boolean(primaryPlay || subtitleEpisodeTarget)}
      onOpenChange={(open) => {
        setSubtitlesOpen(open);
        if (!open) {
          setSubtitleEpisodeTarget(null);
          setSubtitleHeader({ title: "更多字幕" });
        }
      }}
    >
      {subtitlesOpen && Boolean(primaryPlay || subtitleEpisodeTarget) && (
        <DialogContent
          aria-describedby={undefined}
          overlayClassName="z-[570]"
          className="z-[580] max-w-[505px] overflow-y-auto overscroll-contain p-6 text-sm max-sm:p-5"
          onCloseAutoFocus={(event) => {
            const trigger = subtitleTriggerRef.current;
            if (trigger?.isConnected) {
              event.preventDefault();
              trigger.focus({ preventScroll: true });
            }
          }}
        >
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              {subtitleHeader.onBack && (
                <Button
                  aria-label="返回"
                  variant="ghost"
                  size="icon"
                  disabled={Boolean(subtitleHeader.backDisabled)}
                  className="-ml-2 h-8 w-8 shrink-0"
                  onClick={subtitleHeader.onBack}
                >
                  <ArrowLeft size={17} aria-hidden="true" />
                </Button>
              )}
              <DialogTitle className="truncate text-[19px] font-semibold tracking-tight">
                {subtitleHeader.title}
              </DialogTitle>
            </div>
            <DialogClose asChild>
              <Button aria-label="关闭字幕面板" variant="ghost" size="icon" className="-mr-2 shrink-0">
                <X size={18} aria-hidden="true" />
              </Button>
            </DialogClose>
          </div>
          {subtitleManager(
            activeSubSeason,
            activeSubEpisode,
            playbackSubtitles(
              effectiveSubtitles,
              view.kind,
              activeSubSeason,
              activeSubEpisode,
              resolvePlaybackSource(activeSubSeason, activeSubEpisode)?.mediaSourceId,
            ),
            true,
          )}
        </DialogContent>
      )}
    </Dialog>
  ) : null;

  const qualityBadgeText = (() => {
    if (!view || !primaryPlay) return null;
    const quality = (resolvePlaybackSource(primaryPlay.seasonNumber, primaryPlay.episodeNumber)?.quality ?? "").toLowerCase();
    if (!quality) return null;
    if (quality.includes("4k") || quality.includes("2160")) return "4K";
    if (quality.includes("1080")) return "1080P";
    if (quality.includes("720")) return "720P";
    if (quality === "hd") return "HD";
    return null;
  })();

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
            void launchPlayer(resolved.embyItemId, resolved.token, resolved.title, "web", {
              seasonNumber: resolved.seasonNumber,
              episodeNumber: resolved.episodeNumber,
              startSeconds: resolved.startSeconds,
            }),
        };
      }
    }
    return (
      <div className="w-full bg-black">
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
          subtitleManager={subtitleManager(webPlayItem.seasonNumber, webPlayItem.episodeNumber, liveWebSubtitles)}
          sources={sources}
          activeMediaSourceId={webPlayItem.mediaSourceId}
          fallback={webPlayItem.fallback}
          knownDurationSeconds={(payload?.progressByEpisode[`${webPlayItem.seasonNumber}:${webPlayItem.episodeNumber}`]?.durationTicks ?? 0) / PLAYBACK_TICKS_PER_SECOND}
          onSelectSource={(mediaSourceId) => {
            const source = sources.find((option) => option.mediaSourceId === mediaSourceId);
            if (!source) return;
            rememberPlaybackSource(source, webPlayItem.seasonNumber, webPlayItem.episodeNumber);
            setWebPlayItem((prev) => prev && prev.embyItemId === webPlayItem.embyItemId ? {
              ...prev, mediaSourceId, fallback: undefined, url: buildPlayUrl(prev.embyItemId, prev.token, mediaSourceId, false, true),
            } : prev);
          }}
          preferredSubSelection={preferredSubSelection}
          isDemo={Boolean(payload?.isDemo)}
          nextEpisode={nextEp}
          onClose={closeWebPlayer}
          releaseForSync={releaseForSync}
          onPlayback={publishPlayback}
          viewScope={viewScope}
          viewGeneration={viewGeneration}
          onToast={showToast}
        />
      </div>
    );
  })() : null;

  const showMissingMenu = allObtainedMissingOnDrive && !payload?.isDemo;
  const restrictedEpisodes = !desktop && playbackEnabled && !payload?.isDemo
    ? currentSeasonObj?.episodes.filter(ep => requiresPrivateNetwork(ep.driveBadges)) : undefined;
  const restrictedMovie = !desktop && playbackEnabled && !payload?.isDemo && requiresPrivateNetwork(movieBadges);
  const restrictedPrimary = restrictedMovie || Boolean(
    primaryTarget &&
    primaryTarget.status !== "choose_episode" &&
    primaryTarget.seasonNumber === currentSeasonObj?.seasonNumber &&
    restrictedEpisodes?.some(ep => primaryTarget.episodeNumber === episodeNumFromCode(ep.episodeCode)),
  );
  const removal = view && isTracked && (showMissingMenu || payload?.canConfigureSources || payload?.isDemo) ? (
    <UntrackFooter
      missingMenu={showMissingMenu ? { canRemove: payload?.canConfigureSources === true, checking: !!busyAction,
        onRecheck: () => void recheckFiles() } : undefined}
      view={view}
      isDemo={Boolean(payload?.isDemo)}
      storageId={storageId}
      viewScope={viewScope}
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
  ) : null;

  return (
    <Dialog open={mediaTarget !== null} onOpenChange={(open) => {
      if (!open) {
        if (chat) setChat(null);
        else if (webPlayItem) closeWebPlayer();
        else handleCloseSheet();
      }
    }}>
      <DialogContent
        size="theater"
        aria-describedby={undefined}
        data-testid="media-detail-sheet"
        onCloseAutoFocus={event => {
          const open = afterClose.current;
          if (!open) return;
          event.preventDefault();
          afterClose.current = null;
          open();
        }}
        data-playing={webPlayItem && !chat ? "true" : undefined}
        onEscapeKeyDown={event => {
          if (document.fullscreenElement) event.preventDefault();
        }}
        className={chat
          ? "flex h-[min(88dvh,920px)] w-[min(1480px,calc(100vw-32px))] flex-row p-0 max-md:h-[92dvh]"
          : "flex flex-col p-0"}
      >
        <DialogTitle className="sr-only">{view?.title ?? "影片详情"}</DialogTitle>

        {!view && preview && !errorText && !mediaTarget?.autoPlay ? (
          <div className="m2-theater-scroll m2-title-scroll min-w-0 flex-1 overflow-y-auto" aria-busy="true">
            <div className="m2-close-anchor">
              <button type="button" className="m2-title-close" onClick={handleCloseSheet} aria-label="关闭详情"><X size={19} /></button>
            </div>
            <div className="m2-detail-hero" data-art={backdropUrl ? (preview.backdropPath ? "still" : "poster") : "none"}>
              {backdropUrl && <HeroArtwork key={backdropUrl} src={backdropUrl} />}
              <div className="m2-detail-copy">
                <h2>{preview.title}</h2>
                {preview.overview && <Synopsis text={preview.overview} />}
              </div>
            </div>
            <div className="m2-title-body">
              <Credits
                people={preview.credits}
                viewScope={viewScope}
                tmdbId={preview.tmdbId}
                mediaType={preview.kind === "movie" ? "movie" : "tv"}
                title={preview.title}
                personCache={artworkCacheRef.current}
                original={preview.originalTitle !== preview.title ? preview.originalTitle : undefined}
              />
            </div>
          </div>
        ) : loading || (!view && !errorText) ? (
          <div className="flex min-h-[360px] items-center justify-center gap-2 text-sm text-[var(--m2-ink-2)]">
            <Loader2 size={18} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
            {mediaTarget?.autoPlay ? "正在准备播放…" : "正在加载…"}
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
          <div ref={scrollRef} className={`m2-theater-scroll m2-title-scroll min-w-0 flex-1 overflow-y-auto${chat ? " max-lg:invisible" : ""}`}>
            {webPlayer}
            {!webPlayItem && (
              <div className="m2-close-anchor">
                <button type="button" className="m2-title-close" onClick={handleCloseSheet} aria-label="关闭详情">
                  <X size={19} aria-hidden="true" />
                </button>
              </div>
            )}
            <div className="m2-detail-hero" hidden={Boolean(webPlayItem)} data-art={backdropUrl ? (view.backdropPath ? "still" : "poster") : "none"}>
              {backdropUrl && <HeroArtwork key={backdropUrl} src={backdropUrl} />}
              <div className="m2-detail-copy">
                <h2>{view.title}</h2>
                {cinemaMetaSummary && (
                  <div className="m2-title-facts m2-tabular">
                    {payload?.voteAverage && payload.voteAverage > 0 ? (
                      <strong aria-label={`TMDB 评分 ${payload.voteAverage.toFixed(1)}`}>
                        <Star size={14} fill="currentColor" aria-hidden="true" />{payload.voteAverage.toFixed(1)}
                      </strong>
                    ) : null}
                    {cinemaMetaSummary.items.map((item, idx) => <span key={idx}>{item}</span>)}
                    {qualityBadgeText && <span className="m2-format-pill">{qualityBadgeText}</span>}
                  </div>
                )}
                {view.overview && <Synopsis text={view.overview} />}
                {cinemaMetaSummary?.watchProgress && (
                  <div className="m2-title-progress m2-tabular">
                    {view.kind === "movie" && !!payload?.progressByEpisode["1:1"]?.progressPercent && (
                      <progress value={payload.progressByEpisode["1:1"].progressPercent} max={100} aria-label="观看进度" />
                    )}
                    {cinemaMetaSummary.watchProgress}
                  </div>
                )}
                <div className="m2-launch">
                  {primaryPlay && desktop ? (
                    <>
                      <Button variant="primary" disabled={openingNative} className="m2-launch-btn" onClick={() => launchPrimaryPlayer("mpv")}>
                        {openingNative ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                          : <Play size={16} fill="currentColor" aria-hidden="true" />}
                        {openingNative ? "正在打开…" : primaryPlay.label}
                      </Button>
                      {subtitleTriggerButton}
                    </>
                  ) : primaryPlay ? (
                    <>
                      <Button variant="primary" className="m2-launch-btn" onClick={() => launchPrimaryPlayer("web")}>
                        <Play size={16} fill="currentColor" aria-hidden="true" />
                        {primaryPlay.label}
                      </Button>
                      {subtitleTriggerButton}
                      <Popover.Root open={playMenuOpen} onOpenChange={setPlayMenuOpen}>
                        <Popover.Trigger asChild>
                          <Button variant="heroGhost" size="icon" className="m2-launch-more" aria-label="其他播放方式（外部播放）" title="其他播放方式">
                            <ChevronDown size={16} aria-hidden="true" />
                            <span className="m2-launch-label">外部播放</span>
                          </Button>
                        </Popover.Trigger>
                        <Popover.Portal>
                          <Popover.Content
                            side="bottom"
                            align="start"
                            sideOffset={8}
                            collisionPadding={12}
                            className="z-[580] w-[min(272px,calc(100vw-24px))] overflow-hidden rounded-[16px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]"
                          >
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
                    </>
                  ) : restrictedPrimary ? (
                    <span className="text-sm text-[var(--m2-ink-2)]">{PRIVATE_PLAYBACK_HINT}</span>
                  ) : primaryTarget?.status === "preparing" ? (
                    <Button variant="primary" className="m2-launch-btn" disabled>
                      <Loader2 size={15} className="shrink-0 animate-spin" aria-hidden="true" />
                      <span>{primaryTarget.preparingLabel}</span>
                    </Button>
                  ) : primaryTarget?.status === "choose_episode" && hasUsableObtainedMedia && currentSeasonObj ? (
                    <Button variant="primary" className="m2-launch-btn" onClick={() => {
                      guideRef.current?.focus({ preventScroll: true });
                      guideRef.current?.scrollIntoView({ block: "start" });
                    }}>选择分集</Button>
                  ) : view.acquiring ? (
                    <Button variant="secondary" className="m2-launch-btn" onClick={() => {
                      dismissMediaSheetForNavigation();
                      router.push("/feed");
                    }}>查看动态</Button>
                  ) : view.kind === "movie" && view.state === "reserved" && !view.obtained ? (
                    <Button variant="secondary" className="m2-launch-btn" disabled>等待上映</Button>
                  ) : primaryTarget?.status === "unplayable_target" && !allObtainedMissingOnDrive ? (
                    <Button
                      variant="primary"
                      className="m2-launch-btn"
                      disabled={busyAction !== null}
                      onClick={() => void acquireSeason(primaryTarget.seasonNumber)}
                    >
                      <span>{primaryTarget.unplayableLabel}</span>
                    </Button>
                  ) : !hasUsableObtainedMedia ? (
                    <Button
                      variant="primary"
                      className="m2-launch-btn"
                      disabled={busyAction !== null}
                      onClick={() => void acquireTitle()}
                    >
                      {view.kind === "movie" && view.canReserve
                        ? "预约上映"
                        : allObtainedMissingOnDrive || (view.kind === "movie" && isTracked)
                          ? "立即补齐"
                          : view.kind === "tv" && view.aggregate !== "untracked"
                            ? "立即补齐剧集"
                            : "一键获取"}
                    </Button>
                  ) : payload?.isDemo ? (
                    <Button variant="primary" className="m2-launch-btn" onClick={notifyDemoPlay}>
                      <Play size={15} fill="currentColor" aria-hidden="true" />
                      演示模式暂不可直播
                    </Button>
                  ) : !playbackEnabled ? (
                    <Button variant="primary" className="m2-launch-btn" onClick={navigateToEnablePlayback}>
                      去开启播放直连
                    </Button>
                  ) : (
                    <Button variant="secondary" className="m2-launch-btn" disabled>
                      暂无可播放文件
                    </Button>
                  )}

                  {showMissingMenu && removal}
                  <Button
                    variant="secondary"
                    size="icon"
                    className="m2-title-cue shrink-0"
                    title="聊聊这部"
                    aria-label="聊聊这部（问 Cue）"
                    aria-expanded={Boolean(chat)}
                    onClick={(event) => chat ? setChat(null) : discuss(event.currentTarget, timelineEpisode ?? undefined)}
                  >
                    <CueFace size={26} />
                    <span className="m2-launch-label">问 Cue</span>
                  </Button>
                </div>
              </div>
            </div>

            <div className="m2-title-body">
              {!webPlayItem && (restrictedPrimary || !!restrictedEpisodes?.length) && <>
                {!restrictedPrimary && <p className="text-sm text-[var(--m2-ink-2)]">{PRIVATE_PLAYBACK_HINT}</p>}
                <PlaybackDownloads release={releaseForSync} />
              </>}
              {setup && (
                <div role="status" className="mt-4 flex flex-wrap items-center gap-x-3 text-[13px] text-[var(--m2-ink-2)]">
                  <span>{setup.state === "connect_drive" ? setup.message : setup.state === "disabled" ? "片源已停用。" :
                    "还没有适合这个网盘的搜索服务。配置后，Cue 就能帮你找片。"}</span>
                  <SourceSetupLink state={setup.state} storageId={storageId} />
                </div>
              )}

              {view.kind === "movie" && (cinemaMetaSummary?.status || view.allMissingOnDrive) && (
                <p className="mt-4 flex flex-wrap gap-3 text-sm text-[var(--m2-ink-2)]">
                  {cinemaMetaSummary?.status}
                  {view.allMissingOnDrive && <span className="text-danger">盘内文件已移除</span>}
                </p>
              )}
              {movieBadges?.length === 1 ? (
                <p className="m2-movie-sources m2-tabular">
                  片源：{formatSourceLabel(movieBadges[0]!, movieBadges)}
                </p>
              ) : movieBadges && movieBadges.length >= 2 ? (
                <div role="radiogroup" aria-label="选择播放片源" className="m2-movie-sources m2-tabular">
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
                      <span className="m2-movie-source">
                        <Check size={15} aria-hidden="true" />
                        {formatSourceLabel(badge, movieBadges)}
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}

              {view.kind === "tv" && currentSeasonObj ? (
                <EpisodeGuide
                  ref={guideRef}
                  viewScope={viewScope}
                  showTitle={view.title}
                  queued={view.acquisitionStatus === "queued"}
                  preferredStorageId={preferredStorageId}
                  episodeSourceOverrides={episodeSourceOverrides}
                  selectedEpisodeNumber={
                    primaryTarget && primaryTarget.kind === "tv" && primaryTarget.seasonNumber === currentSeasonObj.seasonNumber
                      ? primaryTarget.episodeNumber
                      : null
                  }
                  currentEpisodeNumber={
                    webPlayItem && view.kind === "tv" && webPlayItem.seasonNumber === currentSeasonObj.seasonNumber
                      ? webPlayItem.episodeNumber
                      : null
                  }
                  seasons={view.seasons}
                  currentSeason={currentSeasonObj}
                  acquiring={view.acquiring}
                  busyAction={busyAction}
                  playbackTokens={payload?.playbackTokens ?? {}}
                  progressByEpisode={payload?.progressByEpisode ?? {}}
                  isDemo={Boolean(payload?.isDemo)}
                  playbackEnabled={playbackEnabled}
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
                  onOpenSubtitles={(episodeNumber, trigger) => {
                    subtitleTriggerRef.current = trigger;
                    setSubtitleEpisodeTarget({ seasonNumber: currentSeasonObj.seasonNumber, episodeNumber });
                    setSubtitlesOpen(true);
                  }}
                  onAcquireSeason={(seasonNumber) => void acquireSeason(seasonNumber)}
                  onPlayEpisode={(epTarget) => {
                    if (epTarget.rememberSource && epTarget.mediaSourceId && epTarget.embyItemId === webPlayItem?.embyItemId &&
                      webPlayerRef.current?.selectSource(epTarget.mediaSourceId)) return;
                    void launchPlayer(
                      epTarget.embyItemId,
                      epTarget.token,
                      epTarget.title,
                      desktop ? "mpv" : "web",
                      epTarget,
                    );
                  }}
                  onDemoPlay={notifyDemoPlay}
                  onEnablePlayback={navigateToEnablePlayback}
                />
              ) : null}

              <Credits
                viewScope={viewScope}
                people={payload?.credits}
                tmdbId={view.tmdbId}
                mediaType={mediaType}
                title={view.title}
                personCache={artworkCacheRef.current}
                original={view.originalTitle !== view.title ? view.originalTitle : undefined}
              />
              {!showMissingMenu && removal}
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
              canConfigureSources={payload?.canConfigureSources === true}
              onClose={() => setChat(null)}
              onAction={reloadMediaSheet}
            />
          </aside>
        ) : null}
        {subtitleDialog}
      </DialogContent>
    </Dialog>
  );
}

function acquisitionSetup(code: Awaited<ReturnType<typeof requestTrackingAction>>["code"]): SourceSetup | undefined {
  switch (code) {
    case "no_connector_configured": case "drive_channel_mismatch": case "subtitle_only_connector":
    case "no_connector_in_group": return "configure";
    case "all_connectors_disabled": return "disabled";
    case "drive_unavailable": return "connect_drive";
  }
}
