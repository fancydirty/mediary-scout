"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Film, X } from "lucide-react";
import type { ActivityActiveRun, ActivityCompletedItem, ActivityView } from "../lib/activity-view";
import { activityCompletionStatus } from "../lib/activity-completion-status";
import { activeRunLabel } from "../lib/activity-season-label";
import { isDemoModeClient } from "../lib/demo-mode";
import { demoCompletedItems, demoInProgressActivityItems } from "../lib/demo-session";
import { useDemoAcquisitions, useDemoInProgress } from "../lib/use-demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Button } from "./ui/button";
import { ACTIVITY_REFRESH_EVENT, useCinemaOverlay } from "./cinema-overlay-context";

function humanProgressText(run: ActivityActiveRun): string {
  if (run.progress?.activity) {
    const raw = run.progress.activity.trim();
    if (raw.length > 0) return raw;
  }
  if (run.kind === "replace_request") return "正在核对可用片源…";
  if (run.missingCount > 0) return `正在寻找并核对 ${run.missingCount} 集片源与字幕…`;
  return "正在搜索高清片源并核对字幕…";
}

function progressPercent(run: ActivityActiveRun) {
  const pct = run.progress?.percent;
  return typeof pct === "number" && Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : null;
}

function resolveSummaryLabel(input: {
  leadRun?: ActivityActiveRun | undefined;
  leadDemo?: { title: string } | undefined;
  firstQueued?: ActivityActiveRun | undefined;
  completedCount: number;
}): string {
  if (input.leadRun) return `正在找《${input.leadRun.title}》`;
  if (input.leadDemo) return `正在找《${input.leadDemo.title}》`;
  if (input.firstQueued) return `排队中《${input.firstQueued.title}》`;
  if (input.completedCount > 0) return `刚完成 ${input.completedCount} 部`;
  return "最近已完成";
}

export function ActivityIsland({ storageId, onActiveRuns }: {
  storageId?: string | undefined;
  onActiveRuns?: (runs: readonly ActivityActiveRun[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ActivityView>({ active: [], recentCompleted: [] });
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [dismissedDoneIds, setDismissedDoneIds] = useState<Set<string>>(() => new Set());
  const seenActive = useRef<Set<string>>(new Set());
  const notifiedCompleted = useRef<Set<string>>(new Set());
  const pollAbort = useRef<AbortController | null>(null);
  const { openMediaSheet, showToast } = useCinemaOverlay();

  // Reset per-drive observation state whenever the workspace drive changes.
  useEffect(() => {
    pollAbort.current?.abort();
    pollAbort.current = null;
    seenActive.current = new Set();
    notifiedCompleted.current = new Set();
    setDismissedDoneIds(new Set());
    setView({ active: [], recentCompleted: [] });
  }, [storageId]);

  const poll = useCallback(async (force = false) => {
    if (typeof document !== "undefined" && document.hidden) return;
    if (pollAbort.current) {
      if (!force) return;
      pollAbort.current.abort();
    }
    const ctrl = new AbortController();
    pollAbort.current = ctrl;
    try {
      const url = storageId ? `/api/activity?w=${encodeURIComponent(storageId)}` : "/api/activity";
      const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
      if (!res.ok || ctrl.signal.aborted) return;
      const data = (await res.json()) as ActivityView;
      if (ctrl.signal.aborted || pollAbort.current !== ctrl) return;
      for (const run of data.active) {
        seenActive.current.add(run.runId);
      }
      // When any previously observed active run lands in `recentCompleted`, notify listeners
      // (such as `/spaces`) so live views auto-refresh without waiting for manual reload.
      let newlyCompleted = false;
      for (const item of data.recentCompleted) {
        if (seenActive.current.has(item.workflowRunId) && !notifiedCompleted.current.has(item.workflowRunId)) {
          notifiedCompleted.current.add(item.workflowRunId);
          newlyCompleted = true;
        }
      }
      setView(data);
      if (newlyCompleted && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(ACTIVITY_REFRESH_EVENT, { detail: { source: "completed" } }));
      }
    } catch {
      // keep previous snapshot on transient failure or abort
    } finally {
      if (pollAbort.current === ctrl) {
        pollAbort.current = null;
      }
    }
  }, [storageId]);

  useEffect(() => {
    void poll(true);
    const onRefresh = (evt: Event) => {
      const detail = (evt as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === "completed") return;
      void poll(true);
    };
    window.addEventListener(ACTIVITY_REFRESH_EVENT, onRefresh);
    return () => {
      window.removeEventListener(ACTIVITY_REFRESH_EVENT, onRefresh);
      pollAbort.current?.abort();
      pollAbort.current = null;
    };
  }, [poll]);

  useEffect(() => {
    onActiveRuns?.(view.active);
  }, [view.active, onActiveRuns]);

  const activeCount = view.active.length;

  useEffect(() => {
    const intervalMs = activeCount > 0 || open ? 3500 : 18000;
    const id = setInterval(() => void poll(), intervalMs);
    return () => clearInterval(id);
  }, [activeCount, open, poll]);

  const demoAcq = useDemoAcquisitions();
  const demoActive = demoInProgressActivityItems(useDemoInProgress());
  const isDemo = isDemoModeClient();
  const demoDone = isDemo ? demoCompletedItems(demoAcq) : [];
  const unseenDemoDone = demoDone.filter((item) => !dismissedDoneIds.has(item.workflowRunId));

  const running = view.active.filter((r) => r.status === "running");
  const queued = view.active
    .filter((r) => r.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const completed: ActivityCompletedItem[] = view.recentCompleted.filter((item) =>
    seenActive.current.has(item.workflowRunId),
  );
  const unseenCompleted = completed.filter((item) => !dismissedDoneIds.has(item.workflowRunId));

  const totalActive = running.length + queued.length + demoActive.length;
  const totalUnseenCompleted = unseenCompleted.length + unseenDemoDone.length;
  if (totalActive === 0 && totalUnseenCompleted === 0 && !open) {
    return null;
  }

  const leadRun = running[0];
  const leadDemo = demoActive[0];
  const restCount = Math.max(0, totalActive - 1);

  const summaryLabel = resolveSummaryLabel({
    leadRun,
    leadDemo,
    firstQueued: queued[0],
    completedCount: totalUnseenCompleted,
  });

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen && (completed.length > 0 || demoDone.length > 0)) {
      setDismissedDoneIds((prev) => {
        const next = new Set(prev);
        for (const item of completed) next.add(item.workflowRunId);
        for (const item of demoDone) next.add(item.workflowRunId);
        return next;
      });
    }
  };

  const cancelRun = async (runId: string) => {
    setCancellingId(runId);
    try {
      const res = await fetch("/api/activity/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const data = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
      if (!res.ok) {
        showToast(data.error ?? "取消失败，请稍后重试");
        await poll();
        return;
      }
      showToast(data.status === "cancelled" ? "已移出获取队列" : "任务已在执行中，无法移出");
      await poll();
    } catch {
      showToast("取消请求失败，请检查网络连接");
    } finally {
      setCancellingId(null);
    }
  };

  const activityHref = storageId ? `/activity?w=${encodeURIComponent(storageId)}` : "/activity";

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" className="m2-activity-pill" aria-label="查看后台找片队列">
          {totalActive > 0 ? <span className="m2-pulse" aria-hidden="true" /> : <CheckCircle2 size={13} className="text-[var(--m2-ok)]" aria-hidden="true" />}
          <span className="truncate">{summaryLabel}</span>
          {restCount > 0 ? (
            <span className="m2-tabular shrink-0 rounded-full bg-[var(--m2-paper-2)] px-1.5 py-[2px] text-[11px] font-semibold text-[var(--m2-accent-text)]">
              +{restCount}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" sideOffset={10} collisionPadding={12}>
        <div className="flex items-center justify-between border-b border-[var(--m2-rule-subtle)] px-5 py-3.5">
          <h2 className="m-0 text-[13px] font-semibold text-[var(--m2-ink)]">后台获取队列</h2>
          <button
            type="button"
            onClick={() => handleOpenChange(false)}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
            aria-label="收起队列"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="max-h-[420px] overflow-y-auto">
          {running.length > 0 || demoActive.length > 0 ? (
            <>
              <div className="px-5 pt-3 pb-1.5 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                正在处理
              </div>
              {demoActive.map((item) => {
                const src = tmdbImageUrl(item.posterPath, "w342");
                return (
                  <div
                    key={item.id}
                    className="grid grid-cols-[40px_minmax(0,1fr)] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3 last:border-b-0"
                  >
                    <PosterThumb src={src} title={item.title} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
                      <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">{item.step}</div>
                      <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-[var(--m2-paper-3)]">
                        <div className="h-full rounded-full bg-[var(--m2-accent)]" style={{ width: `${item.progress}%` }} />
                      </div>
                    </div>
                  </div>
                );
              })}
              {running.map((run) => {
                const percent = progressPercent(run);
                const src = tmdbImageUrl(run.posterPath, "w342");
                const subLabel = activeRunLabel(run);
                return (
                  <div
                    key={run.runId}
                    className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3 last:border-b-0"
                  >
                    <PosterThumb src={src} title={run.title} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">
                        {run.title}
                        {subLabel ? <span className="ml-1.5 font-normal text-[var(--m2-ink-3)]">{subLabel}</span> : null}
                      </div>
                      <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">{humanProgressText(run)}</div>
                      {percent !== null ? (
                        <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-[var(--m2-paper-3)]">
                          <div className="h-full rounded-full bg-[var(--m2-accent)] transition-[width] duration-300" style={{ width: `${percent}%` }} />
                        </div>
                      ) : null}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setOpen(false);
                        openMediaSheet({ tmdbId: run.tmdbId, mediaType: run.type, seasonNumber: run.requestSeason });
                      }}
                    >
                      查看
                    </Button>
                  </div>
                );
              })}
            </>
          ) : null}

          {queued.length > 0 ? (
            <>
              <div className="m2-tabular px-5 pt-3 pb-1.5 text-[11px] font-semibold text-[var(--m2-ink-3)]">
                接下来排队（{queued.length}）
              </div>
              {queued.map((run) => {
                const src = tmdbImageUrl(run.posterPath, "w342");
                const subLabel = activeRunLabel(run);
                return (
                  <div
                    key={run.runId}
                    className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3 last:border-b-0"
                  >
                    <PosterThumb src={src} title={run.title} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">
                        {run.title}
                        {subLabel ? <span className="ml-1.5 font-normal text-[var(--m2-ink-3)]">{subLabel}</span> : null}
                      </div>
                      <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-2)]">
                        排队第 {run.queuePosition ?? 1} 位 · 等待自动处理
                      </div>
                    </div>
                    {!isDemo ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={cancellingId === run.runId}
                        onClick={() => void cancelRun(run.runId)}
                      >
                        移出
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </>
          ) : null}

          {completed.length > 0 || demoDone.length > 0 ? (
            <>
              <div className="px-5 pt-3 pb-1.5 text-[11px] font-semibold text-[var(--m2-ink-3)]">刚刚完成</div>
              {[...demoDone, ...completed].slice(0, 4).map((item) => (
                <RecentlyCompletedRow key={item.workflowRunId} item={item} />
              ))}
            </>
          ) : null}

          {totalActive === 0 && completed.length === 0 && demoDone.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-[var(--m2-ink-3)]">当前没有正在处理的获取任务</div>
          ) : null}
        </div>

        <div className="flex items-center justify-end border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-2.5 text-xs">
          <Link
            href={activityHref}
            onClick={() => handleOpenChange(false)}
            className="font-medium text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
          >
            完整队列
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function compactRanges(ranges: readonly string[]): string {
  const maxInline = 3;
  const visible = ranges.slice(0, maxInline).join("、");
  return ranges.length > maxInline ? `${visible} +${ranges.length - maxInline} 段` : visible;
}

function RecentlyCompletedRow({ item }: { item: ActivityCompletedItem }) {
  const { ok, label } = activityCompletionStatus[item.status];
  const subtitle = [
    item.seasonLabel,
    item.addedRanges.length > 0 ? `新增 ${compactRanges(item.addedRanges)}` : null,
    item.missingRanges.length > 0 ? `缺 ${compactRanges(item.missingRanges)}` : null,
    item.driveLabels.join(" / "),
    item.sizeText,
    ok ? label : null,
  ].filter(Boolean).join(" · ");
  return (
    <div className="grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3 last:border-b-0">
      <PosterThumb src={tmdbImageUrl(item.posterPath, "w342")} title={item.title} />
      <div className="min-w-0">
        <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">{item.title}</div>
        {subtitle ? <div className="m2-tabular mt-0.5 text-xs break-words text-[var(--m2-ink-2)]">{subtitle}</div> : null}
      </div>
      <span className={`m2-badge whitespace-nowrap text-[11px] ${ok ? "m2-badge-ok" : "m2-badge-warn"}`}>
        {ok ? "就绪" : label}
      </span>
    </div>
  );
}

function PosterThumb({ src, title }: { src: string | null; title: string }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={title} className="h-[58px] w-[40px] rounded-[6px] bg-[var(--m2-paper-2)] object-cover" />;
  }
  return (
    <div className="flex h-[58px] w-[40px] items-center justify-center rounded-[6px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
      <Film size={15} aria-hidden="true" />
    </div>
  );
}
