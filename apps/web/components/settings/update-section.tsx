import { connection } from "next/server";
import { isDemoMode } from "../../lib/demo-mode";
import { getAutoUpdateSettings, getWorkflowRepository, resolveIsDesktop } from "../../lib/workflow-runtime";
import { ACTIVE_UPDATER_PHASES, type UpdateView } from "../../lib/update-state";
import { humanizeReleaseNoteText } from "../../lib/release-version";
import { loadUpdateView } from "../../lib/update-view-server";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import type { UpdaterPhase } from "../../lib/updater-client";
import { AutoUpdateSwitch, CheckUpdatesButton, CopyCommandButton, UpdateNowButton } from "./update-actions";

const MIGRATE_COMMAND = "./scripts/deploy.sh";

const KIND_LABEL = { add: "新增", improve: "改进", fix: "修复" } as const;

/** How to install the download, by installer type ("page" = the release page). */
const INSTALL_HINT = {
  dmg: "下载后打开 .dmg，先从菜单栏图标退出巡影，再把新版拖进「应用程序」替换。数据和设置都会保留。",
  exe: "下载后运行安装包，它会先关掉正在运行的巡影再安装。数据和设置都会保留。",
  page: "在发布页下载对应系统的安装包。数据和设置都会保留。",
} as const;

/* Hallmark · component: update-tab · genre: modern-minimal · theme: project (apps/web/DESIGN.md, Spotify)
 * states: up-to-date · update-available · desktop-download · updating · waiting · rolled-back · no-updater · offline feed · auto-update row
 * 方向 A：状态卡在上 · 更新日志在下。 */
export async function UpdateSection() {
  await connection();
  if (isDemoMode() || !(await resolveCurrentIsOwner())) return null;
  const desktop = resolveIsDesktop();
  const [view, autoUpdate] = await Promise.all([loadUpdateView(), getAutoUpdateSettings(getWorkflowRepository())]);
  return <UpdateTab view={view} desktop={desktop} autoUpdate={autoUpdate} />;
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

/** Desktop: a newer published release → download it here; cannot tell → the release page; up to date → nothing. */
function DesktopUpdateHint({ view }: { view: UpdateView }) {
  if (view.download) {
    return (
      <div className="mt-4 flex flex-col items-start gap-2.5">
        <a
          className="inline-flex h-9 items-center justify-center rounded-full bg-[var(--m2-cta-bg)] px-4 text-xs font-semibold text-[var(--m2-cta-ink)] no-underline transition hover:bg-[var(--m2-cta-hover)]"
          href={view.download.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          下载新版本
        </a>
        <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          {INSTALL_HINT[view.download.file ?? "page"]}
        </p>
      </div>
    );
  }
  if (view.status === "latest") return null;
  return (
    <p className="mt-3 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
      桌面版在{" "}
      <a
        href="https://github.com/fancydirty/mediary-scout/releases/latest"
        target="_blank"
        rel="noopener noreferrer"
        className="text-[var(--m2-accent-text)] hover:underline"
      >
        发布页
      </a>{" "}
      下载新版本安装包。
    </p>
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

export function UpdateTab({
  view,
  desktop,
  autoUpdate,
}: {
  view: UpdateView;
  desktop: boolean;
  autoUpdate: { enabled: boolean; time: string };
}) {
  const updating = Boolean(view.updater && ACTIVE_UPDATER_PHASES.has(view.updater.phase));
  const failed = Boolean(view.updater && (view.updater.phase === "rolled_back" || view.updater.phase === "failed"));
  return (
    <div className="m2-form-col flex flex-col gap-5">
      <section className="m2-card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs text-[var(--m2-ink-3)]">当前版本</div>
            <div className="m2-tabular mt-1 text-xl font-semibold tracking-tight text-[var(--m2-ink)]">
              {view.current.label}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {view.available ? (
              <span className="m2-badge m2-badge-ok">有新版本 {view.available.tag}</span>
            ) : view.status === "offline" ? (
              <span className="m2-badge">暂时查不到新版本</span>
            ) : view.status === "unknown" ? (
              <span className="text-xs text-[var(--m2-ink-3)]">无法确认是否最新</span>
            ) : (
              <span className="m2-badge">已是最新</span>
            )}
            {!desktop && !updating && !view.available ? <CheckUpdatesButton /> : null}
          </div>
        </div>
        {desktop ? <DesktopUpdateHint view={view} /> : null}
        {!desktop && view.updater && (updating || (view.available && !view.updater.needsManualRecovery && !view.updater.servingUnknown)) ? (
          <UpdateNowButton tag={updating ? null : (view.available?.tag ?? null)} initial={view.updater} />
        ) : null}
        {!desktop && !updating && view.available && !view.updater && view.updaterInstalled ? (
          <p className="mt-3 mb-0 text-xs text-[var(--m2-ink-2)]">更新助手暂时没有回应，稍后刷新再试。</p>
        ) : null}
        {!desktop && !updating && view.available && !view.updater && !view.updaterInstalled ? (
          <div className="m2-card-subtle mt-4 flex flex-col items-start gap-2.5">
            <p className="m-0 text-xs text-[var(--m2-ink-2)]">一键更新需要先完成一次手动升级。在部署目录运行：</p>
            <pre className="m-0 w-full overflow-x-auto rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]">
              {MIGRATE_COMMAND}
            </pre>
            <CopyCommandButton command={MIGRATE_COMMAND} />
          </div>
        ) : null}
        {!desktop && failed && view.updater ? (
          <div className="mt-4 rounded-2xl border border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] p-3.5">
            <p data-tone="warn" className="m-0 text-xs font-medium leading-relaxed text-[var(--m2-warn)]">
              {view.updater.message}
            </p>
            <details className="mt-2.5 text-xs text-[var(--m2-ink-2)]">
              <summary className="cursor-pointer select-none font-medium text-[var(--m2-ink)]">查看详情</summary>
              <pre className="mt-2 mb-0 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-3 font-mono text-[11px] text-[var(--m2-ink-2)]">
                {view.updater.logTail}
              </pre>
            </details>
          </div>
        ) : null}
        {!desktop && view.updater?.finishedAt ? (
          <p className="m2-tabular mt-3 mb-0 text-xs text-[var(--m2-ink-3)]">
            上次更新：{formatUpdateFinishedAt(view.updater.finishedAt)} · {outcomeLabel(view.updater.phase)}
          </p>
        ) : null}
      </section>
      {!desktop && view.updaterInstalled ? (
        <section className="m2-card">
          <AutoUpdateSwitch initial={autoUpdate} />
          <p className="mt-3 mb-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            有新版本时，每天这个时间自动更新；有获取任务在进行时会等它结束。更新需要几分钟，期间网页会短暂打不开。同一个版本连续两次没更新成功，就不再自动重试，等你点「立即更新」。
          </p>
        </section>
      ) : null}
      <section className="m2-card">
        <h3 className="m2-card-title mb-4">更新日志</h3>
        {view.releases.length === 0 ? (
          <p className="m-0 text-xs text-[var(--m2-ink-3)]">暂时查不到更新日志。</p>
        ) : null}
        {view.releases.slice(0, 3).map((release) => (
          <ReleaseBlock key={release.tag} release={release} />
        ))}
        {view.releases.length > 3 ? (
          <details className="mt-3 border-t border-[var(--m2-rule-subtle)] pt-3">
            <summary className="cursor-pointer select-none text-xs font-medium text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]">
              更早的版本
            </summary>
            <div className="mt-3">
              {view.releases.slice(3, 10).map((release) => (
                <ReleaseBlock key={release.tag} release={release} />
              ))}
              {view.releases.length > 10 ? (
                <p className="mt-3 mb-0 text-xs text-[var(--m2-ink-3)]">
                  这里只列最近 10 个版本，更早的见{" "}
                  <a
                    href="https://github.com/fancydirty/mediary-scout/tree/main/release-notes"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[var(--m2-accent-text)] hover:underline"
                  >
                    全部发布说明
                  </a>
                  。
                </p>
              ) : null}
            </div>
          </details>
        ) : null}
      </section>
    </div>
  );
}
