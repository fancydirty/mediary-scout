"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import { Check, Copy, ExternalLink, Film, Loader2, MonitorPlay, Play, RefreshCw, Sparkles, X } from "lucide-react";
import {
  PLAYBACK_TICKS_PER_SECOND,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";
import { showHref } from "@media-track/workflow/scope";
import type { MediaSheetResponse, MediaSheetSubtitle } from "../app/api/media/[tmdbId]/route";
import { requestSeasonAction, requestSeriesAction, requestTrackingAction } from "../app/actions";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { useCinemaOverlay } from "./cinema-overlay-context";
import type { CinemaWebPlayerSyncInfo } from "./cinema-web-player";

const CinemaWebPlayer = dynamic(
  () => import("./cinema-web-player").then((m) => m.CinemaWebPlayer),
  { ssr: false },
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
  subtitles: MediaSheetSubtitle[];
}

export function MediaDetailSheet({ storageId }: { storageId?: string | undefined }) {
  const router = useRouter();
  const { mediaTarget, closeMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const [loading, setLoading] = useState(false);
  const [payload, setPayload] = useState<MediaSheetResponse | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeSeason, setActiveSeason] = useState<number>(1);
  const [playMenuOpen, setPlayMenuOpen] = useState(false);
  const [webPlayItem, setWebPlayItem] = useState<ActivePlayTarget | null>(null);
  const [isDesktopEnv, setIsDesktopEnv] = useState(false);
  const [desktopMpvReady, setDesktopMpvReady] = useState(false);
  const [desktopMpvHint, setDesktopMpvHint] = useState<string>("macOS: brew install mpv · Windows: winget install shinchiro.mpv");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const playedDuringSessionRef = useRef(false);
  const reloadAbortRef = useRef<AbortController | null>(null);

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
        }
      })
      .catch(() => undefined);
  }, [mediaTarget, storageId]);

  useEffect(() => {
    return () => {
      reloadAbortRef.current?.abort();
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
      return;
    }
    let alive = true;
    setLoading(true);
    setErrorText(null);
    setPayload(null);
    setPlayMenuOpen(false);
    setWebPlayItem(null);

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
        if (json.view.kind === "tv" && json.view.seasons.length > 0) {
          // Prefer the latest tracked or airing season so user sees active episodes immediately
          const preferred =
            [...json.view.seasons].reverse().find((s) => s.tracked && s.obtainedCount > 0) ??
            [...json.view.seasons].reverse().find((s) => s.tracked) ??
            json.view.seasons[json.view.seasons.length - 1]!;
          setActiveSeason(preferred.seasonNumber);
        }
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
  }, [mediaTarget, storageId]);

  const view = payload?.view ?? null;
  const backdropUrl = view
    ? tmdbImageUrl(view.backdropPath ?? view.posterPath, "w1280")
    : null;

  // Resolve primary playable item (movie or current/latest obtained episode; falls back to rewatch when all watched)
  const primaryPlay = (() => {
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
  })();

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

  const launchPlayer = (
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
      ? matchSubtitlesForPlay(payload?.subtitles, view.kind === "movie" ? "movie" : "tv", seasonNumber, episodeNumber)
      : [];

    if (mode === "mpv") {
      const bridge = getDesktopBridge();
      setPlayMenuOpen(false);
      if (!bridge?.playWithMpv || !view) {
        showToast("当前不在桌面端，请选用 IINA / Infuse / PotPlayer 或网页播放");
        return;
      }
      const mediaType: "movie" | "tv" | "anime" = view.kind === "movie" ? "movie" : (view.mediaType ?? "tv");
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
          mediaType,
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
        subtitles: matchedSubs,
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
  };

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

  const currentSeasonObj =
    view?.kind === "tv"
      ? view.seasons.find((s) => s.seasonNumber === activeSeason) ?? view.seasons[0] ?? null
      : null;

  const handleCloseSheet = useCallback(() => {
    const shouldRefresh = playedDuringSessionRef.current;
    playedDuringSessionRef.current = false;
    setWebPlayItem(null);
    closeMediaSheet();
    if (shouldRefresh) {
      router.refresh();
    }
  }, [closeMediaSheet, router]);

  return (
    <Dialog open={mediaTarget !== null} onOpenChange={(open) => (!open ? handleCloseSheet() : undefined)}>
      <DialogContent className="flex flex-col p-0">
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
                          ? `已看 ${movieProg.progressPercent}% · 还剩 ${movieProg.remainingMinutes} 分钟`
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

              {view.overview ? (
                <p className="m-0 max-w-[60ch] text-[14px] leading-relaxed text-[var(--m2-ink-2)]">
                  {view.overview}
                </p>
              ) : null}

              {/* Compact 3-column human specs (single compact row on 390px mobile!) */}
              <div className="m2-tabular my-4 grid grid-cols-3 gap-2.5 border-y border-[var(--m2-rule-subtle)] py-3.5 sm:my-5 sm:gap-4 sm:py-4">
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-[var(--m2-ink-3)] sm:text-xs">网盘与画质</div>
                  <div className="mt-1 truncate text-xs font-medium text-[var(--m2-ink)] sm:text-[13px]">{driveSummary}</div>
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[11px] text-[var(--m2-ink-3)] sm:text-xs">字幕状态</div>
                  <div className="mt-1 truncate text-xs font-medium text-[var(--m2-ink)] sm:text-[13px]">
                    {payload && payload.subtitleCount > 0 ? `外挂 ${payload.subtitleCount} 份` : "内嵌 / 可选"}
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
                    mediaType={view.kind === "movie" ? "movie" : (view.mediaType ?? "tv")}
                    seasonNumber={webPlayItem.seasonNumber}
                    episodeNumber={webPlayItem.episodeNumber}
                    startSeconds={webPlayItem.startSeconds}
                    subtitles={webPlayItem.subtitles}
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

              {/* Primary Action Row (collision-aware Radix Popover + balanced mobile buttons) */}
              <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
                <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-3">
                  {primaryPlay ? (
                    <Popover.Root open={playMenuOpen} onOpenChange={setPlayMenuOpen}>
                      <Popover.Trigger asChild>
                        <Button variant="primary" className="w-full justify-center sm:w-auto">
                          <Play size={14} className="shrink-0" fill="currentColor" aria-hidden="true" />
                          <span className="truncate">{primaryPlay.label}</span>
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
                  ) : (view.kind === "movie" && !view.obtained) || (view.kind === "tv" && view.aggregate === "untracked") ? (
                    <Button variant="primary" className="w-full justify-center sm:w-auto" disabled={busyAction === "title" || view.acquiring} onClick={() => void acquireTitle()}>
                      {view.acquiring ? "正在获取中…" : "一键获取"}
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      className="w-full justify-center sm:w-auto"
                      onClick={() =>
                        showToast(
                          payload?.isDemo
                            ? "演示站不连接真实网盘，自部署后可一键呼起 IINA / Infuse / 网页播放"
                            : "请先在设置中确认媒体直连已开启后即可播放",
                        )
                      }
                    >
                      <Play size={14} fill="currentColor" aria-hidden="true" />
                      立即播放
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
                      router.push(`/muse?${qs.toString()}`);
                    }}
                  >
                    <Sparkles size={14} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">换源 / 字幕</span>
                  </Button>
                </div>

                <Link
                  href={showHref(
                    view.tmdbId,
                    "library",
                    storageId,
                    view.kind === "movie" ? "movie" : (view.mediaType ?? "tv"),
                  )}
                  onClick={closeMediaSheet}
                  className="self-end text-xs font-medium text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)] sm:ml-auto sm:self-auto"
                >
                  完整管理页 →
                </Link>
              </div>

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
                                    {prog.remainingMinutes > 0 ? `还剩 ${prog.remainingMinutes} 分钟` : `已看 ${prog.progressPercent}%`}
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
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
