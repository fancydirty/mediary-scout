"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, Radar } from "lucide-react";
import type { ManualPatrolResponse } from "../lib/manual-patrol";
import { useNextSweep } from "../lib/use-next-sweep";
import { dispatchActivityRefresh } from "./cinema-overlay-context";
import { Button } from "./ui/button";

const beijingSweepTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

/** 手动触发一次全量巡检（force：不占用定时计划）。 */
export function PatrolNowButton({ initialLastSweepAt, times, initialTime }: {
  initialLastSweepAt: string | null;
  times: string[];
  initialTime: string;
}) {
  const nextSlot = useNextSweep(times, initialTime);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [lastSweepAt, setLastSweepAt] = useState(initialLastSweepAt);
  const [watchAttempt, setWatchAttempt] = useState(0);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 6000);
    return () => clearTimeout(timer);
  }, [note]);

  useEffect(() => {
    if (watchAttempt === 0) return;
    const controller = new AbortController();
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch("/api/patrol/now", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("巡检状态不可用");
        const data = (await response.json()) as { running?: boolean; lastCompletedAt?: string | null } | null;
        if (controller.signal.aborted) return;
        if (typeof data?.running !== "boolean" || (data.lastCompletedAt !== null && typeof data.lastCompletedAt !== "string")) {
          throw new Error("巡检状态响应无效");
        }
        failures = 0;
        setLastSweepAt(data.lastCompletedAt);
        if (!data.running) return;
      } catch {
        failures += 1;
        if (controller.signal.aborted || failures >= 3) return;
      }
      timer = setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [watchAttempt]);

  const watchPatrol = () => {
    dispatchActivityRefresh();
    setWatchAttempt((attempt) => attempt + 1);
  };

  const run = async () => {
    setBusy(true);
    setNote(null);
    try {
      // Use fetch rather than Next's Server Action queue so a slow request
      // cannot block links or navigation elsewhere in the app.
      const response = await fetch("/api/patrol/now", { method: "POST" });
      const data = (await response.json()) as Partial<ManualPatrolResponse> | null;
      if (typeof data?.message !== "string" || !data.message.trim()) {
        throw new Error("巡检请求返回了无效的响应");
      }
      if (response.ok && data.success === true) {
        const accepted = ("started" in data && data.started === true) || ("alreadyRunning" in data && data.alreadyRunning === true);
        if (!accepted) throw new Error("巡检请求缺少启动回执");
        setNote(`✅ ${data.message}`);
        watchPatrol();
      } else {
        setNote(`❌ ${data.message}`);
      }
    } catch {
      // The request may have reached the server even though its receipt did not.
      setNote("⚠️ 无法确认巡检是否启动，请先查看右上角任务队列。");
      watchPatrol();
    } finally {
      setBusy(false);
    }
  };

  const lastTimestamp = lastSweepAt ? Date.parse(lastSweepAt) : Number.NaN;
  const lastLabel = Number.isFinite(lastTimestamp) ? beijingSweepTime.format(lastTimestamp) : "尚未巡检";
  return (
    <>
      <div className="inline-flex flex-wrap items-center gap-3">
        <Button type="button" variant="primary" size="sm" onClick={() => void run()} disabled={busy}>
          {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Radar size={14} aria-hidden />}
          {busy ? "正在启动…" : "立即巡检"}
        </Button>
        <span className="text-xs text-[var(--m2-ink-3)]">手动巡检不占用定时计划</span>
        <span role="status" className={note ? "text-xs text-[var(--m2-ink-2)]" : "sr-only"}>{note}</span>
      </div>
      <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">上次巡检 {lastLabel} · 下次巡检 {nextSlot}</span>
    </>
  );
}
