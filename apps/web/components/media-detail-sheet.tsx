"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Copy, ExternalLink, Film, Loader2, Play, Sparkles, X } from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import type { MediaSheetResponse } from "../app/api/media/[tmdbId]/route";
import { requestSeasonAction, requestSeriesAction, requestTrackingAction } from "../app/actions";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { useCinemaOverlay } from "./cinema-overlay-context";

function buildPlayUrl(embyItemId: string, token: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return `${origin}/emby/Videos/${encodeURIComponent(embyItemId)}/stream?Static=true&api_key=${encodeURIComponent(token)}`;
}

function episodeNumFromCode(code: string): number {
  const match = code.match(/E(\d+)/i) ?? code.match(/(\d+)$/);
  return match ? Number(match[1]) : 1;
}

export function MediaDetailSheet({ storageId }: { storageId?: string | undefined }) {
  const router = useRouter();
  const { mediaTarget, closeMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const [loading, setLoading] = useState(false);
  const [payload, setPayload] = useState<MediaSheetResponse | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeSeason, setActiveSeason] = useState<number>(1);
  const [playMenuOpen, setPlayMenuOpen] = useState(false);
  const [webPlayItem, setWebPlayItem] = useState<{ title: string; url: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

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

  // Resolve primary playable item (movie or current/latest obtained episode)
  const primaryPlay = (() => {
    if (!payload || !view) return null;
    if (view.kind === "movie") {
      const id = view.embyItemId;
      const token = id ? payload.playbackTokens[id] : undefined;
      if (!id || !token) return null;
      const prog = payload.progressByEpisode["1:1"];
      return {
        embyItemId: id,
        token,
        label: prog && !prog.played && prog.progressPercent > 0 ? "继续观看" : "立即播放",
        title: view.title,
      };
    }
    // For series: find first in-progress episode, else first unwatched obtained episode, else latest obtained
    for (const s of [...view.seasons].reverse()) {
      for (const ep of s.episodes) {
        const epNum = episodeNumFromCode(ep.episodeCode);
        const prog = payload.progressByEpisode[`${s.seasonNumber}:${epNum}`];
        if (prog && !prog.played && prog.progressPercent > 0 && ep.embyItemId && payload.playbackTokens[ep.embyItemId]) {
          return {
            embyItemId: ep.embyItemId,
            token: payload.playbackTokens[ep.embyItemId]!,
            label: `继续观看 · 第 ${s.seasonNumber} 季第 ${epNum} 集`,
            title: `${view.title} S${s.seasonNumber}E${epNum}`,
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
          };
        }
      }
    }
    return null;
  })();

  const launchPlayer = (embyItemId: string, token: string, title: string, mode: "iina" | "infuse" | "potplayer" | "web" | "copy") => {
    const url = buildPlayUrl(embyItemId, token);
    if (mode === "web") {
      setWebPlayItem({ title, url });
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
              currentState: view.state === "untracked" ? "can_request" : "already_tracked",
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

  return (
    <Dialog open={mediaTarget !== null} onOpenChange={(open) => (!open ? closeMediaSheet() : undefined)}>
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
            <Button variant="secondary" size="sm" onClick={closeMediaSheet}>
              关闭
            </Button>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto">
            {/* Backdrop Banner */}
            <div className="relative h-[230px] bg-[var(--m2-paper-2)]">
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
                onClick={closeMediaSheet}
                aria-label="关闭详情"
                className="absolute top-4 right-4 inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-[var(--m2-hero-btn-bg)] text-[var(--m2-ink)] backdrop-blur-md hover:bg-[var(--m2-hero-btn-hover)]"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            <div className="p-6">
              <p className="m2-tabular mb-2 flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--m2-ink-2)]">
                <span>{view.year}</span>
                <span className="text-[var(--m2-ink-3)]" aria-hidden="true">·</span>
                <span>{view.kind === "movie" ? "电影" : `共 ${view.seasons.length} 季`}</span>
                {view.kind === "movie" && view.progressLabel ? (
                  <>
                    <span className="text-[var(--m2-ink-3)]" aria-hidden="true">·</span>
                    <span className="text-[var(--m2-accent-text)]">{view.progressLabel}</span>
                  </>
                ) : null}
              </p>

              <h2 className="m2-display mb-2 text-2xl font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
                {view.title}
              </h2>

              {view.overview ? (
                <p className="m-0 max-w-[60ch] text-[14px] leading-relaxed text-[var(--m2-ink-2)]">
                  {view.overview}
                </p>
              ) : null}

              {/* Clean 3-column human specs */}
              <div className="m2-tabular my-5 grid grid-cols-1 gap-4 border-y border-[var(--m2-rule-subtle)] py-4 sm:grid-cols-3">
                <div>
                  <div className="text-xs text-[var(--m2-ink-3)]">所在网盘与画质</div>
                  <div className="mt-1 text-[13px] font-medium text-[var(--m2-ink)]">{driveSummary}</div>
                </div>
                <div>
                  <div className="text-xs text-[var(--m2-ink-3)]">字幕状态</div>
                  <div className="mt-1 text-[13px] font-medium text-[var(--m2-ink)]">
                    {payload && payload.subtitleCount > 0 ? `已配齐 ${payload.subtitleCount} 份外挂字幕` : "片源内嵌或播放时可选"}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[var(--m2-ink-3)]">当前状态</div>
                  <div className="mt-1 text-[13px] font-medium text-[var(--m2-ink)]">{statusSummary}</div>
                </div>
              </div>

              {/* Inline Web Video Player (when user explicitly picks 网页内播放) */}
              {webPlayItem ? (
                <div className="mb-5 overflow-hidden rounded-[16px] border border-[var(--m2-rule)] bg-[var(--m2-paper)]">
                  <div className="flex items-center justify-between border-b border-[var(--m2-rule-subtle)] px-4 py-2.5 text-xs text-[var(--m2-ink-2)]">
                    <span>{webPlayItem.title} · 网页预览播放</span>
                    <button
                      type="button"
                      onClick={() => setWebPlayItem(null)}
                      className="cursor-pointer text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                    >
                      收起播放器
                    </button>
                  </div>
                  <video
                    src={webPlayItem.url}
                    controls
                    autoPlay
                    playsInline
                    className="aspect-video w-full bg-[var(--m2-paper)]"
                  />
                  <div className="px-4 py-2 text-[11px] text-[var(--m2-ink-3)]">
                    若浏览器不支持该片的杜比视界或无损音轨，可直接选用 IINA / Infuse / PotPlayer 播放。
                  </div>
                </div>
              ) : null}

              {/* Primary Action Row */}
              <div className="flex flex-wrap items-center gap-3">
                {primaryPlay ? (
                  <div className="relative">
                    <Button variant="primary" onClick={() => setPlayMenuOpen((v) => !v)}>
                      <Play size={14} fill="currentColor" aria-hidden="true" />
                      {primaryPlay.label}
                    </Button>
                    {playMenuOpen ? (
                      <div className="absolute left-0 top-[calc(100%+8px)] z-30 w-52 overflow-hidden rounded-[14px] border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] p-1.5 shadow-[var(--m2-shadow-overlay)]">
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
                          onClick={() => launchPlayer(primaryPlay.embyItemId, primaryPlay.token, primaryPlay.title, "web")}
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
                      </div>
                    ) : null}
                  </div>
                ) : (view.kind === "movie" && !view.obtained) || (view.kind === "tv" && view.aggregate === "untracked") ? (
                  <Button variant="primary" disabled={busyAction === "title" || view.acquiring} onClick={() => void acquireTitle()}>
                    {view.acquiring ? "正在获取中…" : "一键获取"}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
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
                  onClick={() => {
                    const ask = `帮我处理《${view.title}》：检查画质版本、补齐中英字幕或找更好的清晰片源`;
                    closeMediaSheet();
                    router.push(`/muse?ask=${encodeURIComponent(ask)}`);
                  }}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  让影伴换个版本
                </Button>

                <Link
                  href={showHref(
                    view.tmdbId,
                    "library",
                    storageId,
                    view.kind === "movie" ? "movie" : (view.mediaType ?? "tv"),
                  )}
                  onClick={closeMediaSheet}
                  className="ml-auto text-xs font-medium text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                >
                  完整管理页 →
                </Link>
              </div>

              {/* Multi-Season & Multi-Episode Scrollable List */}
              {view.kind === "tv" && currentSeasonObj ? (
                <div className="mt-6 border-t border-[var(--m2-rule-subtle)] pt-6">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <div
                      className="inline-flex flex-wrap items-center gap-1 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-[3px]"
                      role="group"
                      aria-label="切换季数"
                    >
                      {view.seasons.map((s) => (
                        <button
                          key={s.seasonNumber}
                          type="button"
                          aria-pressed={s.seasonNumber === currentSeasonObj.seasonNumber}
                          onClick={() => setActiveSeason(s.seasonNumber)}
                          className={`m2-tabular h-[30px] cursor-pointer whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 ${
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
                      const isWatching = Boolean(ep.obtained && prog && !prog.played && prog.progressPercent > 0);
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
                            <Button
                              variant={isWatching ? "primary" : "ghost"}
                              size="sm"
                              onClick={() =>
                                launchPlayer(
                                  ep.embyItemId!,
                                  token,
                                  `${view.title} S${currentSeasonObj.seasonNumber}E${epNum}`,
                                  "iina",
                                )
                              }
                            >
                              {isWatched ? "✓ 重播" : isWatching ? "继续播放" : "播放"}
                            </Button>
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
