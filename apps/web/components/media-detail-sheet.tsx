"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Film,
  Loader2,
  MonitorPlay,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Subtitles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { AssrtCandidate } from "@media-track/workflow";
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
  untrackTitleAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import type { LocalSubtitleClientItem } from "../lib/subtitle-api-auth";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { useCinemaOverlay, type MediaSheetTarget } from "./cinema-overlay-context";
import type { CinemaWebPlayerSyncInfo } from "./cinema-web-player";

const CinemaWebPlayer = dynamic(
  () => import("./cinema-web-player").then((m) => m.CinemaWebPlayer),
  { ssr: false },
);

const INITIAL_VISIBLE_SUBTITLES = 8;

function formatRemainingMinutes(mins: number): string {
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  return `${mins} 分钟`;
}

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

function buildPlayUrl(embyItemId: string, token: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return `${origin}/emby/Videos/${encodeURIComponent(embyItemId)}/stream?Static=true&api_key=${encodeURIComponent(token)}`;
}

function episodeNumFromCode(code: string): number {
  const match = code.match(/E(\d+)/i) ?? code.match(/(\d+)$/);
  return match ? Number(match[1]) : 1;
}

function normalizeSubtitleScopeKey(seasonNumber: number, episodeCode: string): string {
  const cleaned = episodeCode.trim().toUpperCase();
  const epMatch = /^(?:S\d{1,3})?E(\d{1,4})$/i.exec(cleaned);
  const normCode = epMatch ? `E${String(Number(epMatch[1])).padStart(2, "0")}` : cleaned;
  return `${Math.trunc(seasonNumber)}:${normCode}`;
}

function formatSubtitleLang(language: string): string {
  const norm = language.trim().toLowerCase();
  if (!norm || norm === "und") return "未知语言";
  if (norm === "chi" || norm === "zho" || norm === "zh" || norm === "chs" || norm === "cht" || norm.startsWith("zh-")) {
    return "中文";
  }
  if (norm === "eng" || norm === "en" || norm.startsWith("en-")) return "英文";
  if (norm === "jpn" || norm === "ja") return "日语";
  if (norm === "kor" || norm === "ko") return "韩语";
  if (norm === "fre" || norm === "fra" || norm === "fr") return "法语";
  if (norm === "ger" || norm === "deu" || norm === "de") return "德语";
  if (norm === "spa" || norm === "es") return "西语";
  return norm.toUpperCase();
}

function formatSubtitleSource(source?: string): string {
  if (source === "xunlei") return "迅雷";
  if (source === "subdl") return "SubDL";
  if (source === "assrt") return "在线源";
  if (source === "upload") return "本地上传";
  return "外挂字幕";
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeSubtitleNotice(message: string): string {
  return message
    .replace(/assrt\.net/gi, "在线字幕源")
    .replace(/\bassrt\b/gi, "在线字幕源")
    .replace(/虚拟\s*Emby/gi, "播放器");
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

interface ActivePlayTarget {
  embyItemId: string;
  token: string;
  title: string;
  url: string;
  seasonNumber: number;
  episodeNumber: number;
  startSeconds: number;
}

export function MediaDetailSheet({ storageId }: { storageId?: string | undefined }) {
  const router = useRouter();
  const { mediaTarget, closeMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const [loading, setLoading] = useState(false);
  const [payload, setPayload] = useState<MediaSheetResponse | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeSeason, setActiveSeason] = useState<number>(1);
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [playMenuOpen, setPlayMenuOpen] = useState(false);
  const [webPlayItem, setWebPlayItem] = useState<ActivePlayTarget | null>(null);
  const [isDesktopEnv, setIsDesktopEnv] = useState(false);
  const [desktopMpvReady, setDesktopMpvReady] = useState(false);
  const [desktopMpvHint, setDesktopMpvHint] = useState<string>("macOS: brew install mpv · Windows: winget install shinchiro.mpv");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // External subtitles management state
  const [subtitleDetailsById, setSubtitleDetailsById] = useState<Record<string, LocalSubtitleClientItem>>({});
  const [preferredSubSelection, setPreferredSubSelection] = useState<{ id: string; seq: number } | null>(null);
  const [subScopeFilter, setSubScopeFilter] = useState<"season" | "all">("season");
  const [showAllSubtitles, setShowAllSubtitles] = useState(false);
  const [subTargetEpisode, setSubTargetEpisode] = useState<string>("auto");
  const [subUploading, setSubUploading] = useState(false);
  const [subSettingDefaultId, setSubSettingDefaultId] = useState<string | null>(null);
  const [subDeletingId, setSubDeletingId] = useState<string | null>(null);
  const [subQuery, setSubQuery] = useState("");
  const [subSearching, setSubSearching] = useState(false);
  const [subCandidates, setSubCandidates] = useState<AssrtCandidate[] | null>(null);
  const [subImportingId, setSubImportingId] = useState<number | null>(null);
  const [isIndexingPlayback, setIsIndexingPlayback] = useState(false);
  const [subNotice, setSubNotice] = useState<{ kind: "ok" | "error"; text: string; showSettingsLink?: boolean } | null>(
    null,
  );
  const subFileInputRef = useRef<HTMLInputElement | null>(null);
  const subMutationBusyRef = useRef(false);
  const subDetailsAbortRef = useRef<AbortController | null>(null);

  // Two-step untrack state
  const [untrackConfirming, setUntrackConfirming] = useState(false);
  const [untrackScope, setUntrackScope] = useState<"title" | "season">("title");
  const [untrackDeleteFiles, setUntrackDeleteFiles] = useState(false);
  const [untrackError, setUntrackError] = useState<string | null>(null);
  const [untracking, startUntrackTransition] = useTransition();

  const playedDuringSessionRef = useRef(false);
  const reloadAbortRef = useRef<AbortController | null>(null);
  const autoPlayedTargetRef = useRef<MediaSheetTarget | null>(null);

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
    (tmdbId: number, mediaType: "movie" | "tv" | "anime", isDemo: boolean) => {
      subDetailsAbortRef.current?.abort();
      if (isDemo) {
        setSubtitleDetailsById({});
        return;
      }
      const ctrl = new AbortController();
      subDetailsAbortRef.current = ctrl;
      const qs = new URLSearchParams({ tmdbId: String(tmdbId), mediaType });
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
        if (!ctrl.signal.aborted && json && json.view?.tmdbId === expectedTmdbId) {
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
    };
  }, [mediaTarget]);

  // Preload player bundle in parallel with metadata fetch when auto-playing
  useEffect(() => {
    if (mediaTarget?.autoPlay) {
      void import("./cinema-web-player");
    }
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
          // Sheet was already closed while mpv was playing — refresh main cinema library!
          router.refresh();
        }
        refreshActivity();
      }
    });
  }, [mediaTarget, refreshActivity, reloadMediaSheet, router, showToast]);

  useEffect(() => {
    if (!mediaTarget) {
      setPlayMenuOpen(false);
      setWebPlayItem(null);
      setUntrackConfirming(false);
      setUntrackDeleteFiles(false);
      setUntrackError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErrorText(null);
    setPayload(null);
    setOverviewExpanded(false);
    setPlayMenuOpen(false);
    setWebPlayItem(null);
    setSubtitleDetailsById({});
    setSubScopeFilter("season");
    setShowAllSubtitles(false);
    setSubTargetEpisode("auto");
    setSubCandidates(null);
    setSubNotice(null);
    setSubQuery("");
    setUntrackConfirming(false);
    setUntrackScope("title");
    setUntrackDeleteFiles(false);
    setUntrackError(null);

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
        setPayload(json);
        setSubQuery(json.view.title);
        if (json.view.kind === "tv" && json.view.seasons.length > 0) {
          // Prefer the latest tracked or airing season so user sees active episodes immediately
          const preferred =
            [...json.view.seasons].reverse().find((s) => s.tracked && s.obtainedCount > 0) ??
            [...json.view.seasons].reverse().find((s) => s.tracked) ??
            json.view.seasons[json.view.seasons.length - 1]!;
          setActiveSeason(preferred.seasonNumber);
        }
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

  const playbackIndexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (playbackIndexPollTimerRef.current) {
        clearTimeout(playbackIndexPollTimerRef.current);
        playbackIndexPollTimerRef.current = null;
      }
    };
  }, [mediaTarget]);

  const view = payload?.view ?? null;
  const startTargetedPlaybackIndex = useCallback(async () => {
    if (!view || !payload || payload.isDemo || isIndexingPlayback) return;
    if (playbackIndexPollTimerRef.current) {
      clearTimeout(playbackIndexPollTimerRef.current);
      playbackIndexPollTimerRef.current = null;
    }
    setIsIndexingPlayback(true);
    try {
      const res = await fetch(`/api/media/${view.tmdbId}/playback-index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaType: view.kind === "movie" ? "movie" : view.mediaType ?? "tv" }),
      });
      const data = ((await res.json().catch(() => ({}))) ?? {}) as { error?: string };
      if (!res.ok) {
        setIsIndexingPlayback(false);
        showToast(data.error ?? "无法启动播放索引补建");
        return;
      }
      showToast("正在补建播放索引…");
      const poll = async (): Promise<void> => {
        const status = (await fetch(`/api/media/${view.tmdbId}/playback-index`, { cache: "no-store" })
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null)) as {
          snapshot?: {
            status?: string;
            fatalError?: string | null;
            failures?: Array<{ title: string; reason: string }>;
          };
        } | null;
        if (status?.snapshot?.status === "completed" || status?.snapshot?.status === "failed") {
          playbackIndexPollTimerRef.current = null;
          setIsIndexingPlayback(false);
          const failure =
            status.snapshot.failures?.find((item) => item.title === view.title) ??
            status.snapshot.failures?.[0];
          if (failure) {
            showToast(failure.reason);
          } else if (status.snapshot.status === "failed" && status.snapshot.fatalError) {
            showToast(status.snapshot.fatalError);
          }
          reloadMediaSheet();
        } else if (status?.snapshot?.status === "running") {
          playbackIndexPollTimerRef.current = setTimeout(() => {
            void poll();
          }, 1800);
        } else {
          playbackIndexPollTimerRef.current = null;
          setIsIndexingPlayback(false);
        }
      };
      playbackIndexPollTimerRef.current = setTimeout(() => {
        void poll();
      }, 1200);
    } catch {
      setIsIndexingPlayback(false);
      showToast("网络异常，无法补建播放索引");
    }
  }, [isIndexingPlayback, payload, reloadMediaSheet, showToast, view]);
  const mediaType: "movie" | "tv" | "anime" = view
    ? view.kind === "movie"
      ? "movie"
      : (view.mediaType ?? "tv")
    : "movie";
  const isTracked = view
    ? view.kind === "movie"
      ? view.state !== "untracked"
      : view.aggregate !== "untracked" || view.seasons.some((s) => s.tracked)
    : false;
  const backdropUrl = view
    ? tmdbImageUrl(view.backdropPath ?? view.posterPath, "w1280")
    : null;

  const effectiveSubtitles = useMemo<MediaSheetSubtitle[]>(
    () => payload?.subtitles ?? [],
    [payload],
  );

  // Resolve primary playable item (movie or current/latest obtained episode; falls back to rewatch when all watched)
  const primaryPlay = useMemo(() => {
    if (!payload || !view) return null;
    if (view.kind === "movie") {
      const id = view.embyItemId;
      const token = id ? payload.playbackTokens[id] : undefined;
      if (!id || !token) return null;
      const prog = payload.progressByEpisode["1:1"];
      const posSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
      const durSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
      const canResume = Boolean(prog && !prog.played && isMeaningfulResumePosition(posSec, durSec));
      return {
        embyItemId: id,
        token,
        label: canResume ? "继续观看" : prog?.played ? "重新播放" : "立即播放",
        title: view.title,
        seasonNumber: 1,
        episodeNumber: 1,
        startSeconds: canResume ? posSec : 0,
      };
    }
    // For series: 1) in-progress episode, 2) first unwatched obtained episode, 3) fallback first obtained episode (rewatch)
    for (const s of [...view.seasons].reverse()) {
      for (const ep of s.episodes) {
        const epNum = episodeNumFromCode(ep.episodeCode);
        const prog = payload.progressByEpisode[`${s.seasonNumber}:${epNum}`];
        const posSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
        const durSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
        if (
          prog &&
          !prog.played &&
          isMeaningfulResumePosition(posSec, durSec) &&
          ep.embyItemId &&
          payload.playbackTokens[ep.embyItemId]
        ) {
          return {
            embyItemId: ep.embyItemId,
            token: payload.playbackTokens[ep.embyItemId]!,
            label: `继续观看 · 第 ${s.seasonNumber} 季第 ${epNum} 集`,
            title: `${view.title} S${s.seasonNumber}E${epNum}`,
            seasonNumber: s.seasonNumber,
            episodeNumber: epNum,
            startSeconds: posSec,
          };
        }
      }
    }
    for (const s of view.seasons) {
      for (const ep of s.episodes) {
        const epNum = episodeNumFromCode(ep.episodeCode);
        const prog = payload.progressByEpisode[`${s.seasonNumber}:${epNum}`];
        if (ep.obtained && !prog?.played && ep.embyItemId && payload.playbackTokens[ep.embyItemId]) {
          return {
            embyItemId: ep.embyItemId,
            token: payload.playbackTokens[ep.embyItemId]!,
            label: `播放 · 第 ${s.seasonNumber} 季第 ${epNum} 集`,
            title: `${view.title} S${s.seasonNumber}E${epNum}`,
            seasonNumber: s.seasonNumber,
            episodeNumber: epNum,
            startSeconds: 0,
          };
        }
      }
    }
    // All obtained episodes watched → fall back to S1E1 (first obtained playable episode) so primary Play button never vanishes!
    for (const s of view.seasons) {
      for (const ep of s.episodes) {
        const epNum = episodeNumFromCode(ep.episodeCode);
        if (ep.obtained && ep.embyItemId && payload.playbackTokens[ep.embyItemId]) {
          return {
            embyItemId: ep.embyItemId,
            token: payload.playbackTokens[ep.embyItemId]!,
            label: `重播 · 第 ${s.seasonNumber} 季第 ${epNum} 集`,
            title: `${view.title} S${s.seasonNumber}E${epNum}`,
            seasonNumber: s.seasonNumber,
            episodeNumber: epNum,
            startSeconds: 0,
          };
        }
      }
    }
    return null;
  }, [payload, view]);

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
      // Preserve sticky `played: true` and >=90% watched completion identically to server `/api/playback/progress`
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
          },
        },
      };
    });
  }, []);

  const launchPlayer = useCallback(
    (
      embyItemId: string,
      token: string,
      title: string,
      mode: "mpv" | "iina" | "infuse" | "potplayer" | "web" | "copy",
      meta?: { seasonNumber?: number; episodeNumber?: number; startSeconds?: number },
    ) => {
      const url = buildPlayUrl(embyItemId, token);
      const seasonNumber = meta?.seasonNumber ?? 1;
      const episodeNumber = meta?.episodeNumber ?? 1;
      const startSeconds = meta?.startSeconds ?? 0;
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
        setWebPlayItem({
          embyItemId,
          token,
          title,
          url,
          seasonNumber,
          episodeNumber,
          startSeconds,
        });
        setPlayMenuOpen(false);
        return;
      }
      if (mode === "copy") {
        navigator.clipboard?.writeText(url).then(
          () => {
            setCopied(true);
            showToast("已复制播放地址");
            setTimeout(() => setCopied(false), 1500);
          },
          () => showToast("当前环境不支持自动复制"),
        );
        return;
      }
      setPlayMenuOpen(false);
      if (mode === "iina") window.location.href = `iina://weblink?url=${encodeURIComponent(url)}`;
      else if (mode === "infuse") window.location.href = `infuse://x-callback-url/play?url=${encodeURIComponent(url)}`;
      else window.location.href = `potplayer://${url}`;
    },
    [effectiveSubtitles, payload?.progressByEpisode, showToast, view],
  );

  // Auto-play once per `mediaTarget` when opened via Hero Play (`autoPlay: true`)
  useEffect(() => {
    if (!mediaTarget?.autoPlay || loading || !payload || !view || !primaryPlay) return;
    if (view.tmdbId !== mediaTarget.tmdbId) return;
    if (autoPlayedTargetRef.current === mediaTarget) return;
    autoPlayedTargetRef.current = mediaTarget;
    launchPlayer(
      primaryPlay.embyItemId,
      primaryPlay.token,
      primaryPlay.title,
      desktopMpvReady ? "mpv" : "web",
      {
        seasonNumber: primaryPlay.seasonNumber,
        episodeNumber: primaryPlay.episodeNumber,
        startSeconds: primaryPlay.startSeconds,
      },
    );
  }, [desktopMpvReady, launchPlayer, loading, mediaTarget, payload, primaryPlay, view]);

  const acquireSeason = async (seasonNumber: number) => {
    if (!view || payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可直接一键获取");
      return;
    }
    setBusyAction(`season-${seasonNumber}`);
    try {
      const res = await requestSeasonAction({ tmdbId: view.tmdbId, seasonNumber, storageId });
      showToast(res.message);
      refreshActivity();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      setBusyAction(null);
    }
  };

  const acquireTitle = async () => {
    if (!view || payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可直接一键获取");
      return;
    }
    setBusyAction("title");
    try {
      const res =
        view.kind === "movie"
          ? await requestTrackingAction({
              candidateId: `tmdb_movie_${view.tmdbId}`,
              currentState: view.state === "untracked" || view.state === "missing" ? "can_request" : "already_tracked",
              ...(storageId ? { storageId } : {}),
            })
          : await requestSeriesAction({
              candidateId: `tmdb_tv_${view.tmdbId}`,
              storageId,
            });
      showToast(res.message);
      refreshActivity();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "发起获取失败");
    } finally {
      setBusyAction(null);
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

  const currentSeasonEpisodeCodes = useMemo(
    () => (currentSeasonObj ? currentSeasonObj.episodes.map((ep) => ep.episodeCode) : []),
    [currentSeasonObj],
  );

  // Reset selected upload episode target when switching seasons
  useEffect(() => {
    if (subTargetEpisode !== "auto" && !currentSeasonEpisodeCodes.includes(subTargetEpisode)) {
      setSubTargetEpisode("auto");
    }
  }, [currentSeasonEpisodeCodes, subTargetEpisode]);

  const applyReturnedSubtitles = useCallback((rows: LocalSubtitleClientItem[] | undefined) => {
    if (!Array.isArray(rows)) return;
    const next: Record<string, LocalSubtitleClientItem> = {};
    for (const item of rows) next[item.id] = item;
    setSubtitleDetailsById(next);
  }, []);

  const handleSubFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !view || subMutationBusyRef.current) return;
    if (payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可上传本地外挂字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("tmdbId", String(view.tmdbId));
      form.append("mediaType", mediaType);
      if (trackedSeasons.length > 0) {
        form.append("allowedSeasons", trackedSeasons.join(","));
      }
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          form.append("episodeCode", subTargetEpisode);
          const m = /^S(\d{1,3})E/i.exec(subTargetEpisode);
          if (m) form.append("seasonNumber", String(Number(m[1])));
          else if (currentSeasonObj) form.append("seasonNumber", String(currentSeasonObj.seasonNumber));
        } else if (currentSeasonObj) {
          form.append("seasonNumber", String(currentSeasonObj.seasonNumber));
        }
      }
      const res = await fetch("/api/subtitles", { method: "POST", body: form });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        landedCount?: number;
        deduplicatedCount?: number;
        skippedCount?: number;
        ambiguous?: Array<{ fileName: string; candidates: string[]; reason: string }>;
        unmatched?: Array<{ fileName: string; reason: string }>;
        subtitles?: LocalSubtitleClientItem[];
        error?: string;
      };
      applyReturnedSubtitles(data.subtitles);
      const uncertainCount = (data.ambiguous?.length ?? 0) + (data.unmatched?.length ?? 0);
      if (!res.ok || !data.ok) {
        const msg =
          view.kind === "tv" && uncertainCount > 0
            ? `${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : sanitizeSubtitleNotice(data.error ?? "字幕上传失败");
        setSubNotice({ kind: "error", text: msg });
        showToast(msg);
      } else {
        const dupNote = data.deduplicatedCount ? `（其中 ${data.deduplicatedCount} 份已存在）` : "";
        const otherSkipped = Math.max(0, (data.skippedCount ?? 0) - uncertainCount);
        const skipNote = otherSkipped > 0 ? `，跳过 ${otherSkipped} 个非本季文件` : "";
        const uncertainNote =
          view.kind === "tv" && uncertainCount > 0
            ? ` ${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : "";
        const msg = `已挂载 ${data.landedCount ?? 1} 份外挂字幕${dupNote}${skipNote}，播放器立即生效。${uncertainNote}`;
        setSubNotice({ kind: "ok", text: msg });
        showToast(
          uncertainCount > 0 && view.kind === "tv"
            ? `已挂载 ${data.landedCount ?? 1} 份字幕，${uncertainCount} 个文件需指定集数`
            : `已挂载 ${data.landedCount ?? 1} 份外挂字幕`,
        );
        reloadMediaSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，字幕上传失败" });
      showToast("网络异常，字幕上传失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubUploading(false);
    }
  };

  const handleOnlineSubSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!view) return;
    if (payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可在线搜字幕并一键挂载");
      return;
    }
    const q = subQuery.trim();
    if (!q) return;
    setSubNotice(null);
    setSubSearching(true);
    try {
      const qs = new URLSearchParams({
        q,
        tmdbId: String(view.tmdbId),
        mediaType,
      });
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          const m = /^S(\d{1,3})E(\d{1,4})/i.exec(subTargetEpisode);
          if (m) {
            qs.set("seasonNumber", String(Number(m[1])));
            qs.set("episodeNumber", String(Number(m[2])));
          }
        } else if (currentSeasonObj) {
          qs.set("seasonNumber", String(currentSeasonObj.seasonNumber));
        }
      }
      const res = await fetch(`/api/subtitles/assrt?${qs.toString()}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as {
        candidates?: AssrtCandidate[];
        error?: string;
      };
      if (!res.ok) {
        const rawErr = data.error ?? "在线搜字幕失败";
        const needsSettings = rawErr.includes("设置页") || rawErr.includes("均已关闭");
        setSubNotice({
          kind: "error",
          text: sanitizeSubtitleNotice(rawErr),
          showSettingsLink: needsSettings,
        });
        setSubCandidates(null);
      } else {
        setSubCandidates(data.candidates ?? []);
      }
    } catch {
      setSubNotice({ kind: "error", text: "暂时无法连接在线字幕搜索服务" });
    } finally {
      setSubSearching(false);
    }
  };

  const handleOnlineSubImport = async (cand: AssrtCandidate) => {
    if (!view || subMutationBusyRef.current) return;
    if (payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可一键挂载字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubImportingId(cand.id);
    try {
      const body: Record<string, unknown> = {
        candidateId: cand.id,
        ...(cand.source ? { source: cand.source } : {}),
        ...(cand.externalId ? { externalId: cand.externalId } : {}),
        ...(cand.title ? { filenameHint: cand.title } : {}),
        tmdbId: view.tmdbId,
        mediaType,
        ...(trackedSeasons.length > 0 ? { allowedSeasons: trackedSeasons } : {}),
      };
      if (view.kind === "tv") {
        if (subTargetEpisode !== "auto") {
          body["episodeCode"] = subTargetEpisode;
          const m = /^S(\d{1,3})E/i.exec(subTargetEpisode);
          if (m) body["seasonNumber"] = Number(m[1]);
          else if (currentSeasonObj) body["seasonNumber"] = currentSeasonObj.seasonNumber;
        } else if (currentSeasonObj) {
          body["seasonNumber"] = currentSeasonObj.seasonNumber;
        }
      }
      const res = await fetch("/api/subtitles/assrt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        landedCount?: number;
        skippedCount?: number;
        episodes?: string[];
        ambiguous?: Array<{ fileName: string; candidates: string[]; reason: string }>;
        unmatched?: Array<{ fileName: string; reason: string }>;
        subtitles?: LocalSubtitleClientItem[];
        warning?: string;
        error?: string;
      };
      applyReturnedSubtitles(data.subtitles);
      const uncertainCount = (data.ambiguous?.length ?? 0) + (data.unmatched?.length ?? 0);
      if (!res.ok || !data.ok) {
        const msg =
          view.kind === "tv" && uncertainCount > 0
            ? `${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : sanitizeSubtitleNotice(data.error ?? "挂载字幕失败");
        setSubNotice({ kind: "error", text: msg });
        showToast(msg);
      } else {
        const epCount = data.episodes?.length ?? 0;
        const epNote = view.kind === "tv" && epCount > 0 ? `，覆盖 ${epCount} 集` : "";
        const otherSkipped = Math.max(0, (data.skippedCount ?? 0) - uncertainCount);
        const skipNote = otherSkipped > 0 ? `，跳过 ${otherSkipped} 个未匹配文件` : "";
        const uncertainNote =
          view.kind === "tv" && uncertainCount > 0
            ? ` ${uncertainCount} 个文件无法确定是哪一集，已跳过；可在下拉中指定集数后重新导入。`
            : "";
        const warnNote = data.warning ? `（${sanitizeSubtitleNotice(data.warning)}）` : "";
        const msg = `已挂载 ${data.landedCount ?? 0} 份字幕${epNote}${skipNote}，播放器立即生效。${uncertainNote}${warnNote}`;
        setSubNotice({ kind: "ok", text: msg });
        showToast(`已挂载 ${data.landedCount ?? 0} 份字幕`);
        reloadMediaSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，挂载字幕失败" });
      showToast("网络异常，挂载字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubImportingId(null);
    }
  };

  const handleDeleteSubtitle = async (id: string) => {
    if (!view || subMutationBusyRef.current) return;
    if (payload?.isDemo) {
      showToast("演示站仅展示界面，自部署后可管理外挂字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubDeletingId(id);
    try {
      const res = await fetch(`/api/subtitles/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        const msg = sanitizeSubtitleNotice(data.error ?? "删除字幕失败");
        setSubNotice({ kind: "error", text: msg });
        showToast(msg);
      } else {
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
        showToast("已删除外挂字幕");
        reloadMediaSheet();
      }
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，删除字幕失败" });
      showToast("网络异常，删除字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubDeletingId(null);
    }
  };

  const handleSetDefaultSubtitle = async (sub: MediaSheetSubtitle) => {
    if (!view || subMutationBusyRef.current) return;
    const isPlayingScope = Boolean(
      webPlayItem &&
        (view.kind === "movie" ||
          (sub.seasonNumber === webPlayItem.seasonNumber &&
            episodeNumFromCode(sub.episodeCode) === webPlayItem.episodeNumber)),
    );
    if (payload?.isDemo) {
      if (isPlayingScope && sub.ext !== "sup") {
        setPreferredSubSelection((prev) => ({ id: sub.id, seq: (prev?.seq ?? 0) + 1 }));
      }
      showToast("演示站仅展示界面，自部署后可保存跨设备默认字幕");
      return;
    }
    subMutationBusyRef.current = true;
    setSubNotice(null);
    setSubSettingDefaultId(sub.id);
    try {
      const res = await fetch(`/api/subtitles/${encodeURIComponent(sub.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isDefault: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        id?: string;
        isDefault?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        const msg = sanitizeSubtitleNotice(data.error ?? "设置默认字幕失败");
        setSubNotice({ kind: "error", text: msg });
        showToast(msg);
        return;
      }
      const targetScope = normalizeSubtitleScopeKey(sub.seasonNumber, sub.episodeCode);
      const nextDefaultId = data.id ?? sub.id;
      const nextIsDefault = data.isDefault !== false;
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
      if (isPlayingScope && sub.ext !== "sup") {
        setPreferredSubSelection((prev) => ({ id: nextDefaultId, seq: (prev?.seq ?? 0) + 1 }));
      }
      showToast("已设为默认字幕（跨设备与播放器同步生效）");
    } catch {
      setSubNotice({ kind: "error", text: "网络异常，设置默认字幕失败" });
      showToast("网络异常，设置默认字幕失败");
    } finally {
      subMutationBusyRef.current = false;
      setSubSettingDefaultId(null);
    }
  };

  const handleConfirmUntrack = () => {
    if (!view) return;
    if (payload?.isDemo) {
      setUntrackConfirming(false);
      setUntrackDeleteFiles(false);
      showToast("演示站仅展示界面，自部署后可取消片库追踪");
      return;
    }
    const targetSeasonNumber =
      view.kind === "tv" && untrackScope === "season" && currentSeasonObj?.tracked
        ? currentSeasonObj.seasonNumber
        : undefined;
    const deleteDriveFiles = untrackDeleteFiles;
    setUntrackError(null);
    startUntrackTransition(async () => {
      const outcome = await runAction(
        () =>
          untrackTitleAction({
            tmdbId: view.tmdbId,
            storageId,
            mediaKind: view.kind === "movie" ? "movie" : "tv",
            ...(targetSeasonNumber !== undefined ? { seasonNumber: targetSeasonNumber } : {}),
            ...(deleteDriveFiles ? { deleteDriveFiles: true } : {}),
          }),
        (msg) => {
          setUntrackError(msg);
          setUntrackConfirming(false);
          setUntrackDeleteFiles(false);
          showToast(msg);
          router.refresh();
        },
      );
      if (!outcome.ok) return;
      const result = outcome.value;
      if (result.status === "untracked") {
        showToast(result.message);
        const hasPartialFailure = Boolean(
          result.fileCleanup?.drives.some(
            (d) => d.outcome !== "deleted" && d.outcome !== "skipped_no_directory",
          ),
        );
        if (targetSeasonNumber === undefined) {
          setWebPlayItem(null);
          setUntrackDeleteFiles(false);
          closeMediaSheet();
          router.refresh();
        } else {
          setUntrackConfirming(false);
          setUntrackDeleteFiles(false);
          if (hasPartialFailure) {
            setUntrackError(result.message);
          }
          reloadMediaSheet();
          router.refresh();
        }
        return;
      }
      setUntrackError(result.message);
      setUntrackConfirming(false);
      setUntrackDeleteFiles(false);
      showToast(result.message);
    });
  };

  const driveSummary = (() => {
    if (!view) return "—";
    if (view.kind === "movie") {
      const badges = view.driveBadges ?? [];
      if (badges.length === 0) return view.obtained ? "已在片库" : "待入库";
      return badges.map((b) => [b.label, b.quality].filter(Boolean).join(" · ")).join(" / ");
    }
    const labels = new Set<string>();
    for (const s of view.seasons) {
      for (const ep of s.episodes) {
        for (const b of ep.driveBadges ?? []) labels.add(b.label);
      }
    }
    return labels.size > 0 ? [...labels].join(" / ") : "尚未入库";
  })();

  const statusSummary = (() => {
    if (!view) return "—";
    if (view.kind === "movie") {
      if (view.acquiring) return "正在获取中";
      if (view.obtained) return "已入库 · 可直接播放";
      if (view.state === "reserved") return view.releaseDate ? `已预定 · ${view.releaseDate} 上映` : "已预定";
      return "尚未入库";
    }
    if (view.acquiring) return "正在获取新集";
    if (view.airing) return "追更中 · 自动检查新集";
    if (view.aggregate === "complete") return "已全部收齐";
    if (view.aggregate === "partial") return "部分已入库";
    return "尚未追踪";
  })();

  const handleCloseSheet = useCallback(() => {
    const shouldRefresh = playedDuringSessionRef.current;
    playedDuringSessionRef.current = false;
    setWebPlayItem(null);
    setUntrackConfirming(false);
    setUntrackDeleteFiles(false);
    closeMediaSheet();
    if (shouldRefresh) {
      router.refresh();
    }
  }, [closeMediaSheet, router]);

  const liveWebSubtitles = useMemo(() => {
    if (!webPlayItem || !view) return [];
    return matchSubtitlesForPlay(
      effectiveSubtitles,
      view.kind === "movie" ? "movie" : "tv",
      webPlayItem.seasonNumber,
      webPlayItem.episodeNumber,
    );
  }, [effectiveSubtitles, view, webPlayItem]);

  const seasonSubtitles = useMemo(() => {
    if (!view || view.kind === "movie" || !currentSeasonObj) return effectiveSubtitles;
    return effectiveSubtitles.filter((s) => s.seasonNumber === currentSeasonObj.seasonNumber);
  }, [currentSeasonObj, effectiveSubtitles, view]);

  const hasOtherSeasonSubtitles =
    view?.kind === "tv" && effectiveSubtitles.length > seasonSubtitles.length;
  const displayedSubtitlesPool =
    view?.kind === "tv" && subScopeFilter === "season"
      ? seasonSubtitles
      : effectiveSubtitles;
  const visibleSubtitles = showAllSubtitles
    ? displayedSubtitlesPool
    : displayedSubtitlesPool.slice(0, INITIAL_VISIBLE_SUBTITLES);
  const hiddenSubtitlesCount = Math.max(0, displayedSubtitlesPool.length - visibleSubtitles.length);
  const subMutating =
    subUploading || subImportingId !== null || subSettingDefaultId !== null || subDeletingId !== null;
  const hasObtainedMedia =
    view !== null &&
    (view.kind === "movie" ? view.obtained : view.seasons.some((s) => s.obtainedCount > 0));

  return (
    <Dialog open={mediaTarget !== null} onOpenChange={(open) => (!open ? handleCloseSheet() : undefined)}>
      <DialogContent data-testid="media-detail-sheet" className="flex flex-col p-0">
        <DialogTitle className="sr-only">{view?.title ?? "影片详情"}</DialogTitle>

        {loading ? (
          <div className="flex min-h-[340px] items-center justify-center gap-2 text-sm text-[var(--m2-ink-2)]">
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
          <div className="flex-1 overflow-y-auto">
            {/* Backdrop Banner — collapses cleanly when backdrop artwork is absent */}
            <div
              className={`relative bg-[var(--m2-paper-2)] ${
                backdropUrl ? "h-[200px] sm:h-[230px]" : "h-[84px] bg-gradient-to-b from-[var(--m2-paper-2)] to-[var(--m2-paper-1)]"
              }`}
            >
              {backdropUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={backdropUrl}
                  alt={view.title}
                  className="h-full w-full object-cover object-[center_24%]"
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

            <div className="p-5 sm:p-6">
              <p className="m2-tabular mb-2 flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--m2-ink-2)]">
                <span>{view.year}</span>
                <span className="text-[var(--m2-ink-3)]" aria-hidden="true">·</span>
                <span>{view.kind === "movie" ? "电影" : `共 ${view.seasons.length} 季`}</span>
                {(() => {
                  if (view.kind !== "movie") return null;
                  const movieProg = payload?.progressByEpisode["1:1"];
                  const liveLabel = movieProg
                    ? movieProg.played
                      ? "已看完"
                      : movieProg.progressPercent > 0
                        ? movieProg.remainingMinutes > 0
                          ? `已看 ${movieProg.progressPercent}% · 还剩 ${formatRemainingMinutes(movieProg.remainingMinutes)}`
                          : `已看 ${movieProg.progressPercent}%`
                        : view.progressLabel
                    : view.progressLabel;
                  if (!liveLabel) return null;
                  return (
                    <>
                      <span className="text-[var(--m2-ink-3)]" aria-hidden="true">·</span>
                      <span className="text-[var(--m2-accent-text)]">{liveLabel}</span>
                    </>
                  );
                })()}
              </p>

              <h2 className="m2-display mb-2 text-2xl font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
                {view.title}
              </h2>

              {view.overview ? (() => {
                const isLongOverview = view.overview.length > 140;
                return (
                  <div className="max-w-[60ch]">
                    <p
                      className={`m-0 text-[14px] leading-relaxed text-[var(--m2-ink-2)] ${
                        isLongOverview && !overviewExpanded ? "line-clamp-4" : ""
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

              {/* Compact 3-column human specs (single compact row on 390px mobile!) */}
              <div className="m2-tabular my-4 grid grid-cols-3 gap-2.5 border-y border-[var(--m2-rule-subtle)] py-3.5 sm:my-5 sm:gap-4 sm:py-4">
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-[var(--m2-ink-3)] sm:text-xs">所属网盘</div>
                  <div className="mt-1 truncate text-xs font-medium text-[var(--m2-ink)] sm:text-[13px]">{driveSummary}</div>
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-[var(--m2-ink-3)] sm:text-xs">字幕状态</div>
                  <div className="mt-1 truncate text-xs font-medium text-[var(--m2-ink)] sm:text-[13px]">
                    {effectiveSubtitles.length > 0 ? `外挂 ${effectiveSubtitles.length} 份` : "内嵌 / 可选"}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-[var(--m2-ink-3)] sm:text-xs">当前状态</div>
                  <div className="mt-1 truncate text-xs font-medium text-[var(--m2-ink)] sm:text-[13px]">{statusSummary}</div>
                </div>
              </div>

              {/* Inline Web Video Player powered by @videojs/react + assjs + WebVTT + real progress writeback */}
              {webPlayItem && view ? (() => {
                // Compute next obtained playable episode for Filmly-style 5s auto-advance on series
                let nextEp: { label: string; title: string; onPlay: () => void } | null = null;
                if (view.kind === "tv" && payload) {
                  const flatObtained: Array<{
                    seasonNumber: number;
                    episodeNumber: number;
                    embyItemId: string;
                    token: string;
                  }> = [];
                  for (const s of view.seasons) {
                    for (const ep of s.episodes) {
                      const epNum = episodeNumFromCode(ep.episodeCode);
                      const tok = ep.embyItemId ? payload.playbackTokens[ep.embyItemId] : undefined;
                      if (ep.obtained && ep.embyItemId && tok) {
                        flatObtained.push({
                          seasonNumber: s.seasonNumber,
                          episodeNumber: epNum,
                          embyItemId: ep.embyItemId,
                          token: tok,
                        });
                      }
                    }
                  }
                  const curIdx = flatObtained.findIndex(
                    (x) =>
                      x.seasonNumber === webPlayItem.seasonNumber &&
                      x.episodeNumber === webPlayItem.episodeNumber,
                  );
                  const nxt = curIdx >= 0 ? flatObtained[curIdx + 1] : undefined;
                  if (nxt) {
                    const nxtProg = payload.progressByEpisode[`${nxt.seasonNumber}:${nxt.episodeNumber}`];
                    const nxtPos = nxtProg ? Math.floor(nxtProg.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
                    const nxtDur = nxtProg ? nxtProg.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
                    const nxtStart =
                      nxtProg && !nxtProg.played && isMeaningfulResumePosition(nxtPos, nxtDur) ? nxtPos : 0;
                    nextEp = {
                      label: `第 ${nxt.seasonNumber} 季第 ${nxt.episodeNumber} 集`,
                      title: `${view.title} S${nxt.seasonNumber}E${nxt.episodeNumber}`,
                      onPlay: () =>
                        launchPlayer(
                          nxt.embyItemId,
                          nxt.token,
                          `${view.title} S${nxt.seasonNumber}E${nxt.episodeNumber}`,
                          "web",
                          {
                            seasonNumber: nxt.seasonNumber,
                            episodeNumber: nxt.episodeNumber,
                            startSeconds: nxtStart,
                          },
                        ),
                    };
                  }
                }
                return (
                  <CinemaWebPlayer
                    url={webPlayItem.url}
                    title={webPlayItem.title}
                    tmdbId={view.tmdbId}
                    mediaType={mediaType}
                    seasonNumber={webPlayItem.seasonNumber}
                    episodeNumber={webPlayItem.episodeNumber}
                    startSeconds={webPlayItem.startSeconds}
                    subtitles={liveWebSubtitles}
                    preferredSubSelection={preferredSubSelection}
                    isDemo={Boolean(payload?.isDemo)}
                    desktopMpvReady={desktopMpvReady}
                    nextEpisode={nextEp}
                    onClose={() => setWebPlayItem(null)}
                    onHandoff={(mode, liveSeconds) => {
                      launchPlayer(webPlayItem.embyItemId, webPlayItem.token, webPlayItem.title, mode, {
                        seasonNumber: webPlayItem.seasonNumber,
                        episodeNumber: webPlayItem.episodeNumber,
                        startSeconds: liveSeconds,
                      });
                    }}
                    onProgressSynced={handleWebProgressSynced}
                    onToast={showToast}
                  />
                );
              })() : null}

              {/* Primary Action Row (collision-aware Radix Popover + full-width primary CTA on 390px mobile so episode labels never clip) */}
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
                {primaryPlay ? (
                  <Popover.Root open={playMenuOpen} onOpenChange={setPlayMenuOpen}>
                    <Popover.Trigger asChild>
                      <Button variant="primary" className="w-full justify-center sm:w-auto">
                        <Play size={14} className="shrink-0" fill="currentColor" aria-hidden="true" />
                        <span>{primaryPlay.label}</span>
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
                        {desktopMpvReady ? (
                          <button
                            type="button"
                            onClick={() =>
                              launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "mpv", {
                                seasonNumber: primaryPlay.seasonNumber,
                                episodeNumber: primaryPlay.episodeNumber,
                                startSeconds: primaryPlay.startSeconds,
                              })
                            }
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
                        <button
                          type="button"
                          onClick={() => launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "iina")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          用 IINA 打开
                        </button>
                        <button
                          type="button"
                          onClick={() => launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "infuse")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          用 Infuse 打开
                        </button>
                        <button
                          type="button"
                          onClick={() => launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "potplayer")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          用 PotPlayer 打开
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "web", {
                              seasonNumber: primaryPlay.seasonNumber,
                              episodeNumber: primaryPlay.episodeNumber,
                              startSeconds: primaryPlay.startSeconds,
                            })
                          }
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)]"
                        >
                          <Play size={13} aria-hidden="true" />
                          在网页中播放
                        </button>
                        <button
                          type="button"
                          onClick={() => launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "copy")}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-[13px] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                        >
                          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                          {copied ? "已复制地址" : "复制播放地址"}
                        </button>
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>
                ) : !hasObtainedMedia ? (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    disabled={busyAction === "title" || view.acquiring}
                    onClick={() => void acquireTitle()}
                  >
                    {view.acquiring
                      ? "正在获取中…"
                      : view.kind === "tv" && view.aggregate !== "untracked"
                        ? "立即补齐剧集"
                        : "一键获取"}
                  </Button>
                ) : payload?.isDemo ? (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    onClick={() =>
                      showToast("演示站不连接真实网盘，自部署后可一键呼起 IINA / Infuse / 网页播放")
                    }
                  >
                    <Play size={14} fill="currentColor" aria-hidden="true" />
                    演示模式暂不可直播
                  </Button>
                ) : payload?.virtualEmbyEnabled && payload.playbackIndex.repairable ? (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    disabled={isIndexingPlayback}
                    onClick={() => void startTargetedPlaybackIndex()}
                  >
                    {isIndexingPlayback ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
                    <span>
                      {isIndexingPlayback
                        ? "正在补建…"
                        : `补建播放索引${payload.playbackIndex.unindexedEpisodes > 0 ? `（${payload.playbackIndex.unindexedEpisodes} 集）` : ""}`}
                    </span>
                  </Button>
                ) : payload?.virtualEmbyEnabled ? (
                  <Button variant="secondary" className="w-full justify-center sm:w-auto" disabled>
                    暂无可播放文件
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    className="w-full justify-center sm:w-auto"
                    onClick={() => {
                      handleCloseSheet();
                      const qs = new URLSearchParams({ tab: "playback" });
                      if (storageId) qs.set("w", storageId);
                      router.push(`/settings?${qs.toString()}#virtual-emby`);
                    }}
                  >
                    去开启播放直连
                  </Button>
                )}

                <Button
                  variant="secondary"
                  className="w-full justify-center sm:w-auto"
                  onClick={() => {
                    const ask = `帮我处理《${view.title}》：检查画质版本、补齐中英字幕或找更好的清晰片源`;
                    closeMediaSheet();
                    const qs = new URLSearchParams({ ask });
                    if (storageId) qs.set("w", storageId);
                    router.push(`/cue?${qs.toString()}`);
                  }}
                >
                  <Sparkles size={14} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">换源 / 字幕</span>
                </Button>
              </div>
              {!primaryPlay &&
              hasObtainedMedia &&
              !payload?.isDemo &&
              payload?.virtualEmbyEnabled &&
              !payload.playbackIndex.repairable ? (
                <p className="mt-2 mb-0 text-xs leading-relaxed text-[var(--m2-ink-3)]">
                  文件可能已从网盘移除，可「立即补齐」重新获取
                </p>
              ) : null}

              {/* Multi-Season & Multi-Episode Scrollable List */}
              {view.kind === "tv" && currentSeasonObj ? (
                <div className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-5">
                  <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                    <div
                      className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-[3px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                      role="group"
                      aria-label="切换季数"
                    >
                      {view.seasons.map((s) => (
                        <button
                          key={s.seasonNumber}
                          type="button"
                          aria-pressed={s.seasonNumber === currentSeasonObj.seasonNumber}
                          onClick={() => setActiveSeason(s.seasonNumber)}
                          className={`m2-tabular h-[30px] shrink-0 cursor-pointer whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 ${
                            s.seasonNumber === currentSeasonObj.seasonNumber
                              ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                              : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          第 {s.seasonNumber} 季
                        </button>
                      ))}
                    </div>

                    <div className="m2-tabular flex items-center gap-3 text-xs text-[var(--m2-ink-2)]">
                      <span>
                        已入库 {currentSeasonObj.obtainedCount} / 已播 {Math.min(currentSeasonObj.latestAiredEpisode, currentSeasonObj.totalEpisodes)} / 共 {currentSeasonObj.totalEpisodes} 集
                      </span>
                      {!currentSeasonObj.tracked || currentSeasonObj.missingAiredCount > 0 ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busyAction === `season-${currentSeasonObj.seasonNumber}` || view.acquiring}
                          onClick={() => void acquireSeason(currentSeasonObj.seasonNumber)}
                        >
                          {currentSeasonObj.tracked ? "补齐缺集" : `获取第 ${currentSeasonObj.seasonNumber} 季`}
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {primaryPlay &&
                  payload?.virtualEmbyEnabled &&
                  payload.playbackIndex.unindexedEpisodes > 0 &&
                  payload.playbackIndex.repairable ? (
                    <p className="m2-tabular mb-3 mt-0 flex flex-wrap items-center gap-1.5 text-xs text-[var(--m2-ink-2)]">
                      <span>有 {payload.playbackIndex.unindexedEpisodes} 集缺少播放索引</span>
                      <span className="text-[var(--m2-ink-3)]" aria-hidden="true">
                        ·
                      </span>
                      <button
                        type="button"
                        disabled={isIndexingPlayback}
                        onClick={() => void startTargetedPlaybackIndex()}
                        className="cursor-pointer border-0 bg-transparent p-0 font-medium text-[var(--m2-accent-text)] hover:underline disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {isIndexingPlayback ? "正在补建…" : "补建"}
                      </button>
                    </p>
                  ) : null}

                  <div className="overflow-hidden rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]">
                    {currentSeasonObj.episodes.map((ep) => {
                      const epNum = episodeNumFromCode(ep.episodeCode);
                      const prog = payload?.progressByEpisode[`${currentSeasonObj.seasonNumber}:${epNum}`];
                      const token = ep.embyItemId ? payload?.playbackTokens[ep.embyItemId] : undefined;
                      const isUnaired = ep.airStatus === "unaired";
                      const epPosSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
                      const epDurSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
                      const epCanResume = Boolean(
                        prog && !prog.played && isMeaningfulResumePosition(epPosSec, epDurSec),
                      );
                      const isWatching = Boolean(ep.obtained && epCanResume);
                      const isWatched = Boolean(ep.obtained && prog?.played);
                      const driveText = ep.driveBadges?.[0]?.label;

                      return (
                        <div
                          key={ep.episodeCode}
                          className={`grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-4 py-3 last:border-b-0 ${
                            isUnaired ? "opacity-55" : ""
                          }`}
                        >
                          <span className="m2-tabular text-center text-xs font-semibold text-[var(--m2-ink-3)]">
                            E{String(epNum).padStart(2, "0")}
                          </span>

                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">
                              第 {epNum} 集
                            </div>
                            <div className="m2-tabular mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[var(--m2-ink-3)]">
                              {isWatched ? (
                                <span className="text-[var(--m2-accent-text)]">已看完</span>
                              ) : isWatching && prog ? (
                                <>
                                  <span className="text-[var(--m2-accent-text)]">
                                    {prog.remainingMinutes > 0 ? `还剩 ${formatRemainingMinutes(prog.remainingMinutes)}` : `已看 ${prog.progressPercent}%`}
                                  </span>
                                  <span className="inline-block h-[3px] w-16 overflow-hidden rounded-full bg-[var(--m2-paper-3)]">
                                    <span className="block h-full bg-[var(--m2-accent)]" style={{ width: `${prog.progressPercent}%` }} />
                                  </span>
                                </>
                              ) : ep.obtained ? (
                                <span>已入库{driveText ? ` · ${driveText}` : ""}</span>
                              ) : isUnaired ? (
                                <span>未播出</span>
                              ) : (
                                <span className="text-[var(--m2-warn)]">已播未入库</span>
                              )}
                            </div>
                          </div>

                          {ep.obtained && ep.embyItemId && token ? (
                            <div className="flex items-center gap-1.5">
                              <Button
                                variant={isWatching ? "primary" : "ghost"}
                                size="sm"
                                onClick={() =>
                                  launchPlayer(
                                    ep.embyItemId!,
                                    token,
                                    `${view.title} S${currentSeasonObj.seasonNumber}E${epNum}`,
                                    desktopMpvReady ? "mpv" : "web",
                                    {
                                      seasonNumber: currentSeasonObj.seasonNumber,
                                      episodeNumber: epNum,
                                      startSeconds: epCanResume ? epPosSec : 0,
                                    },
                                  )
                                }
                              >
                                {isWatched ? "✓ 重播" : isWatching ? "继续播放" : "播放"}
                              </Button>
                            </div>
                          ) : ep.obtained ? (
                            <span className="text-xs font-medium text-[var(--m2-ok)]">已入库</span>
                          ) : !isUnaired ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busyAction === `season-${currentSeasonObj.seasonNumber}` || view.acquiring}
                              onClick={() => void acquireSeason(currentSeasonObj.seasonNumber)}
                            >
                              立即获取
                            </Button>
                          ) : (
                            <span className="text-xs text-[var(--m2-ink-3)]">排期中</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Native Mediary 2.0 External Subtitles Management Section */}
              {isTracked ? (
                <section
                  data-testid="sheet-subtitles-section"
                  aria-label="外挂字幕管理"
                  className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-5"
                >
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Subtitles size={15} className="text-[var(--m2-ink-2)]" aria-hidden="true" />
                      <h3 className="m-0 text-sm font-semibold tracking-[-0.01em] text-[var(--m2-ink)]">
                        外挂字幕
                      </h3>
                      <span className="m2-badge m2-tabular">
                        {effectiveSubtitles.length > 0 ? `已挂 ${effectiveSubtitles.length} 份` : "未挂载"}
                      </span>
                    </div>

                    {view.kind === "tv" && currentSeasonObj && hasOtherSeasonSubtitles ? (
                      <div
                        className="flex items-center gap-1 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-[2px]"
                        role="group"
                        aria-label="筛选字幕范围"
                      >
                        <button
                          type="button"
                          aria-pressed={subScopeFilter === "season"}
                          onClick={() => {
                            setSubScopeFilter("season");
                            setShowAllSubtitles(false);
                          }}
                          className={`m2-tabular h-[26px] cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color] duration-150 ${
                            subScopeFilter === "season"
                              ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                              : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          第 {currentSeasonObj.seasonNumber} 季 ({seasonSubtitles.length})
                        </button>
                        <button
                          type="button"
                          aria-pressed={subScopeFilter === "all"}
                          onClick={() => {
                            setSubScopeFilter("all");
                            setShowAllSubtitles(false);
                          }}
                          className={`m2-tabular h-[26px] cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color] duration-150 ${
                            subScopeFilter === "all"
                              ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                              : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                          }`}
                        >
                          全部 ({effectiveSubtitles.length})
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* Single-layer External Subtitles Container (controls + candidates + mounted list) */}
                  <div className="divide-y divide-[var(--m2-rule-subtle)] overflow-hidden rounded-[14px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]">
                    <div className="space-y-2.5 p-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {view.kind === "tv" && currentSeasonEpisodeCodes.length > 0 ? (
                          <select
                            aria-label="字幕目标集数"
                            value={subTargetEpisode}
                            onChange={(e) => setSubTargetEpisode(e.target.value)}
                            disabled={subMutating}
                            className="m2-select min-h-9 w-auto min-w-[160px] flex-1 py-1.5 text-xs sm:max-w-[260px]"
                          >
                            <option value="auto">
                              第 {currentSeasonObj?.seasonNumber ?? 1} 季 · 按文件名自动匹配
                            </option>
                            {currentSeasonEpisodeCodes.map((code) => (
                              <option key={code} value={code}>
                                仅绑定到 {code}
                              </option>
                            ))}
                          </select>
                        ) : null}

                        <input
                          ref={subFileInputRef}
                          type="file"
                          accept=".srt,.ass,.ssa,.vtt,.sup,.zip"
                          onChange={(e) => void handleSubFileChange(e)}
                          hidden
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={subMutating}
                          onClick={() => {
                            if (payload?.isDemo) {
                              showToast("演示站仅展示界面，自部署后可上传本地外挂字幕");
                              return;
                            }
                            subFileInputRef.current?.click();
                          }}
                        >
                          <Upload size={13} aria-hidden="true" />
                          {subUploading ? "上传处理中…" : "上传本地字幕"}
                        </Button>
                      </div>

                      <form onSubmit={(e) => void handleOnlineSubSearch(e)} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={subQuery}
                          onChange={(e) => setSubQuery(e.target.value)}
                          placeholder="输入片名或英文原名在线搜字幕…"
                          aria-label="在线搜字幕"
                          className="m2-input min-h-9 flex-1 py-1.5 text-xs"
                        />
                        <Button
                          type="submit"
                          variant="secondary"
                          size="sm"
                          disabled={subSearching || subMutating || !subQuery.trim()}
                        >
                          {subSearching ? (
                            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                          ) : (
                            <Search size={13} aria-hidden="true" />
                          )}
                          {subSearching ? "搜索中…" : "在线搜字幕"}
                        </Button>
                      </form>

                      {subNotice ? (
                        <div
                          role="status"
                          className={`flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-xs ${
                            subNotice.kind === "ok"
                              ? "bg-[var(--m2-ok-soft)] text-[var(--m2-accent-text)]"
                              : "bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]"
                          }`}
                        >
                          <span>{subNotice.text}</span>
                          {subNotice.showSettingsLink ? (
                            <Link
                              href={storageId ? `/settings?tab=services&w=${encodeURIComponent(storageId)}` : "/settings?tab=services"}
                              onClick={closeMediaSheet}
                              className="font-medium underline underline-offset-2"
                            >
                              前往设置开启
                            </Link>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    {subCandidates !== null ? (
                      <div className="px-3.5 py-3">
                        <div className="flex items-center justify-between text-xs text-[var(--m2-ink-2)]">
                          <span className="m2-tabular">
                            {subCandidates.length > 0
                              ? `找到 ${subCandidates.length} 个在线字幕候选`
                              : "未找到匹配的在线字幕，试试换英文原名或精简关键词"}
                          </span>
                          <button
                            type="button"
                            onClick={() => setSubCandidates(null)}
                            className="cursor-pointer text-[11px] text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                          >
                            收起结果
                          </button>
                        </div>

                        {subCandidates.length > 0 ? (
                          <div className="mt-2.5 max-h-[220px] divide-y divide-[var(--m2-rule-subtle)] overflow-y-auto border-t border-[var(--m2-rule-subtle)]">
                            {subCandidates.map((cand) => (
                              <div
                                key={`${cand.source ?? "online"}-${cand.id}-${cand.externalId ?? ""}`}
                                className="flex items-center justify-between gap-3 py-2.5 last:pb-0"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-xs font-medium text-[var(--m2-ink)]" title={cand.title}>
                                    {cand.title}
                                  </div>
                                  <div className="m2-tabular mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--m2-ink-3)]">
                                    {cand.source ? (
                                      <span className="rounded-full bg-[var(--m2-paper-2)] px-2 py-0.5 text-[10px] text-[var(--m2-ink-2)]">
                                        {formatSubtitleSource(cand.source)}
                                      </span>
                                    ) : null}
                                    {cand.lang ? <span>{cand.lang}</span> : null}
                                    {cand.voteScore !== undefined ? <span>★ {cand.voteScore}</span> : null}
                                    {cand.releaseSite ? <span className="truncate">{cand.releaseSite}</span> : null}
                                    {cand.uploadTime ? <span>{cand.uploadTime.slice(0, 10)}</span> : null}
                                  </div>
                                </div>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  className="h-8 shrink-0 px-3 text-xs"
                                  disabled={subMutating}
                                  onClick={() => void handleOnlineSubImport(cand)}
                                >
                                  {subImportingId === cand.id ? "挂载中…" : "一键挂载"}
                                </Button>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Mounted Subtitles List */}
                    {visibleSubtitles.length > 0 ? (
                      <div className="divide-y divide-[var(--m2-rule-subtle)]">
                        {visibleSubtitles.map((sub) => {
                          const detail = subtitleDetailsById[sub.id];
                          const fallbackStem = sub.displayTitle.replace(/\s*\([A-Z0-9]+\).*$/, "").trim() || "subtitle";
                          const fileName = detail?.fileName ?? `${fallbackStem}.${sub.ext}`;
                          const sizeText = detail ? formatBytesCompact(detail.sizeBytes) : "";
                          const sourceLabel =
                            sub.source === "drive"
                              ? "网盘随片"
                              : detail
                                ? formatSubtitleSource(detail.source)
                                : "外挂字幕";
                          const langLabel = formatSubtitleLang(sub.language);
                          const isPlayingScope = Boolean(
                            webPlayItem &&
                              (view.kind === "movie" ||
                                (sub.seasonNumber === webPlayItem.seasonNumber &&
                                  episodeNumFromCode(sub.episodeCode) === webPlayItem.episodeNumber)),
                          );

                          return (
                            <div
                              key={sub.id}
                              className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  {view.kind === "tv" ? (
                                    <span className="m2-tabular shrink-0 rounded-md bg-[var(--m2-paper-2)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--m2-ink-2)]">
                                      {sub.episodeCode}
                                    </span>
                                  ) : null}
                                  <span
                                    className="truncate text-[13px] font-medium text-[var(--m2-ink)]"
                                    title={fileName}
                                  >
                                    {detail?.fileName ?? sub.displayTitle}
                                  </span>
                                  {sub.isDefault ? (
                                    <span className="m2-badge m2-badge-ok shrink-0 py-0.5 text-[10px]">默认</span>
                                  ) : null}
                                </div>
                                <div className="m2-tabular mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--m2-ink-3)]">
                                  <span>{langLabel}</span>
                                  <span aria-hidden="true">·</span>
                                  <span className="uppercase">.{sub.ext}</span>
                                  <span aria-hidden="true">·</span>
                                  <span>{sourceLabel}</span>
                                  {sizeText ? (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>{sizeText}</span>
                                    </>
                                  ) : null}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-1">
                                {!sub.isDefault ? (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 px-2.5 text-[11px]"
                                    disabled={subMutating}
                                    title={
                                      sub.ext === "sup"
                                        ? "图形字幕仅桌面与外部播放器支持，点击设为默认"
                                        : isPlayingScope
                                          ? "切换为当前播放字幕并设为默认"
                                          : "设为默认字幕"
                                    }
                                    onClick={() => void handleSetDefaultSubtitle(sub)}
                                  >
                                    {subSettingDefaultId === sub.id
                                      ? "保存中…"
                                      : isPlayingScope && sub.ext !== "sup"
                                        ? "切换"
                                        : "设默认"}
                                  </Button>
                                ) : null}

                                {payload?.isDemo ? (
                                  <button
                                    type="button"
                                    aria-label={`下载字幕 ${fileName}`}
                                    title="下载字幕"
                                    onClick={() => showToast("演示站仅展示界面，自部署后可下载外挂字幕")}
                                    className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                                  >
                                    <Download size={13} aria-hidden="true" />
                                  </button>
                                ) : (
                                  <a
                                    href={`/api/subtitles/${encodeURIComponent(sub.id)}`}
                                    download={fileName}
                                    aria-label={`下载字幕 ${fileName}`}
                                    title="下载字幕"
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                                  >
                                    <Download size={13} aria-hidden="true" />
                                  </a>
                                )}

                                {sub.deletable ? <button
                                  type="button"
                                  aria-label={`删除字幕 ${fileName}`}
                                  title="删除字幕"
                                  disabled={subMutating}
                                  onClick={() => void handleDeleteSubtitle(sub.id)}
                                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)] disabled:cursor-not-allowed disabled:opacity-45"
                                >
                                  {subDeletingId === sub.id ? (
                                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Trash2 size={13} aria-hidden="true" />
                                  )}
                                </button> : <span className="rounded bg-[var(--m2-paper-2)] px-1.5 py-1 text-[10px] text-[var(--m2-ink-3)]">网盘</span>}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="m-0 px-3.5 py-3 text-xs text-[var(--m2-ink-3)]">
                        {view.kind === "tv" && currentSeasonObj && subScopeFilter === "season" && hasOtherSeasonSubtitles
                          ? `第 ${currentSeasonObj.seasonNumber} 季暂无外挂字幕（其他季共有 ${effectiveSubtitles.length} 份，可切换到「全部」查看）。`
                          : "暂无外挂字幕。可上传本地 .srt / .ass / .vtt / .sup / .zip，或在上方直接在线搜字幕挂载。"}
                      </p>
                    )}
                  </div>

                  {hiddenSubtitlesCount > 0 ? (
                    <div className="mt-2.5 flex justify-center">
                      <Button variant="ghost" size="sm" onClick={() => setShowAllSubtitles(true)}>
                        展开其余 {hiddenSubtitlesCount} 份字幕
                      </Button>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {/* Quiet Two-Step Untrack Management Footer */}
              {isTracked ? (
                <div className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-4">
                  {untrackConfirming ? (
                    <div className="space-y-3 rounded-[14px] bg-[var(--m2-danger-soft)]/55 p-4">
                      <div>
                        <p className="m-0 text-[13px] font-semibold text-[var(--m2-ink)]">
                          确认从片库取消追踪《{view.title}》？
                        </p>
                        <p
                          id="sheet-untrack-desc"
                          className="mt-1 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]"
                        >
                          {untrackDeleteFiles
                            ? "将删除本片在各网盘中的影片文件夹（含字幕），大多数网盘可在回收站中恢复"
                            : "仅移除巡影片库中的追踪记录，网盘里的视频文件会安全保留（后续重新获取可快速恢复）。"}
                        </p>
                      </div>

                      <label className="flex cursor-pointer items-start gap-2 text-xs leading-relaxed text-[var(--m2-ink)] select-none">
                        <input
                          type="checkbox"
                          checked={untrackDeleteFiles}
                          disabled={untracking}
                          aria-describedby="sheet-untrack-desc"
                          onChange={(e) => setUntrackDeleteFiles(e.target.checked)}
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--m2-danger)] disabled:cursor-not-allowed"
                        />
                        <span>同时从网盘删除已入库的影片文件（移入网盘回收站）</span>
                      </label>

                      {view.kind === "tv" && trackedSeasons.length > 1 && currentSeasonObj?.tracked ? (
                        <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="取消追踪范围">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={untrackScope === "title"}
                            onClick={() => setUntrackScope("title")}
                            className={`h-8 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors ${
                              untrackScope === "title"
                                ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                                : "border-[var(--m2-rule-subtle)] bg-transparent text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                            }`}
                          >
                            整部作品（共 {trackedSeasons.length} 季）
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={untrackScope === "season"}
                            onClick={() => setUntrackScope("season")}
                            className={`h-8 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors ${
                              untrackScope === "season"
                                ? "border-[var(--m2-rule-strong)] bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                                : "border-[var(--m2-rule-subtle)] bg-transparent text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                            }`}
                          >
                            仅第 {currentSeasonObj.seasonNumber} 季
                          </button>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={untracking}
                          onClick={handleConfirmUntrack}
                        >
                          {untracking ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : null}
                          {untracking
                            ? untrackDeleteFiles
                              ? "正在取消追踪并删除网盘文件…"
                              : "确认取消追踪"
                            : untrackDeleteFiles
                              ? "取消追踪并删除文件"
                              : "确认取消追踪"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={untracking}
                          onClick={() => {
                            setUntrackConfirming(false);
                            setUntrackDeleteFiles(false);
                          }}
                        >
                          暂不取消
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-[var(--m2-ink-3)]">
                        {untrackError ?? "移除追踪不会删除网盘内的已有视频文件"}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="sheet-untrack-trigger"
                        disabled={untracking}
                        onClick={() => {
                          setUntrackError(null);
                          setUntrackScope("title");
                          setUntrackDeleteFiles(false);
                          setUntrackConfirming(true);
                        }}
                        className="text-[var(--m2-ink-3)] hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)]"
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        取消追踪
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
