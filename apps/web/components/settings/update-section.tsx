import { connection } from "next/server";
import { isDemoMode } from "../../lib/demo-mode";
import { AUTO_UPDATE_FAIL_STREAK_SETTING_KEY, getAutoUpdateSettings, getCurrentAccountId, getWorkflowRepository, parseAutoUpdateFailStreak, resolveIsDesktop } from "../../lib/workflow-runtime";
import { ACTIVE_UPDATER_PHASES, type UpdateView } from "../../lib/update-state";
import { humanizeReleaseNoteText, PUBLIC_RELEASE_NOTES_PAGE } from "../../lib/release-version";
import { loadUpdateView } from "../../lib/update-view-server";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import type { UpdaterPhase, UpdaterStatus } from "../../lib/updater-client";
import { isAutoUpdatePaused } from "../../lib/auto-update-schedule";
import { canManageCinema } from "../../lib/sync/access";
import { getTelemetrySettingsView } from "../../lib/diagnostics/pulse";
import { ActiveSettingsContent } from "../settings-tabs";
import { ReleaseBanner } from "./release-banner";
import { DesktopDownloadPreference, DesktopUpdateControls } from "../desktop-update";
import { DiagnosticsSection, type DiagnosticsViewProps } from "./diagnostics-controls";
import { AutoUpdateSwitch, CheckUpdatesButton, CopyCommandButton, UpdateNowButton, ReleaseNotes, UpdateFailure } from "./update-actions";

const MIGRATE_COMMAND = "./scripts/deploy.sh";

const KIND_LABEL = { add: "新增", improve: "改进", fix: "修复" } as const;

export async function UpdateSection() {
  await connection();
  if (isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const desktop = resolveIsDesktop();
  const repo = getWorkflowRepository();
  const manager = !desktop && await canManageCinema(await getCurrentAccountId(), repo);
  const [view, auto, streak, diagnostics] = await Promise.all([
    loadUpdateView({ updaterStatus: manager }),
    manager ? getAutoUpdateSettings(repo) : { enabled: false, time: "04:00" },
    manager ? repo.getSetting(AUTO_UPDATE_FAIL_STREAK_SETTING_KEY).then(parseAutoUpdateFailStreak) : null,
    getTelemetrySettingsView(repo),
  ]);
  const paused = isAutoUpdatePaused(streak, view.available?.tag);
  return <UpdateTab view={view} desktop={desktop} manager={manager} autoUpdate={{ ...auto, paused }} diagnostics={diagnostics} />;
}

const KIND_BADGE_CLASS = {
  add: "bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]",
  improve: "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]",
  fix: "bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]",
} as const;

export function ReleaseBlock({ release }: { release: UpdateView["releases"][number] }) {
  return (
    <div className="border-t border-[var(--m2-rule-subtle)] py-4 first:border-t-0 first:pt-0 last:pb-0">
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <strong className="m2-tabular text-sm font-semibold text-[var(--m2-ink)]">{release.tag}</strong>
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{release.date}</span>
        {release.isCurrent ? <span className="m2-badge m2-badge-ok text-[11px]">当前</span> : null}
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {release.notes.map((note, index) => (
          <li key={`${index}:${note.text}`} className="flex items-start gap-2 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
            <span
              className={`mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-none ${KIND_BADGE_CLASS[note.kind]}`}
            >
              {KIND_LABEL[note.kind]}
            </span>
            <span className="min-w-0 flex-1">{humanizeReleaseNoteText(note.text)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function outcomeLabel(phase: UpdaterPhase): string {
  if (phase === "done") return "成功";
  if (phase === "rolled_back") return "已回滚";
  return "没成功";
}

export function formatUpdateFinishedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

export function ReleaseNotesContent({ releases }: { releases: UpdateView["releases"] }) {
  return <>
    {!releases.length && <p className="m2-pref-note">暂时查不到更新日志。</p>}
    {releases.slice(0, 10).map(release => <ReleaseBlock key={release.tag} release={release} />)}
    {releases.length > 10 && <a className="textbtn" href={PUBLIC_RELEASE_NOTES_PAGE} target="_blank" rel="noopener noreferrer">全部发布说明</a>}
  </>;
}

function updateStatusLabel(opts: {
  running: boolean;
  recovery: boolean;
  available: string | undefined;
  status: UpdateView["status"];
}): string {
  if (opts.running) return "更新中";
  if (opts.recovery) return "等待恢复";
  if (opts.available) return "可用更新 · " + opts.available;
  if (opts.status === "offline") return "暂时查不到新版本";
  if (opts.status === "unknown") return "无法确认是否最新";
  return "已是最新";
}

function renderUpdateBannerAction(opts: {
  manager: boolean;
  updater: UpdaterStatus | null;
  running: boolean;
  recovery: boolean;
  available: string | undefined;
  needsInstall: boolean;
}) {
  if (!opts.manager) return null;
  if (opts.updater && (opts.running || (opts.available && !opts.recovery))) {
    return <UpdateNowButton
      key={opts.updater.startedAt ?? opts.available}
      tag={opts.running ? null : (opts.available ?? null)}
      initial={opts.updater}
    />;
  }
  if (opts.needsInstall) return <CopyCommandButton command={MIGRATE_COMMAND} />;
  if (!opts.recovery) return <CheckUpdatesButton />;
  return null;
}

export function UpdateTab({ view, desktop, autoUpdate, manager = true, platform, diagnostics }: {
  view: UpdateView;
  desktop: boolean;
  autoUpdate: { enabled: boolean; time: string; paused?: boolean };
  manager?: boolean;
  platform?: "macos" | "windows" | null;
  diagnostics?: DiagnosticsViewProps | undefined;
}) {
  const updater = !desktop && manager ? view.updater : null;
  const running = !!updater && ACTIVE_UPDATER_PHASES.has(updater.phase);
  const failed = !!updater && (updater.phase === "rolled_back" || updater.phase === "failed");
  const recovery = !!(updater?.pendingRestore || updater?.needsManualRecovery || updater?.servingUnknown);
  const available = view.available?.tag;
  const needsInstall = !!available && manager && !view.updaterInstalled && !updater;
  const canManualRetry = Boolean(updater && !running && available && !recovery);
  const status = updateStatusLabel({ running, recovery, available, status: view.status });
  let resolvedPlatform = platform;
  if (resolvedPlatform === undefined) {
    if (process.platform === "win32") resolvedPlatform = "windows";
    else if (process.platform === "darwin") resolvedPlatform = "macos";
    else resolvedPlatform = null;
  }
  return <section id="system-update"><ActiveSettingsContent persist>
    <div className="setting-heading between"><h2>系统与更新</h2><small>{desktop ? "桌面版" : "自部署版"}</small></div>
    {desktop ? <DesktopUpdateControls label={view.current.label} status={view.status} tag={available} download={view.download}
      platform={resolvedPlatform} /> : <>
      <ReleaseBanner version={view.current.label} status={status}>
        {renderUpdateBannerAction({ manager, updater, running, recovery, available, needsInstall })}
      </ReleaseBanner>
      {manager && available && !updater && view.updaterInstalled && <p className="notice warn">更新助手暂时没有回应，稍后刷新再试。</p>}
      {needsInstall && <p className="m2-pref-note">一键更新需要先完成一次手动升级。在部署目录运行：<code>{MIGRATE_COMMAND}</code></p>}
      {updater && (failed || recovery) && <UpdateFailure message={updater.message} log={updater.logTail} />}
      {updater?.finishedAt && <p className="m2-pref-note">上次更新：{formatUpdateFinishedAt(updater.finishedAt)} · {outcomeLabel(updater.phase)}</p>}
    </>}
    <ReleaseNotes><ReleaseNotesContent releases={view.releases} /></ReleaseNotes>
    {desktop ? <DesktopDownloadPreference /> : manager && view.updaterInstalled && <AutoUpdateSwitch initial={autoUpdate} canRetry={canManualRetry} />}
    <DiagnosticsSection initial={diagnostics} />
  </ActiveSettingsContent></section>;
}
