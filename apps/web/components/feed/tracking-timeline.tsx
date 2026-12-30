"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Film,
  Loader2,
  Play,
  RotateCcw,
} from "lucide-react";
import type {
  FeedAttentionItem,
  FeedLandedItem,
  FeedRoutineCheckedItem,
  FeedScheduledItem,
  FeedTimelineDay,
} from "../../lib/feed/feed-server-data";
import { parseDisplaySeasonNumber } from "../../lib/episode-ranges";
import { requiresAction } from "../../lib/notifications-seen";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { EpisodeRangePills } from "../episode-range-pills";
import { Button } from "../ui/button";

function timelineTarget(item: FeedLandedItem | FeedScheduledItem | FeedAttentionItem | FeedRoutineCheckedItem) {
  const seasonNumber = "seasonNumber" in item ? item.seasonNumber :
    "seasonLabel" in item ? parseDisplaySeasonNumber(item.seasonLabel) ?? undefined : undefined;
  return {
    tmdbId: item.tmdbId!, mediaType: item.mediaType, fromTimeline: true, seasonNumber,
    episodeNumber: "episodeNumber" in item ? item.episodeNumber : undefined,
  };
}

function canPlay(item: FeedLandedItem | FeedScheduledItem) {
  return item.tmdbId != null && item.playable && (item.mediaType === "movie" || !!(item.seasonNumber && item.episodeNumber));
}

function actionable(item: FeedAttentionItem | FeedLandedItem) {
  if ("kind" in item) return !item.resolved && (item.needsAction ?? requiresAction(item.kind, item.trigger));
  return item.needsAction;
}

// Only scroll the calendar. A window resize or rotation can hide a previously visible selection.
export function followSelectedDay(strip: HTMLDivElement) {
  const center = () => {
    const selected = strip.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!selected) return;
    strip.scrollLeft += selected.getBoundingClientRect().left - strip.getBoundingClientRect().left
      + (selected.offsetWidth - strip.clientWidth) / 2;
  };
  center();
  const observer = new ResizeObserver(center);
  observer.observe(strip);
  return () => observer.disconnect();
}

export function TrackingTimeline({
  days,
  isDemo,
}: {
  days: readonly FeedTimelineDay[];
  isDemo: boolean;
}) {
  const { openMediaSheet, refreshActivity, showToast } = useCinemaOverlay();
  const todayDefault = days.find((d) => d.isToday)?.dateIso ?? days[0]?.dateIso ?? "";
  const [selectedIso, setSelectedIso] = useState<string>(todayDefault);
  const [retryingRunIds, setRetryingRunIds] = useState<Set<string>>(new Set());
  const [retriedRunIds, setRetriedRunIds] = useState<Set<string>>(new Set());

  const stripRef = useRef<HTMLDivElement | null>(null);
  const activeDay = days.find(d => d.dateIso === selectedIso) ?? days.find(d => d.isToday) ?? days[0];

  useEffect(() => {
    const strip = stripRef.current;
    if (strip) return followSelectedDay(strip);
  }, [activeDay?.dateIso]);

  if (!activeDay) return null;

  const handleRetryRun = async (runId: string, title: string) => {
    if (!runId || retryingRunIds.has(runId) || retriedRunIds.has(runId)) return;
    if (isDemo) {
      setRetriedRunIds((prev) => new Set(prev).add(runId));
      showToast(`演示模式已模拟重试《${title}》`);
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
        showToast(`《${title}》已重新加入获取队列`);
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

  const monthDayText = (() => {
    const parts = activeDay.dateIso.split("-");
    if (parts.length !== 3) return activeDay.dateIso;
    return `${Number(parts[1])}月${Number(parts[2])}日`;
  })();

  const routineChecked = !activeDay.isFuture ? (activeDay.routineChecked ?? []) : [];
  const hasAnyReportCard = activeDay.badgeCount > 0 || routineChecked.length > 0;

  return (
    <section aria-label="追更与入库动态" className="flex flex-col gap-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">
          追更与入库
        </h1>
        <span className="m2-tabular text-sm text-ink-2">
          {activeDay.isToday
            ? `今天 · ${monthDayText}`
            : activeDay.relativeSubtitle
              ? `${activeDay.relativeSubtitle} · ${monthDayText}`
              : `${monthDayText} · ${activeDay.weekdayLabel}`}
        </span>
      </div>

      <div
        ref={stripRef} role="tablist" aria-label="选择日期查看动态" className="m2-calendar"
        onKeyDown={event => {
          const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
          if (!keys.includes(event.key)) return;
          event.preventDefault();
          const pos = days.indexOf(activeDay);
          const next = event.key === "Home" ? 0 : event.key === "End" ? days.length - 1
            : (pos + (event.key === "ArrowRight" ? 1 : -1) + days.length) % days.length;
          setSelectedIso(days[next]!.dateIso);
          event.currentTarget.querySelectorAll("button")[next]?.focus({ preventScroll: true });
        }}
      >
        {days.map(day => {
          const selected = day.dateIso === activeDay.dateIso;
          const needsReview = day.attention.some(item => actionable(item) || (!item.resolved && item.kind === "foreign_work")) ||
            day.landed.some(actionable);
          const label = [day.dateIso, day.weekdayLabel, needsReview && "有待处理作品",
            day.badgeCount > 0 && `${day.badgeCount} 条动态`].filter(Boolean).join("，");
          return (
            <button
              key={day.dateIso} type="button" role="tab" tabIndex={selected ? 0 : -1}
              id={`day-${day.dateIso}`} aria-controls="day-content" aria-selected={selected}
              aria-label={label} title={label} aria-current={day.isToday ? "date" : undefined}
              onClick={() => setSelectedIso(day.dateIso)}
            >
              <span className="m2-date-chip">
                {day.weekdayLabel}
                <strong className="m2-tabular">{day.dayNumber}</strong>
                <span data-count={day.badgeCount} data-attention={needsReview} aria-hidden="true">
                  {day.badgeCount > 0 ? day.badgeCount : null}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <div role="tabpanel" tabIndex={0} id="day-content" aria-labelledby={`day-${activeDay.dateIso}`}>
      {!hasAnyReportCard ? (
        <div className="py-6 text-sm text-[var(--m2-ink-3)]">
          {activeDay.isFuture ? "这天暂无追更剧集排期" : "这天暂无更新"}
        </div>
      ) : (
        <div className="m2-day-list" key={activeDay.dateIso}>
          {[...activeDay.landed, ...activeDay.attention].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map((item) => {
            const retrying = Boolean(item.retriableRunId && retryingRunIds.has(item.retriableRunId));
            const retried = Boolean(item.retriableRunId && retriedRunIds.has(item.retriableRunId));
            return !("kind" in item) ? (
              <LandedRow
                key={item.key}
                item={item}
                retrying={retrying}
                retried={retried}
                onRetry={
                  actionable(item) && item.retriableRunId
                    ? () => void handleRetryRun(item.retriableRunId!, item.title)
                    : undefined
                }
                onPlay={canPlay(item) ? () => openMediaSheet({ ...timelineTarget(item), autoPlay: true }) : undefined}
                onOpenDetail={
                  item.tmdbId != null
                    ? () => openMediaSheet(timelineTarget(item))
                    : undefined
                }
              />
            ) : (
              <AttentionRow
                key={item.key}
                item={item}
                retrying={retrying}
                retried={retried}
                onRetry={
                  actionable(item) && item.retriableRunId
                    ? () => void handleRetryRun(item.retriableRunId!, item.title)
                    : undefined
                }
                onOpenDetail={
                  item.tmdbId != null
                    ? () => openMediaSheet(timelineTarget(item))
                    : undefined
                }
              />
            );
          })}

          {activeDay.scheduled.map((item) => (
            <ScheduledRow
              key={item.key}
              item={item}
              onPlay={canPlay(item) ? () => openMediaSheet({ ...timelineTarget(item), autoPlay: true }) : undefined}
              onOpenDetail={() => openMediaSheet(timelineTarget(item))}
            />
          ))}

          {routineChecked.length > 0 ? (
            <RoutineCheckedBar
              key={`${activeDay.dateIso}:routine`}
              items={routineChecked}
              hasOtherSweepResults={activeDay.landed.length > 0 || activeDay.attention.length > 0}
              timeLabel={activeDay.routineTimeLabel ?? null}
              onOpenItemDetail={(entry) => {
                if (entry.tmdbId != null) {
                  openMediaSheet(timelineTarget(entry));
                }
              }}
            />
          ) : null}
        </div>
      )}
      </div>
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
      className="aspect-[2/3] w-[54px] shrink-0 rounded-[8px] bg-[var(--m2-paper-2)] object-cover"
    />
  ) : (
    <div className="flex aspect-[2/3] w-[54px] shrink-0 items-center justify-center rounded-[8px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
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
  retrying,
  retried,
  onRetry,
  onPlay,
  onOpenDetail,
}: {
  item: FeedLandedItem;
  retrying: boolean;
  retried: boolean;
  onRetry?: (() => void) | undefined;
  onPlay?: (() => void) | undefined;
  onOpenDetail?: (() => void) | undefined;
}) {
  const heading = item.seasonLabel ? `${item.title} · ${item.seasonLabel}` : item.title;
  const addedRanges = item.addedRanges ?? [];
  const missingRanges = item.missingRanges ?? [];
  const agentLines = item.agentLines ?? [];
  const hasPills = addedRanges.length > 0 || missingRanges.length > 0;
  const hasMissing = missingRanges.length > 0;

  const driveBrands = item.driveLabels.join(" / ");
  const inlineTailParts: string[] = [];
  if (hasPills && !hasMissing && item.statusNote) inlineTailParts.push(item.statusNote);
  if (driveBrands) inlineTailParts.push(driveBrands);
  if (item.sizeLabel) inlineTailParts.push(item.sizeLabel);
  const inlineTail = inlineTailParts.join(" · ");

  return (
    <div
      data-created-at={item.createdAt}
      className="m2-day-row"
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
                className="min-w-0 cursor-pointer text-left text-base font-semibold text-[var(--m2-ink)] hover:underline"
              >
                {heading}
              </button>
            ) : (
              <span className="truncate text-[14px] font-semibold text-[var(--m2-ink)]">
                {heading}
              </span>
            )}
          </div>

          {hasPills ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <EpisodeRangePills ranges={addedRanges} tone="added" />
              <EpisodeRangePills ranges={missingRanges} tone={actionable(item) ? "missing" : "quiet"} />
              {inlineTail ? (
                <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
                  {inlineTail}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--m2-ink-2)]">
              <span>{item.summary}</span>
              {inlineTail ? (
                <span className="m2-tabular text-[var(--m2-ink-3)]">· {inlineTail}</span>
              ) : null}
            </div>
          )}

          {item.followUp && <div className="m2-tabular mt-1.5 text-[13px] text-[var(--m2-ink-2)]">{item.followUp}</div>}
          {retried ? (
            <div className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
              已重新加入获取队列，后台正在处理
            </div>
          ) : agentLines.length > 0 ? (
            <div className="mt-1 flex flex-col gap-0.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
              {agentLines.map((line) => (
                <span key={line}>{line}</span>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="m2-day-actions flex shrink-0 flex-wrap items-center gap-2">
        {hasMissing && onRetry ? <RetryButton {...{ onRetry, retrying, retried }} /> : null}
        {!hasMissing && onOpenDetail && onPlay ? (
          <Button variant="ghost" size="sm" className="hidden h-9 px-3 text-[13px] sm:inline-flex" onClick={onOpenDetail}>
            详情
          </Button>
        ) : null}
        {onPlay ? (
          <Button variant="primary" size="sm" className="h-9 px-4 text-[13px]" onClick={onPlay}>
            <Play size={12} fill="currentColor" aria-hidden="true" />
            播放
          </Button>
        ) : onOpenDetail ? (
          <Button variant="secondary" size="sm" className="h-9 px-4 text-[13px]" onClick={onOpenDetail}>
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
  onOpenDetail,
}: {
  item: FeedAttentionItem;
  retrying: boolean;
  retried: boolean;
  onRetry?: (() => void) | undefined;
  onOpenDetail?: (() => void) | undefined;
}) {
  const heading = item.seasonLabel ? `${item.title} · ${item.seasonLabel}` : item.title;
  const missingRanges = item.missingRanges ?? [];
  const lines =
    item.agentLines && item.agentLines.length > 0
      ? item.agentLines
      : item.summary
        ? [item.summary]
        : [];

  return (
    <div
      data-created-at={item.createdAt}
      className="m2-day-row"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <PosterThumb posterPath={item.posterPath} title={item.title} onClick={onOpenDetail} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.resolved ? "bg-[var(--m2-ok)]" :
              actionable(item) || item.kind === "foreign_work" ? "bg-[var(--m2-warn)]" : "bg-[var(--m2-ink-3)]"}`} aria-hidden="true" />
            {onOpenDetail ? (
              <button
                type="button"
                onClick={onOpenDetail}
                className="min-w-0 cursor-pointer text-left text-base font-semibold text-[var(--m2-ink)] hover:underline"
              >
                {heading}
              </button>
            ) : (
              <span className="truncate text-[14px] font-semibold text-[var(--m2-ink)]">
                {heading}
              </span>
            )}
          </div>

          {missingRanges.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <EpisodeRangePills ranges={missingRanges} tone={actionable(item) ? "missing" : "quiet"} />
            </div>
          ) : null}

          <div className="mt-1 flex flex-col gap-0.5 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            {retried ? (
              <span>已重新加入获取队列，后台正在处理</span>
            ) : (
              lines.map((line) => <span key={line}>{line}</span>)
            )}
          </div>
        </div>
      </div>

      {item.foreignWorkHref ? (
        <Link
          href={item.foreignWorkHref}
          className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] px-3.5 text-xs font-medium text-[var(--m2-accent-text)] no-underline transition-colors hover:border-[var(--m2-accent)]"
        >
          确认文件
          <ArrowRight size={12} aria-hidden="true" />
        </Link>
      ) : onRetry ? <RetryButton {...{ onRetry, retrying, retried }} /> : null}
    </div>
  );
}

function RetryButton({ onRetry, retrying, retried }: { onRetry: () => void; retrying: boolean; retried: boolean }) {
  return (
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
    <div className="m2-day-row">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <PosterThumb posterPath={item.posterPath} title={item.title} onClick={onOpenDetail} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpenDetail}
            className="min-w-0 cursor-pointer text-left text-base font-semibold text-[var(--m2-ink)] hover:underline"
          >
            {item.title}
          </button>
          <div className="m2-tabular mt-1 text-xs text-[var(--m2-ink-2)]">
            {item.label.replace(/^更新 /, "预计播出 · ").replace(/\bS(\d+)E(\d+)(?:–S\d+E(\d+))?/gi,
              (_code, s, first, last) => `${Number(s) > 1 ? `第 ${Number(s)} 季 ` : ""}第 ${Number(first)}${last ? `–${Number(last)}` : ""} 集`)}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {onPlay ? (
          <Button variant="primary" size="sm" className="h-9 px-4 text-[13px]" onClick={onPlay}>
            <Play size={12} fill="currentColor" aria-hidden="true" />
            播放
          </Button>
        ) : (
          <Button variant="ghost" size="sm" className="h-9 px-3 text-[13px]" onClick={onOpenDetail}>
            详情
          </Button>
        )}
      </div>
    </div>
  );
}

function RoutineCheckedBar({
  items,
  hasOtherSweepResults,
  timeLabel,
  onOpenItemDetail,
}: {
  items: readonly FeedRoutineCheckedItem[];
  hasOtherSweepResults: boolean;
  timeLabel: string | null;
  onOpenItemDetail: (item: FeedRoutineCheckedItem) => void;
}) {
  if (items.length === 0) return null;
  const total = new Set(items.map(item => item.tmdbId ? `${item.mediaType === "movie" ? "movie" : "tv"}:${item.tmdbId}` : item.key)).size;
  const summary = hasOtherSweepResults
    ? `例行巡检 · 其余 ${total} 部追更剧已核查无新集`
    : `定时巡检已完成 · ${total} 部追更剧核查时暂无新集`;
  const barText = timeLabel ? `${timeLabel} ${summary}` : summary;

  return (
    <details className="group/routine bg-[var(--m2-paper-1)]">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-xs text-[var(--m2-ink-3)] select-none transition-colors hover:bg-[var(--m2-paper-2)]/50 hover:text-[var(--m2-ink-2)] sm:px-5 [&::-webkit-details-marker]:hidden">
        <span className="m2-tabular flex min-w-0 items-center gap-2 truncate">
          <CheckCircle2 size={13} className="shrink-0 text-[var(--m2-ink-3)]" aria-hidden="true" />
          <span className="truncate">{barText}</span>
        </span>
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-[var(--m2-ink-3)] transition-transform duration-150 group-open/routine:rotate-90"
        />
      </summary>
      <ul className="m-0 flex list-none flex-col gap-1.5 border-t border-[var(--m2-rule-subtle)] px-4 py-3 sm:px-5">
        {items.map((entry) => {
          const heading = entry.seasonLabel
            ? `${entry.title} · ${entry.seasonLabel}`
            : entry.title;
          return (
            <li
              key={entry.key}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-xs"
            >
              {entry.tmdbId != null ? (
                <button
                  type="button"
                  onClick={() => onOpenItemDetail(entry)}
                  className="cursor-pointer text-left font-medium text-[var(--m2-ink-2)] transition-colors hover:text-[var(--m2-ink)] hover:underline"
                >
                  {heading}
                </button>
              ) : (
                <span className="font-medium text-[var(--m2-ink-2)]">{heading}</span>
              )}
              <span className="m2-tabular text-[var(--m2-ink-3)]">{entry.line}</span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
