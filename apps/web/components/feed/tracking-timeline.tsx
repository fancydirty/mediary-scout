"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Film,
  Loader2,
  MessageCircle,
  Play,
  RotateCcw,
} from "lucide-react";
import type {
  FeedAttentionItem,
  FeedLandedItem,
  FeedScheduledItem,
  FeedTimelineDay,
} from "../../lib/feed/feed-server-data";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { Button } from "../ui/button";
import type { SideChatTopic } from "./feed-side-chat";

export function TrackingTimeline({
  days,
  isDemo,
  onOpenSideChat,
}: {
  days: readonly FeedTimelineDay[];
  isDemo: boolean;
  onOpenSideChat: (topic: SideChatTopic) => void;
}) {
  const { openMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const todayDefault = days.find((d) => d.isToday)?.dateIso ?? days[0]?.dateIso ?? "";
  const [selectedIso, setSelectedIso] = useState<string>(todayDefault);
  const [retryingRunIds, setRetryingRunIds] = useState<Set<string>>(new Set());
  const [retriedRunIds, setRetriedRunIds] = useState<Set<string>>(new Set());

  const stripRef = useRef<HTMLDivElement | null>(null);
  const todayBtnRef = useRef<HTMLButtonElement | null>(null);

  // Center Today pill horizontally inside the strip on mount without scrolling the page vertically
  useEffect(() => {
    const strip = stripRef.current;
    const todayEl = todayBtnRef.current;
    if (!strip || !todayEl) return;
    const targetLeft =
      todayEl.offsetLeft - strip.clientWidth / 2 + todayEl.offsetWidth / 2;
    strip.scrollLeft = Math.max(0, targetLeft);
  }, []);

  const activeDay = days.find((d) => d.dateIso === selectedIso) ?? days.find((d) => d.isToday) ?? days[0];
  if (!activeDay) return null;

  const handleRetryRun = async (item: FeedAttentionItem) => {
    const runId = item.retriableRunId;
    if (!runId || retryingRunIds.has(runId) || retriedRunIds.has(runId)) return;
    if (isDemo) {
      setRetriedRunIds((prev) => new Set(prev).add(runId));
      showToast(`演示模式已模拟重试《${item.title}》`);
      return;
    }

    setRetryingRunIds((prev) => new Set(prev).add(runId));
    try {
      const res = await fetch("/api/activity/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        status?: string;
        error?: string;
      };
      if (res.ok && json.status === "retried") {
        setRetriedRunIds((prev) => new Set(prev).add(runId));
        refreshActivity();
        showToast(`《${item.title}》已重新加入获取队列`);
      } else {
        showToast(json.error ?? "该任务已不在可重试状态，请刷新查看");
      }
    } catch {
      showToast("重试请求失败，请检查网络连接");
    } finally {
      setRetryingRunIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    }
  };

  const openAttentionSideChat = (item: FeedAttentionItem) => {
    const label = item.seasonLabel ? `${item.title} ${item.seasonLabel}` : item.title;
    onOpenSideChat({
      sessionKey: `att:${item.key}`,
      title: label,
      subtitle: item.summary,
      seedContext: [
        `作品：${label}`,
        item.tmdbId ? `类型：${item.mediaType === "movie" ? "电影" : item.mediaType === "anime" ? "动画" : "剧集"} (tmdbId=${item.tmdbId})` : "",
        `当前异常/待补状态：${item.summary}`,
        item.missingBadge ? `缺集情况：${item.missingBadge}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      starterPrompts: [
        `帮我为《${item.title}》换一版更稳定的片源，先发确认卡`,
        `帮我核查一下《${item.title}》目前为什么受阻，有没有其他可用源？`,
      ],
    });
  };

  const monthDayText = (() => {
    const parts = activeDay.dateIso.split("-");
    if (parts.length !== 3) return activeDay.dateIso;
    return `${Number(parts[1])}月${Number(parts[2])}日`;
  })();

  return (
    <section aria-label="追更与入库动态" className="flex flex-col gap-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="m2-display m-0 text-[24px] font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
          追更与入库
        </h1>
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
          {activeDay.isToday
            ? `今天 · ${monthDayText}`
            : activeDay.relativeSubtitle
              ? `${activeDay.relativeSubtitle} · ${monthDayText}`
              : `${monthDayText} · ${activeDay.weekdayLabel}`}
        </span>
      </div>

      {/* 11-day horizontal pill strip (-7 .. 今天 .. +3) */}
      <div
        ref={stripRef}
        role="tablist"
        aria-label="选择日期查看动态"
        className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {days.map((day) => {
          const selected = day.dateIso === activeDay.dateIso;
          return (
            <button
              key={day.dateIso}
              ref={day.isToday ? todayBtnRef : undefined}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setSelectedIso(day.dateIso)}
              className={`group relative flex min-w-[62px] shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-[16px] px-3 py-2.5 transition-[background-color,border-color,color] duration-150 sm:flex-1 ${
                selected
                  ? "border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                  : "border border-transparent bg-[var(--m2-paper-1)]/65 text-[var(--m2-ink-3)] hover:bg-[var(--m2-paper-2)]/70 hover:text-[var(--m2-ink-2)]"
              }`}
            >
              <span
                className={`text-[11px] font-medium leading-none ${
                  day.isToday && !selected ? "text-[var(--m2-accent-text)]" : ""
                }`}
              >
                {day.weekdayLabel}
              </span>
              <span className="m2-tabular text-[15px] font-semibold leading-none text-[var(--m2-ink)]">
                {day.dayNumber}
              </span>
              {day.badgeCount > 0 ? (
                <span
                  className={`m2-tabular mt-0.5 inline-flex h-4 min-w-[18px] items-center justify-center rounded-full px-1.5 text-[10px] font-semibold leading-none ${
                    selected
                      ? "bg-[var(--m2-accent)] text-[var(--m2-accent-ink)]"
                      : "bg-[var(--m2-paper-3)] text-[var(--m2-ink-2)]"
                  }`}
                >
                  {day.badgeCount}
                </span>
              ) : (
                <span className="mt-0.5 h-4" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      {/* Selected Day War-Report */}
      {activeDay.badgeCount === 0 ? (
        <div className="py-6 text-sm text-[var(--m2-ink-3)]">
          {activeDay.isFuture ? "这天暂无追更剧集排期" : "这一天没有巡检入库记录"}
        </div>
      ) : (
        <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] divide-y divide-[var(--m2-rule-subtle)]">
          {activeDay.landed.map((item) => (
            <LandedRow
              key={item.key}
              item={item}
              onPlay={
                item.playable && item.tmdbId != null
                  ? () =>
                      openMediaSheet({
                        tmdbId: item.tmdbId!,
                        mediaType: item.mediaType,
                        autoPlay: true,
                      })
                  : undefined
              }
              onOpenDetail={
                item.tmdbId != null
                  ? () => openMediaSheet({ tmdbId: item.tmdbId!, mediaType: item.mediaType })
                  : undefined
              }
            />
          ))}

          {activeDay.attention.map((item) => {
            const retrying = Boolean(item.retriableRunId && retryingRunIds.has(item.retriableRunId));
            const retried = Boolean(item.retriableRunId && retriedRunIds.has(item.retriableRunId));
            return (
              <AttentionRow
                key={item.key}
                item={item}
                retrying={retrying}
                retried={retried}
                onRetry={item.retriableRunId ? () => void handleRetryRun(item) : undefined}
                onAskCue={() => openAttentionSideChat(item)}
                onOpenDetail={
                  item.tmdbId != null
                    ? () => openMediaSheet({ tmdbId: item.tmdbId!, mediaType: item.mediaType })
                    : undefined
                }
              />
            );
          })}

          {activeDay.scheduled.map((item) => (
            <ScheduledRow
              key={item.key}
              item={item}
              onPlay={
                item.playable
                  ? () =>
                      openMediaSheet({
                        tmdbId: item.tmdbId,
                        mediaType: item.mediaType,
                        autoPlay: true,
                      })
                  : undefined
              }
              onOpenDetail={() =>
                openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType })
              }
            />
          ))}
        </div>
      )}
    </section>
  );
}

function PosterThumb({
  posterPath,
  title,
  onClick,
}: {
  posterPath: string | null;
  title: string;
  onClick?: (() => void) | undefined;
}) {
  const url = tmdbImageUrl(posterPath, "w342");
  const inner = url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt={title}
      loading="lazy"
      decoding="async"
      className="aspect-[2/3] w-[46px] shrink-0 rounded-[8px] bg-[var(--m2-paper-2)] object-cover"
    />
  ) : (
    <div className="flex aspect-[2/3] w-[46px] shrink-0 items-center justify-center rounded-[8px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
      <Film size={15} aria-hidden="true" />
    </div>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={`查看《${title}》详情`}
        className="shrink-0 cursor-pointer transition-opacity hover:opacity-90"
      >
        {inner}
      </button>
    );
  }
  return inner;
}

function LandedRow({
  item,
  onPlay,
  onOpenDetail,
}: {
  item: FeedLandedItem;
  onPlay?: (() => void) | undefined;
  onOpenDetail?: (() => void) | undefined;
}) {
  const heading = item.seasonLabel ? `${item.title} · ${item.seasonLabel}` : item.title;
  const metaParts: string[] = [];
  if (item.driveLabels.length > 0) metaParts.push(item.driveLabels.join(" / "));
  if (item.sizeLabel) metaParts.push(item.sizeLabel);

  return (
    <div
      data-created-at={item.createdAt}
      className="flex flex-wrap items-center justify-between gap-3.5 px-4 py-3.5 sm:px-5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <PosterThumb posterPath={item.posterPath} title={item.title} onClick={onOpenDetail} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-ok)]" aria-hidden="true" />
            {onOpenDetail ? (
              <button
                type="button"
                onClick={onOpenDetail}
                className="min-w-0 cursor-pointer truncate text-left text-[14px] font-semibold text-[var(--m2-ink)] hover:underline"
              >
                {heading}
              </button>
            ) : (
              <span className="truncate text-[14px] font-semibold text-[var(--m2-ink)]">
                {heading}
              </span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--m2-ink-2)]">
            <span>{item.summary}</span>
            {metaParts.length > 0 ? (
              <span className="m2-tabular text-[var(--m2-ink-3)]">
                · {metaParts.join(" · ")}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {onOpenDetail && onPlay ? (
          <Button variant="ghost" size="sm" className="h-8 px-3" onClick={onOpenDetail}>
            详情
          </Button>
        ) : null}
        {onPlay ? (
          <Button variant="primary" size="sm" className="h-8 px-3.5" onClick={onPlay}>
            <Play size={12} fill="currentColor" aria-hidden="true" />
            播放
          </Button>
        ) : onOpenDetail ? (
          <Button variant="secondary" size="sm" className="h-8 px-3.5" onClick={onOpenDetail}>
            查看
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function AttentionRow({
  item,
  retrying,
  retried,
  onRetry,
  onAskCue,
  onOpenDetail,
}: {
  item: FeedAttentionItem;
  retrying: boolean;
  retried: boolean;
  onRetry?: (() => void) | undefined;
  onAskCue: () => void;
  onOpenDetail?: (() => void) | undefined;
}) {
  const heading = item.seasonLabel ? `${item.title} · ${item.seasonLabel}` : item.title;

  return (
    <div
      data-created-at={item.createdAt}
      className="flex flex-wrap items-center justify-between gap-3.5 px-4 py-3.5 sm:px-5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <PosterThumb posterPath={item.posterPath} title={item.title} onClick={onOpenDetail} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-warn)]" aria-hidden="true" />
            {onOpenDetail ? (
              <button
                type="button"
                onClick={onOpenDetail}
                className="min-w-0 cursor-pointer truncate text-left text-[14px] font-semibold text-[var(--m2-ink)] hover:underline"
              >
                {heading}
              </button>
            ) : (
              <span className="truncate text-[14px] font-semibold text-[var(--m2-ink)]">
                {heading}
              </span>
            )}
          </div>
          <div className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            {retried ? "已重新加入获取队列，后台正在处理" : item.summary}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {item.foreignWorkHref ? (
          <Link
            href={item.foreignWorkHref}
            className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] px-3.5 text-xs font-medium text-[var(--m2-accent-text)] no-underline transition-colors hover:border-[var(--m2-accent)]"
          >
            确认文件
            <ArrowRight size={12} aria-hidden="true" />
          </Link>
        ) : (
          <>
            {onRetry ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={retrying || retried}
                className="h-8 px-3"
                onClick={onRetry}
              >
                {retrying ? (
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                ) : (
                  <RotateCcw size={12} aria-hidden="true" />
                )}
                {retried ? "已入队" : "重试"}
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" className="h-8 px-3" onClick={onAskCue}>
              <MessageCircle size={12} aria-hidden="true" />
              让影伴换源
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function ScheduledRow({
  item,
  onPlay,
  onOpenDetail,
}: {
  item: FeedScheduledItem;
  onPlay?: (() => void) | undefined;
  onOpenDetail: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3.5 px-4 py-3.5 sm:px-5">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <PosterThumb posterPath={item.posterPath} title={item.title} onClick={onOpenDetail} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpenDetail}
            className="min-w-0 cursor-pointer truncate text-left text-[14px] font-semibold text-[var(--m2-ink)] hover:underline"
          >
            {item.title}
          </button>
          <div className="m2-tabular mt-1 text-xs text-[var(--m2-ink-2)]">
            {item.label}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {onPlay ? (
          <Button variant="primary" size="sm" className="h-8 px-3.5" onClick={onPlay}>
            <Play size={12} fill="currentColor" aria-hidden="true" />
            播放
          </Button>
        ) : (
          <Button variant="ghost" size="sm" className="h-8 px-3" onClick={onOpenDetail}>
            详情
          </Button>
        )}
      </div>
    </div>
  );
}
