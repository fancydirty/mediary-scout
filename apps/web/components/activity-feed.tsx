"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Loader2,
  RotateCcw,
  TriangleAlert,
  X,
} from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import type {
  ActivityActiveRun,
  ActivityCompletedItem,
  ActivityView,
  RetryRefusalReason,
} from "../lib/activity-view";
// The run kind via the view type, NOT the workflow root barrel: the barrel `export *`s
// ./postgres.js (pg), and a type-only barrel import can drag pg into this client bundle
// (see request-track-button.tsx).
type RunKind = ActivityActiveRun["kind"];
import { activeRunLabel } from "../lib/activity-season-label";
import { isDemoModeClient } from "../lib/demo-mode";
import { demoCompletedItems, demoInProgressActivityItems } from "../lib/demo-session";
import { useDemoAcquisitions, useDemoInProgress } from "../lib/use-demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Button } from "./ui/button";

const POLL_MS = 2600;

export function ActivityFeed({ storageId }: { storageId?: string | undefined }) {
  // 已完成 is session-scoped by OBSERVATION: the runIds this browser saw active.
  // Robust to notification createdAt timing (a since-filter wrongly dropped runs
  // the user opened the page after — createdAt ≈ run-start, not finish).
  const seenActive = useRef<Set<string>>(new Set());
  const [view, setView] = useState<ActivityView>({ active: [], recentCompleted: [] });

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const url = storageId ? `/api/activity?w=${encodeURIComponent(storageId)}` : "/api/activity";
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as ActivityView;
        for (const run of data.active) {
          seenActive.current.add(run.runId);
        }
        if (alive) setView(data);
      } catch {
        // transient — keep the last view, retry next tick
      }
    };
    void poll(); // immediate first load (the page renders this client component in the static shell)
    const id = setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [storageId]);

  const running = view.active.filter((run) => run.status === "running");
  const queued = view.active
    .filter((run) => run.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  // Only show completions for runs THIS session watched go active → done.
  const completed = view.recentCompleted.filter((item) => seenActive.current.has(item.workflowRunId));
  // Demo: acquisitions are client-only (no DB run) → surface this session's
  // acquired titles as completed items, and in-progress playbacks as live 获取中
  // rows, so the activity page reflects them like production.
  const demoAcq = useDemoAcquisitions();
  const isDemo = isDemoModeClient();
  const demoDone = isDemo ? demoCompletedItems(demoAcq) : [];
  const demoActive = demoInProgressActivityItems(useDemoInProgress());
  const allCompleted = [...demoDone, ...completed];

  const activeCount = running.length + demoActive.length;

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col gap-5">
      <section className="m2-card">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {activeCount > 0 ? <span className="m2-pulse" aria-hidden="true" /> : null}
            <h2 className="m2-card-title">正在处理</h2>
          </div>
          <span className="m2-badge m2-tabular">{activeCount} 项</span>
        </div>
        {activeCount === 0 ? (
          <p className="m-0 border-t border-[var(--m2-rule-subtle)] pt-3.5 text-[13px] text-[var(--m2-ink-3)]">
            当前没有正在处理的任务。
          </p>
        ) : (
          <div className="divide-y divide-[var(--m2-rule-subtle)] border-t border-[var(--m2-rule-subtle)]">
            {demoActive.map((item) => (
              <DemoRunningRow item={item} key={item.id} />
            ))}
            {running.map((run) => (
              <RunningRow run={run} storageId={storageId} key={run.runId} />
            ))}
          </div>
        )}
      </section>

      <CollapsibleSection title="排队中" count={queued.length} defaultOpen>
        {queued.length === 0 ? (
          <p className="m-0 pt-0.5 text-[13px] text-[var(--m2-ink-3)]">没有排队的任务。</p>
        ) : (
          <div className="divide-y divide-[var(--m2-rule-subtle)]">
            {queued.map((run) => (
              <QueuedRow run={run} key={run.runId} />
            ))}
          </div>
        )}
      </CollapsibleSection>

      <CollapsibleSection title="刚刚完成" count={allCompleted.length} note="仅本次浏览" defaultOpen>
        {allCompleted.length === 0 ? (
          <p className="m-0 pt-0.5 text-[13px] text-[var(--m2-ink-3)]">
            本次浏览还没有完成的任务，更早历史可在
            <Link
              href={storageId ? `/feed?w=${encodeURIComponent(storageId)}` : "/feed"}
              className="mx-1 text-[var(--m2-accent-text)] hover:underline"
            >
              片源动态记录
            </Link>
            查看。
          </p>
        ) : (
          <div className="divide-y divide-[var(--m2-rule-subtle)]">
            {allCompleted.map((item) => (
              <CompletedRow item={item} key={item.workflowRunId} />
            ))}
          </div>
        )}
      </CollapsibleSection>
    </div>
  );
}

function PosterThumb({
  posterPath,
  title,
  tone,
}: {
  posterPath: string | null;
  title: string;
  tone: "info" | "muted" | "success" | "warn";
}) {
  const src = tmdbImageUrl(posterPath, "w342");
  if (src) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className="h-[68px] w-[46px] shrink-0 rounded-lg bg-[var(--m2-paper-2)] object-cover"
        src={src}
        alt=""
        loading="lazy"
      />
    );
  }
  const fallbackTone =
    tone === "success"
      ? "bg-[var(--m2-ok-soft)] text-[var(--m2-accent-text)]"
      : tone === "warn"
        ? "bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]"
        : "bg-[var(--m2-paper-3)] text-[var(--m2-ink-2)]";
  return (
    <span
      className={`inline-flex h-[68px] w-[46px] shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${fallbackTone}`}
    >
      {title.slice(0, 2)}
    </span>
  );
}

/** 「第 1/2 季」, or 「换源」 for a replace run (title-level). */
function seasonLabel(run: ActivityActiveRun): string {
  return activeRunLabel({ ...run, seasonNumbers: run.seasonNumbers ?? [] });
}

function RunningRow({ run, storageId }: { run: ActivityActiveRun; storageId?: string | undefined }) {
  const percent = Math.max(3, Math.min(100, run.progress?.percent ?? 3));
  const headline =
    run.progress?.needed && run.progress.needed > 0
      ? `已确认 ${run.progress.obtained ?? 0} / ${run.progress.needed} 集`
      : null;
  const sub = seasonLabel(run);
  return (
    <Link
      className="group flex items-start gap-3.5 py-3.5 last:pb-0 no-underline transition-colors"
      href={showHref(run.tmdbId, "library", storageId, run.type)}
    >
      <PosterThumb posterPath={run.posterPath} title={run.title} tone="info" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <strong className="truncate text-sm font-semibold text-[var(--m2-ink)] transition-colors group-hover:text-[var(--m2-accent-text)]">
              {run.title}
            </strong>
            {sub ? <span className="text-xs text-[var(--m2-ink-2)]">{sub}</span> : null}
          </div>
          {headline ? (
            <span className="m2-tabular shrink-0 text-xs font-medium text-[var(--m2-accent-text)]">
              {headline}
            </span>
          ) : null}
        </div>
        <div
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m2-progress-track)]"
        >
          <div
            className="h-full rounded-full bg-[var(--m2-accent)] transition-[width] duration-300"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
          <Loader2 size={13} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden />
          <Ticker text={run.progress?.activity ?? "正在准备…"} />
        </div>
      </div>
    </Link>
  );
}

function Ticker({ text }: { text: string }) {
  return (
    <div className="min-w-0 flex-1 truncate text-xs text-[var(--m2-ink-2)]" aria-live="polite" title={text}>
      {text}
    </div>
  );
}

type DemoActivityItem = ReturnType<typeof demoInProgressActivityItems>[number];

/** Demo-only 获取中 row: clock-driven progress, no DB run (not a link). Mirrors
 *  RunningRow's poster + progress bar + step layout. */
function DemoRunningRow({ item }: { item: DemoActivityItem }) {
  const percent = Math.max(3, Math.min(100, item.progress));
  return (
    <div className="flex items-start gap-3.5 py-3.5 last:pb-0">
      <PosterThumb posterPath={item.posterPath} title={item.title} tone="info" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <strong className="truncate text-sm font-semibold text-[var(--m2-ink)]">{item.title}</strong>
        </div>
        <div
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--m2-progress-track)]"
        >
          <div
            className="h-full rounded-full bg-[var(--m2-accent)] transition-[width] duration-300"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
          <Loader2 size={13} className="shrink-0 animate-spin text-[var(--m2-accent-text)]" aria-hidden />
          <Ticker text={item.step} />
        </div>
      </div>
    </div>
  );
}

function QueuedRow({ run }: { run: ActivityActiveRun }) {
  const sub = seasonLabel(run);
  return (
    <div className="flex items-center gap-3.5 py-3.5 first:pt-0 last:pb-0">
      <PosterThumb posterPath={run.posterPath} title={run.title} tone="muted" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <strong className="truncate text-sm font-semibold text-[var(--m2-ink)]">{run.title}</strong>
            {sub ? <span className="text-xs text-[var(--m2-ink-2)]">{sub}</span> : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className="m2-badge m2-tabular text-[11px]">
              <Clock3 size={11} aria-hidden />
              第 {run.queuePosition} 位{run.missingCount > 0 ? ` · 缺 ${run.missingCount} 集` : ""}
            </span>
          </div>
        </div>
        <div className="shrink-0">
          <CancelButton runId={run.runId} title={run.title} kind={run.kind} />
        </div>
      </div>
    </div>
  );
}

function completedPillLabel(status: ActivityCompletedItem["status"]): string {
  switch (status) {
    case "no_coverage":
      return "暂无资源";
    case "partial":
      return "部分入库";
    case "failed":
      return "获取失败";
    case "retrying":
      return "重试中…";
    case "replaced":
      return "已换源";
    default:
      return "已入库";
  }
}

function CompletedRow({ item }: { item: ActivityCompletedItem }) {
  const ok =
    item.status === "complete" || item.status === "acquired" || item.status === "airing" || item.status === "replaced";
  const failed = item.status === "failed";
  return (
    <div className="flex items-center gap-3.5 py-3.5 first:pt-0 last:pb-0">
      <PosterThumb posterPath={item.posterPath} title={item.title} tone={ok ? "success" : "warn"} />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <strong className="truncate text-sm font-semibold text-[var(--m2-ink)]">{item.title}</strong>
            {item.seasonLabel ? <span className="text-xs text-[var(--m2-ink-2)]">{item.seasonLabel}</span> : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className={`m2-badge text-[11px] ${ok ? "m2-badge-ok" : "m2-badge-warn"}`}>
              {ok ? <CheckCircle2 size={11} aria-hidden /> : <TriangleAlert size={11} aria-hidden />}
              {completedPillLabel(item.status)}
            </span>
            {item.sizeText ? (
              <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{item.sizeText}</span>
            ) : null}
          </div>
        </div>
        {failed ? (
          <div className="shrink-0">
            <RetryButton runId={item.workflowRunId} title={item.title} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function RetryButton({ runId, title }: { runId: string; title: string }) {
  const [busy, setBusy] = useState(false);

  const retry = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/activity/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const result = (await res.json()) as {
        status?: string;
        reason?: RetryRefusalReason;
        message?: string;
      };
      if (result.status !== "retried") {
        // Distinguish the refusal causes. "可能已在处理" is wrong — and
        // misleading — for a patrol run: patrols are not queue-claimable, so they
        // can never be retried this way; the user should re-trigger a patrol.
        window.alert(
          result.reason === "discovery_unavailable" && result.message ? result.message
          : result.reason === "kind_not_retriable"
            ? `「${title}」是巡检任务，不能单独重试。请在设置里触发一次巡检，或等待下一次自动巡检。`
            : `「${title}」无法重试（可能已在处理）。`,
        );
      }
      // The next poll reconciles: the run re-appears in 排队中/获取中.
    } catch {
      window.alert("重试失败，请稍后再试。");
    } finally {
      // Always release the spinner — a "not_retriable" (or any non-error) response
      // must not leave the button stuck busy until a full page refresh.
      setBusy(false);
    }
  };

  if (busy) {
    return (
      <span className="inline-flex h-8 w-8 items-center justify-center text-[var(--m2-ink-2)]">
        <Loader2 size={14} className="animate-spin" aria-hidden />
      </span>
    );
  }
  return (
    <Button type="button" variant="secondary" size="sm" aria-label={`重试获取 ${title}`} onClick={retry}>
      <RotateCcw size={13} aria-hidden />
      重试
    </Button>
  );
}

/** What the cancel control says. A queued acquisition takes its title out of the
 *  library with it; a replace run only drops this attempt — the library stays, and the
 *  swap waits for the next patrol (a patrol-queued replace run may carry only 待换
 *  episodes and no message, so the note speaks of the swap). */
export function cancelCopy(kind: RunKind): { action: string; confirm: string; note: string | null } {
  return kind === "replace_request"
    ? { action: "取消这次换源", confirm: "取消这次换源", note: "等下次巡检再换" }
    : { action: "取消获取", confirm: "取消并移出", note: null };
}

function CancelButton({ runId, title, kind }: { runId: string; title: string; kind: RunKind }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const copy = cancelCopy(kind);

  const cancel = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/activity/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const result = (await res.json()) as { status?: string };
      if (result.status !== "cancelled") {
        window.alert(`「${title}」已开始处理，无法取消。`);
      }
    } catch {
      window.alert("取消失败，请重试。");
    }
    // The next poll reconciles the list (removed if cancelled, or shown running).
  };

  if (busy) {
    return (
      <span className="inline-flex h-8 w-8 items-center justify-center text-[var(--m2-ink-2)]">
        <Loader2 size={14} className="animate-spin" aria-hidden />
      </span>
    );
  }
  if (confirming) {
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {copy.note ? <span className="text-[11px] text-[var(--m2-ink-3)]">{copy.note}</span> : null}
        <Button type="button" variant="danger" size="sm" className="h-8 px-3 text-xs" onClick={cancel}>
          {copy.confirm}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 px-2.5 text-xs"
          onClick={() => setConfirming(false)}
        >
          留着
        </Button>
      </div>
    );
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="h-8 w-8 text-[var(--m2-ink-3)] hover:text-[var(--m2-danger)]"
      aria-label={`${copy.action} ${title}`}
      onClick={() => setConfirming(true)}
    >
      <X size={15} aria-hidden />
    </Button>
  );
}

function CollapsibleSection({
  title,
  count,
  note,
  defaultOpen,
  children,
}: {
  title: string;
  count: number;
  note?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen ?? true);
  return (
    <section className="m2-card">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent p-0 text-left"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="inline-flex items-center gap-2 text-base font-semibold tracking-tight text-[var(--m2-ink)]">
          {open ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
          {title}
          {note ? (
            <span className="text-xs font-normal text-[var(--m2-ink-3)]">{note}</span>
          ) : null}
        </span>
        <span className="m2-badge m2-tabular shrink-0">{count} 项</span>
      </button>
      {open ? <div className="mt-3.5 border-t border-[var(--m2-rule-subtle)] pt-3">{children}</div> : null}
    </section>
  );
}
