"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bell, ChevronRight, Film, X } from "lucide-react";
import type { ActivityActiveRun, ActivityCompletedItem } from "../lib/activity-view";
import type { ActivitySnapshot } from "../lib/activity-observation";
import { activityCompletionStatus } from "../lib/activity-completion-status";
import { notificationGroups, notificationTime, readNotificationCursor } from "../lib/notifications-seen";
import { activeRunLabel } from "../lib/activity-season-label";
import { isDemoModeClient } from "../lib/demo-mode";
import { demoCompletedItems, demoInProgressActivityItems } from "../lib/demo-session";
import { useDemoAcquisitions, useDemoInProgress } from "../lib/use-demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Popover, PopoverContent, PopoverTrigger, returnTopbarFocus } from "./ui/popover";
import { Button } from "./ui/button";
import { useCinemaOverlay } from "./cinema-overlay-context";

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
  if (input.completedCount > 0) return `${input.completedCount} 条未读`;
  return "查看获取记录";
}

export function ActivityIsland({ storageId, snapshot, open: controlled, onOpenChange, onPendingUnread }: {
  onPendingUnread?: (unread: boolean) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  storageId?: string | undefined;
  snapshot?: ActivitySnapshot | null;
}) {
  const [local, setLocal] = useState(false);
  const open = controlled ?? local;
  const setOpen = onOpenChange ?? setLocal;
  const view = snapshot ?? { active: [], recentCompleted: [] };
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const { openMediaSheet, showToast, refreshActivity, viewScope } = useCinemaOverlay();
  const [expanded, setExpanded] = useState(false);
  const cursorKey = "mediary:activity:" + (viewScope ?? "local") + ":" + (storageId ?? "*");
  const [cursor, setCursor] = useState({ seen: 0, cleared: 0 });
  useEffect(() => {
    const refresh = () => setCursor(readNotificationCursor(cursorKey));
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [cursorKey]);

  const demoAcq = useDemoAcquisitions();
  const demoActive = demoInProgressActivityItems(useDemoInProgress());
  const isDemo = isDemoModeClient();
  const demoDone = isDemo ? demoCompletedItems(demoAcq) : [];


  const running = view.active.filter((r) => r.status === "running");
  const queued = view.active
    .filter((r) => r.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const frozen = (snapshot?.frozenDrives ?? []).map((d): ActivityCompletedItem => ({
    title: d.label, frozenDriveId: d.id, workflowRunId: `frozen:${d.id}:${d.createdAt}`, createdAt: d.createdAt,
    ...((snapshot?.cinemaDevices?.role === "viewer" || snapshot?.cinemaDevices?.role === "standby") && { remote: true }),
    status: "failed", seasonLabel: null, summary: "登录已失效，请重新登录网盘",
    posterPath: null, addedRanges: [], missingRanges: [], driveLabels: [], sizeText: null,
  }));
  const inbox = notificationGroups([...demoDone, ...view.recentCompleted, ...frozen], Date.now(), cursor.seen, cursor.cleared);
  const totalActive = running.length + queued.length + demoActive.length;
  const totalUnseenCompleted = inbox.unread;
  const pendingUnread = inbox.pending.some(item => inbox.unreadIds.has(item.workflowRunId));
  useEffect(() => { if (snapshot) onPendingUnread?.(pendingUnread); }, [snapshot, pendingUnread, onPendingUnread]);
  const advance = (clear: boolean) => {
    const stored = readNotificationCursor(cursorKey);
    const seen = Math.max(cursor.seen, stored.seen, inbox.latest);
    const next = { seen, cleared: clear ? seen : Math.max(cursor.cleared, stored.cleared) };
    setCursor(next);
    try { localStorage.setItem(cursorKey, JSON.stringify(next)); }
    catch { showToast("浏览器无法保存已读状态，仅在本次浏览生效。"); }
  };

  const leadRun = running[0];
  const leadDemo = demoActive[0];

  const summaryLabel = resolveSummaryLabel({
    leadRun,
    leadDemo,
    firstQueued: queued[0],
    completedCount: totalUnseenCompleted,
  });

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) refreshActivity();
    if (!nextOpen) setExpanded(false);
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
        refreshActivity();
        return;
      }
      showToast(data.status === "cancelled" ? "已移出获取队列" : "任务已在执行中，无法移出");
      refreshActivity();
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
        <button type="button" className="m2-activity-bell" aria-label={`通知与获取队列，${summaryLabel}`} title={summaryLabel}>
          <Bell size={22} strokeWidth={1.8} aria-hidden="true" />
          {totalActive ? <span className="m2-tabular" aria-hidden="true">{totalActive}</span>
            : totalUnseenCompleted > 0 && <span aria-hidden="true" />}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" sideOffset={10} collisionPadding={12} onCloseAutoFocus={returnTopbarFocus}>
        <div className="flex items-center justify-between border-b border-[var(--m2-rule-subtle)] px-5 py-3.5">
          <h2 className="m-0 mr-auto text-[13px] font-semibold text-[var(--m2-ink)]">通知与获取队列</h2>
          {inbox.unread > 0 ? (
            <button type="button" className="mr-3 min-h-8 text-xs text-accent-text" onClick={() => advance(false)}>全部标为已读</button>
          ) : inbox.history.length > 0 && (
            <button type="button" className="mr-3 min-h-8 text-xs text-[var(--m2-ink-2)]" onClick={() => advance(true)}
              title="仅清空这里的已读通知，保留动态记录">清空已读</button>
          )}
          <button
            type="button"
            onClick={() => handleOpenChange(false)}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
            aria-label="收起队列"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="max-h-[min(520px,calc(100dvh-218px))] overflow-y-auto overscroll-contain">
          {inbox.pending.length > 0 && (
            <div className="border-b border-[var(--m2-rule-subtle)]">
              <button type="button" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}
                className="flex min-h-12 w-full cursor-pointer items-center gap-2 px-5 text-[13px] font-medium text-[var(--m2-warn)] hover:bg-[var(--m2-ghost-bg)]">
                有 {inbox.pending.length} 项需要处理
                <ChevronRight aria-hidden size={16} className={`ml-auto transition-transform ${expanded ? "rotate-90" : ""}`} />
              </button>
              <div hidden={!expanded}>
                {inbox.pending.map(item => <RecentlyCompletedRow key={item.workflowRunId} item={item}
                  onOpen={() => {
                    handleOpenChange(false);
                    if (item.tmdbId && item.mediaType) openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.mediaType });
                  }} />)}
              </div>
            </div>
          )}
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
                        {run.queueLabel ?? `排队第 ${run.queuePosition ?? 1} 位 · 等待自动处理`}
                      </div>
                    </div>
                    {!isDemo && !run.remote ? (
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

          {inbox.history.map(group => (
            <section key={group.day} aria-label={`最近完成 · ${group.label}`}>
              <h3 className="m-0 px-5 pt-3 pb-1 text-xs font-medium text-[var(--m2-ink-3)]">{group.label}</h3>
              {group.items.map(item => <RecentlyCompletedRow key={item.workflowRunId} item={item} />)}
            </section>
          ))}

          {totalActive === 0 && !inbox.pending.length && !inbox.history.length ? (
            <div className="px-5 py-8 text-center text-xs text-[var(--m2-ink-3)]">暂时没有获取记录</div>
          ) : null}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--m2-rule-subtle)] px-5 py-3 text-sm">
          <Link href="/feed" onClick={() => handleOpenChange(false)} className="font-medium text-accent-text">查看动态</Link>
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

function RecentlyCompletedRow({ item, onOpen }: { item: ActivityCompletedItem; onOpen?: () => void }) {
  const { ok, label } = activityCompletionStatus[item.status];
  const subtitle = item.summary ?? [
    item.seasonLabel,
    item.addedRanges.length > 0 ? `新增 ${compactRanges(item.addedRanges)}` : null,
    item.missingRanges.length > 0 ? `缺 ${compactRanges(item.missingRanges)}` : null,
    item.driveLabels.join(" / "),
    item.sizeText,
    ok && item.status !== "processed" ? label : null,
  ].filter(Boolean).join(" · ");
  const frozen = Boolean(item.frozenDriveId);
  return (
    <div className="relative grid grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-3 last:border-b-0">
      <PosterThumb src={tmdbImageUrl(item.posterPath, "w342")} title={item.title} />
      <div className="min-w-0">
        <div className="truncate text-[13px] font-semibold text-[var(--m2-ink)]">
          {item.title}{item.summary && item.status === "no_coverage" && item.seasonLabel ? ` · ${item.seasonLabel}` : ""}
        </div>
        {subtitle ? <div className="m2-tabular mt-0.5 text-xs break-words text-balance text-[var(--m2-ink-2)]">{subtitle}</div> : null}
      </div>
      <div className="flex flex-col items-end gap-1">
        <time className="m2-tabular text-[11px] text-[var(--m2-ink-3)]" dateTime={item.createdAt}>{notificationTime(item.createdAt)}</time>
        {!item.resolved && (ok || onOpen || !item.summary) && <span className={`m2-badge whitespace-nowrap text-[11px] ${ok ? "m2-badge-ok" : onOpen ? "m2-badge-warn" : "text-[var(--m2-ink-3)]"}`}>
          {frozen ? "重新登录" : ok && item.status !== "processed" ? "就绪" : label}
        </span>}
      </div>
      {frozen ? <Link href={item.remote ? "/settings?tab=sync" : "/settings?tab=drives"} onClick={() => onOpen?.()} aria-label={`管理${item.title}`} className="absolute inset-0" /> :
        onOpen && item.tmdbId && item.mediaType && <button type="button" className="absolute inset-0 cursor-pointer hover:bg-[var(--m2-ghost-bg)]"
          aria-label={`查看《${item.title}》`} onClick={onOpen} />}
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
