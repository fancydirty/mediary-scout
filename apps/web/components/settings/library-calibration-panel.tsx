"use client";

import { useEffect, useState } from "react";
import { ChevronRight, FolderSync, RefreshCw } from "lucide-react";
import { getVirtualEmbyBackfillStatusAction, startVirtualEmbyBackfillAction } from "../../app/actions";
import type { VirtualEmbyBackfillJobSnapshot as Job } from "../../lib/virtual-emby-backfill-runner";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";

const operation = { full: "全库校准", title: "单片校准", daily: "自动轮查" };

export function describeCalibration(job: Job | null) {
  if (job?.status === "running") {
    const name = operation[job.mode ?? "full"];
    if (!job.totalSeasons) return name + "正在准备…";
    if (job.scannedSeasons === job.totalSeasons) return "正在保存校准结果…";
    return name + "进行中 · " + job.scannedSeasons + " / " + job.totalSeasons;
  }
  if (job?.status === "failed") return "上次校准未完成，稍后可重试。";
  const report = job?.summary;
  if (!report) return "每日巡检后自动轮查。校准只核对已有文件，不删除、不重新下载。";
  if (!job.totalSeasons) return "当前没有可校准的片源。";
  const changes = [
    report.correctedFolders && "修正 " + report.correctedFolders + " 个目录",
    report.indexed && "找回 " + report.indexed + " 份片源",
    report.reassigned && "纠正 " + report.reassigned + " 处集号",
    report.removedFiles && "移除 " + report.removedFiles + " 条失效引用",
  ].filter(Boolean);
  if (!changes.length && !report.uncertain) changes.push("片源没有变化");
  if (report.uncertain) changes.push(report.uncertain + " 项待复查");
  return ["已核对 " + report.folders + " 个目录", ...changes].join(" · ");
}

export function LibraryCalibrationPanel({ initial }: { initial: Job | null }) {
  const router = useRouter();
  const [job, setJob] = useState(initial);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState("");
  const running = job?.status === "running";
  const summary = job?.summary;
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await getVirtualEmbyBackfillStatusAction();
        if (cancelled) return;
        if (!result.ok || !result.snapshot) throw new Error("status unavailable");
        setJob(result.snapshot);
        setMessage("");
        if (result.snapshot.status !== "running") {
          router.refresh();
          return;
        }
      } catch {
        if (cancelled) return;
        setMessage("暂时无法读取进度，正在重试。");
      }
      timer = setTimeout(() => void refresh(), 2000);
    }
    timer = setTimeout(() => void refresh(), 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [running, router]);

  async function start() {
    if (starting || running) return;
    setStarting(true);
    setMessage("");
    try {
      const result = await startVirtualEmbyBackfillAction();
      if (!result.ok || !result.snapshot) {
        setMessage(result.message ?? "未能开始校准，请稍后重试。");
        return;
      }
      setJob(result.snapshot);
    } catch {
      setMessage("暂时无法连接主机，请稍后重试。");
    } finally {
      setStarting(false);
    }
  }

  return (
    <section id="library-calibration" className="m2-card m2-form-col">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 basis-64 grow">
          <h2 className="m2-card-title">
            <FolderSync size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
            片库校准
          </h2>
          <p className="m2-card-note m2-tabular mt-1" role="status">
            {describeCalibration(job)}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => void start()}
          disabled={starting || running}
        >
          <RefreshCw size={14} aria-hidden className={starting || running ? "motion-safe:animate-spin" : ""} />
          {starting ? "正在准备…" : running ? "校准中" : "校准全库"}
        </Button>
      </div>
      {running && job.totalSeasons > 0 && (
        <div
          role="progressbar"
          aria-label="片库校准"
          aria-valuenow={job.scannedSeasons}
          aria-valuemin={0}
          aria-valuemax={job.totalSeasons}
          className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-[var(--m2-progress-track)]"
        >
          <div
            className="h-full rounded-full bg-[var(--m2-accent)] motion-safe:transition-[width]"
            style={{ width: String(Math.min(100, (100 * job.scannedSeasons) / job.totalSeasons)) + "%" }}
          />
        </div>
      )}
      {job?.status === "completed" && summary && (
        <div className="mt-2 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          {job.finishedAt && (
            <span>
              {operation[job.mode ?? "full"]} ·{" "}
              <time dateTime={job.finishedAt}>
                {new Date(job.finishedAt).toLocaleString("zh-CN", {
                  timeZone: "Asia/Shanghai",
                  month: "numeric",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                  hourCycle: "h23",
                })}
              </time>
            </span>
          )}
          {summary.notes.length > 0 && (
            <details className="group mt-2">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 font-medium text-[var(--m2-warn)] [&::-webkit-details-marker]:hidden">
                <ChevronRight size={13} className="group-open:rotate-90" aria-hidden />
                查看待复查项
              </summary>
              <ul className="m-0 mt-2 max-h-52 space-y-1 overflow-auto pl-5">
                {summary.notes.map((text, i) => (
                  <li key={i} className="break-words">
                    {text}
                  </li>
                ))}
              </ul>
              <p className="m-0 mt-2">未能确认的记录会保留，后续轮查会再次核对。</p>
            </details>
          )}
        </div>
      )}
      {message && (
        <p className="m2-pref-note mt-2" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}
