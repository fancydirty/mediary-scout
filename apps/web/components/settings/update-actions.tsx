"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { Film } from "lucide-react";
import { useRouter } from "../../lib/use-router";
import { Picker, Row, SettingsDialog } from "./companion-ui";
import { checkForUpdatesAction, saveAutoUpdateAction, startUpdateAction } from "../../app/update-actions";
import { AUTO_UPDATE_HOURS } from "../../lib/auto-update-schedule";
import { copyText } from "../../lib/copy-text";
import { ACTIVE_UPDATER_PHASES as ACTIVE } from "../../lib/update-state";
import type { UpdaterStatus } from "../../lib/updater-client";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

const PROGRESS: Record<string, number> = { waiting: 5, backing_up: 15, building: 50, switching: 80, verifying: 92 };

export function UpdateNowButton({ tag, initial }: { tag: string | null; initial: UpdaterStatus }) {
  const [status, setStatus] = useState<UpdaterStatus | null>(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  const running = status ? ACTIVE.has(status.phase) : false;
  // The script waits again right before the swap (phase "waiting" after "building");
  // never let the bar move backwards.
  const shown = useRef(0);
  if (status) shown.current = Math.max(shown.current, PROGRESS[status.phase] ?? 10);

  useEffect(() => {
    if (!running) return;
    let sawDown = false;
    let stopped = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const response = await fetch("/api/update/status", { cache: "no-store" });
          if (!response.ok) throw new Error(String(response.status));
          const next = ((await response.json()) as { updater: UpdaterStatus | null }).updater;
          if (stopped) return;
          const step = nextPollStep(next, sawDown);
          if (step === "reload") window.location.reload();
          else if (step === "wait") {
            // The updater did not answer (it may be restarting): keep the bar and keep polling.
            sawDown = true;
            setMessage("正在重启…");
          } else {
            // The updater answered again: drop any "正在重启…" / click override so its own
            // step text ("正在构建新版本…" 等) shows.
            setMessage("");
            setStatus(next);
          }
        } catch {
          if (stopped) return;
          sawDown = true;
          setMessage("正在重启…");
        }
      })();
    }, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [running]);

  if (running && status) {
    return (
      <div className="release-progress" role="status">
        <div className="text-xs text-[var(--m2-ink-2)]">{message || status.message}</div>
        <div
          role="progressbar"
          aria-valuenow={shown.current}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-2 w-full overflow-hidden rounded-full bg-[var(--m2-progress-track)]"
        >
          <div
            className="h-full rounded-full bg-[var(--m2-accent)] transition-[width] duration-300"
            style={{ width: `${shown.current}%` }}
          />
        </div>
      </div>
    );
  }
  if (!tag) return null;
  return (
    <div className="release-start">
      <Button
        type="button"
        variant="primary"
        className="button"
        disabled={pending}
        onClick={() => {
          startTransition(async () => {
            await startUpdateAction(tag).then(
              (result) => {
                // Started, or "busy": another tab or a scheduled update already started one.
                // Either way switch to the progress card and let the poller fetch the real
                // step text ("正在构建新版本…" 等). Not router.refresh(): this component keeps
                // its state across a refresh, and with no tag it would render nothing.
                if (result.ok || result.reason === "busy") {
                  setMessage("");
                  setStatus({
                    ...(status ?? emptyStatus()),
                    phase: "waiting",
                    message: result.ok ? "准备更新…" : "已经在更新了，正在读取进度…",
                  });
                  return;
                }
                setMessage(result.message);
              },
              () => setMessage("连不上更新助手，稍后再试。"),
            );
          });
        }}
      >
        立即更新
      </Button>
      {message ? <span className="text-xs text-[var(--m2-ink-2)]">{message}</span> : null}
    </div>
  );
}

/** 「每天自动更新」 and its hour (Beijing time). Every change saves both values at once. */
export function AutoUpdateSwitch({ initial, canRetry = true }: {
  initial: { enabled: boolean; time: string; paused?: boolean };
  canRetry?: boolean;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [time, setTime] = useState(initial.time);
  const [note, setNote] = useState("");
  const [pending, startTransition] = useTransition();

  const save = (next: { enabled: boolean; time: string }) => {
    const previous = { enabled, time };
    setEnabled(next.enabled);
    setTime(next.time);
    setNote("");
    startTransition(async () => {
      try {
        const result = await saveAutoUpdateAction(next.enabled, next.time);
        setNote(result.message);
        if (!result.ok) {
          setEnabled(previous.enabled);
          setTime(previous.time);
        }
      } catch {
        setNote("没保存上，稍后再试。");
        setEnabled(previous.enabled);
        setTime(previous.time);
      }
    });
  };

  return <>
    <Row name="每日自动更新" hint="按北京时间检查，有获取任务在进行时会等它结束。同版本连续两次失败后暂停。">
      <Switch checked={enabled} disabled={pending} onCheckedChange={checked => save({ enabled: checked, time })} aria-label="每日自动更新" />
    </Row>
    {enabled && <Row name="检查时间">
      <Picker label="自动更新的时间（北京时间）" options={AUTO_UPDATE_HOURS.map(hour => [hour, hour] as const)}
        value={time} disabled={pending} onChange={next => save({ enabled, time: next })} />
    </Row>}
    {initial.paused && enabled && <p className="notice warn" role="status">
      {canRetry ? "此版本已暂停自动更新。点「立即更新」重试并恢复。" : "此版本已暂停自动更新。请先恢复更新助手或处理当前异常后重试。"}
    </p>}
    {note && <p className="m2-pref-note" role="status">{note}</p>}
  </>;
}

export function ReleaseNotes({ children }: { children: ReactNode }) {
  const [open, show] = useState(false);
  return <>
    <Row name="更新日志" icon={Film} onClick={() => show(true)} />
    {open && <SettingsDialog title="更新日志" onClose={() => show(false)}>{children}</SettingsDialog>}
  </>;
}

export function UpdateFailure({ message, log }: { message: string; log: string }) {
  const [open, show] = useState(false);
  return <div className="notice warn" data-tone="warn">
    <p>{message}</p>
    {log && <button type="button" className="textbtn shrink-0" onClick={() => show(true)}>查看详情</button>}
    {open && <SettingsDialog title="更新详情" onClose={() => show(false)}>
      <pre className="whitespace-pre-wrap break-all text-xs">{log}</pre>
    </SettingsDialog>}
  </div>;
}

function checkButtonLabel(pending: boolean, failed: boolean): string {
  if (pending) return "检查中…";
  if (failed) return "重新检查";
  return "检查更新";
}

function copyButtonLabel(copied: boolean | undefined): string {
  if (copied === true) return "已复制";
  if (copied === false) return "复制失败，请手动复制";
  return "复制命令";
}

export function CheckUpdatesButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [failed, fail] = useState(false);
  return <Button className="button" disabled={pending} onClick={() => startTransition(async () => {
    fail(false);
    try { await checkForUpdatesAction(); router.refresh(); }
    catch { fail(true); }
  })}>{checkButtonLabel(pending, failed)}</Button>;
}

export function CopyCommandButton({ command }: { command: string }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <Button
      type="button"
      className="button"
      onClick={() => {
        void copyText(command).then((ok) => {
          setCopied(ok);
          if (ok) window.setTimeout(() => setCopied(undefined), 1500);
        });
      }}
    >
      {copyButtonLabel(copied)}
    </Button>
  );
}

/** What the progress poller does with one /api/update/status answer. A null status is
 *  not "done": the updater may be restarting, and clearing the status would unmount the
 *  poller, which would then never reload the page. */
export function nextPollStep(next: UpdaterStatus | null, sawDown: boolean): "reload" | "wait" | "show" {
  if (!next) return "wait";
  if (sawDown || !ACTIVE.has(next.phase)) return "reload";
  return "show";
}

function emptyStatus(): UpdaterStatus {
  return { phase: "idle", targetTag: null, fromCommit: null, startedAt: null, finishedAt: null, message: "", logTail: "" };
}
