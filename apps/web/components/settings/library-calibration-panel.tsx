"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, ScanSearch } from "lucide-react";
import { cancelVirtualEmbyBackfillAction, getVirtualEmbyBackfillStatusAction, startVirtualEmbyBackfillAction } from "../../app/actions";
import type { VirtualEmbyBackfillJobSnapshot as Job } from "../../lib/virtual-emby-backfill-runner";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Row, SettingsDialog, State } from "./companion-ui";

const operation = { full: "全库校准", title: "单片校准", daily: "自动轮查" };

export function describeCalibration(job: Job | null) {
  if (job?.status === "running") {
    const name = operation[job.mode ?? "full"];
    if (!job.totalSeasons) return name + "正在准备…";
    if (job.scannedSeasons === job.totalSeasons) return "正在保存校准结果…";
    return name + "进行中 · " + job.scannedSeasons + " / " + job.totalSeasons;
  }
  if (job?.status === "failed") return job.fatalError?.includes("中断") ? "上次校准已中止，原记录保留。" : "上次校准未完成，稍后可重试。";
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

function calibrationStartLabel(starting: boolean, running: boolean, status: string | undefined): string {
  if (starting) return "正在准备…";
  if (running) return "校准中";
  if (status === "completed") return "重新校准";
  return "校准全库";
}

export function LibraryCalibrationPanel({ initial }: { initial: Job | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [job, setJob] = useState(initial);
  const [stoppingLeaseId, setStoppingLeaseId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [actionError, setActionError] = useState("");
  const [pollError, setPollError] = useState("");
  const running = job?.status === "running";
  const stopping = running && stoppingLeaseId !== null && stoppingLeaseId === job?.leaseId;
  const summary = job?.summary;
  const message = actionError || pollError;

  useEffect(() => {
    if (starting || (!open && !running)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await getVirtualEmbyBackfillStatusAction();
        if (cancelled) return;
        if (!result.ok || !result.snapshot) throw new Error("status unavailable");
        setJob(result.snapshot);
        setPollError("");
        if (result.snapshot.status !== "running") {
          setStoppingLeaseId(null);
          if (running) router.refresh();
          return;
        }
        if (stoppingLeaseId && result.snapshot.leaseId !== stoppingLeaseId) {
          setStoppingLeaseId(null);
        }
      } catch {
        if (cancelled) return;
        setPollError("暂时无法读取进度，正在重试。");
      }
      timer = setTimeout(() => void refresh(), 2000);
    }
    if (running) timer = setTimeout(() => void refresh(), 1000);
    else void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, running, router, starting, stoppingLeaseId]);

  async function start() {
    if (starting || running) return;
    setStarting(true);
    setActionError("");
    setPollError("");
    try {
      const result = await startVirtualEmbyBackfillAction();
      if (!result.ok || !result.snapshot) {
        setActionError(result.message ?? "未能开始校准，请稍后重试。");
        return;
      }
      setStoppingLeaseId(null);
      setJob(result.snapshot);
    } catch {
      setActionError("暂时无法连接主机，请稍后重试。");
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    if (!job?.leaseId || !running || stopping) return;
    const leaseId = job.leaseId;
    setStoppingLeaseId(leaseId);
    setActionError("");
    try {
      const result = await cancelVirtualEmbyBackfillAction(leaseId);
      if (result.ok) return;
      setActionError(result.message ?? "未能中止校准。");
    } catch { setActionError("暂时无法连接主机，请稍后重试。"); }
    setStoppingLeaseId(current => current === leaseId ? null : current);
  }

  return <>
    <Row id="library-calibration" openOnHash name="校准片库" icon={ScanSearch} onClick={() => setOpen(true)}
      hint={job && job.status !== "idle" ? describeCalibration(job) : "核对网盘文件与片库的对应关系。"}>
      {running && <State busy>校准中</State>}
    </Row>
    {open && <SettingsDialog title="校准片库" onClose={() => { setOpen(false); setActionError(""); }} footer={<>
      {running && <Button variant="ghost" disabled={stopping || !job.leaseId} onClick={stop}>
        {stopping ? "正在中止…" : "中止校准"}
      </Button>}
      <Button onClick={start} disabled={starting || running}>
        {(starting || running) && <LoaderCircle size={15} className="animate-spin" />}
        {calibrationStartLabel(starting, running, job?.status)}
      </Button>
    </>}>
      <p className="text-ink-2">核对已有目录和可播文件，修正片库引用，不删除网盘文件，也不会重新下载。</p>
      {job && job.status !== "idle" && <p role="status" className={"notice " +
        (job.status === "failed" || summary?.uncertain ? "warn" : running ? "" : "ok")}>{describeCalibration(job)}</p>}
      {running && job.totalSeasons > 0 && <progress aria-label="片库校准" className="mt-4 h-1.5 w-full accent-accent"
        max={job.totalSeasons} value={job.scannedSeasons} />}
      {job?.finishedAt && <p className="m2-pref-note">{operation[job.mode ?? "full"]} · <time dateTime={job.finishedAt}>
        {new Date(job.finishedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric",
          day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
      </time></p>}
      {!!summary?.notes.length && <>
        <h4 className="mt-4">待复查项</h4>
        <ul className="mt-2 space-y-1 text-[13px]">
          {summary.notes.map((note, i) => <li key={i}>{note}</li>)}
        </ul>
        <p className="m2-pref-note">未能确认的记录会保留，后续轮查会再次核对。</p>
      </>}
      {message && <p role="alert" className="notice warn">{message}</p>}
    </SettingsDialog>}
  </>;
}
