"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, Radar } from "lucide-react";
import type { ManualPatrolResponse } from "../lib/manual-patrol";
import { dispatchActivityRefresh } from "./cinema-overlay-context";
import { Button } from "./ui/button";

export type PatrolStatus = { running: boolean; lastCompletedAt: string | null };

function patrolButtonLabel(state: { unknown: boolean; checking: boolean; busy: boolean; running: boolean }): string {
  if (state.unknown) return "检查巡检状态";
  if (state.checking) return "正在检查…";
  if (state.busy) return "正在启动…";
  if (state.running) return "正在巡检…";
  return "立即巡检";
}

/** Manual runs never consume scheduled slots. */
export function PatrolNowButton({ running, onStatus, onNote }: {
  running: boolean; onStatus: (status: PatrolStatus) => void; onNote: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [checking, setChecking] = useState(false);
  const [watchAttempt, setWatchAttempt] = useState(running ? 1 : 0);
  const [lastRunning, setLastRunning] = useState(running);
  if (running !== lastRunning) {
    setLastRunning(running);
    if (running) setWatchAttempt((attempt) => attempt + 1);
  }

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
        setChecking(false);
        setUnknown(false);
        onStatus({ running: data.running, lastCompletedAt: data.lastCompletedAt });
        if (!data.running) return;
      } catch {
        failures += 1;
        if (controller.signal.aborted) return;
        if (failures >= 3) {
          setChecking(false);
          setUnknown(true);
          onNote("暂时无法确认巡检状态，请重新检查。");
          return;
        }
      }
      timer = setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [watchAttempt, onStatus, onNote]);

  const watchPatrol = () => {
    dispatchActivityRefresh();
    setWatchAttempt((attempt) => attempt + 1);
  };

  const run = async () => {
    if (unknown) { setUnknown(false); setChecking(true); onNote(""); watchPatrol(); return; }
    if (busy || checking || running) return;
    setBusy(true);
    onNote("");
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
        onNote(data.message);
        watchPatrol();
      } else {
        onNote(data.message);
      }
    } catch {
      // The request may have reached the server even though its receipt did not.
      onNote("无法确认巡检是否启动，请先查看右上角任务队列。");
      watchPatrol();
    } finally {
      setBusy(false);
    }
  };

  const showSpinner = busy || checking || (running && !unknown);
  return <Button type="button" className="button" title="手动巡检不占用定时计划"
    onClick={() => void run()} disabled={showSpinner}>
    {showSpinner ? <LoaderCircle size={16} className="animate-spin" aria-hidden /> : <Radar size={17} aria-hidden />}
    {patrolButtonLabel({ unknown, checking, busy, running })}
  </Button>;
}
