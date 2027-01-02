"use client";

import { useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, CirclePause, CloudCheck, CloudOff, LogOut, RefreshCw, Settings } from "lucide-react";
import type { Access } from "@media-track/workflow/sync";
import { CueFace, MediaryWordmark } from "../mediary-brand";
import { Button } from "../ui/button";
import { syncTime } from "../cinema-devices";
import { CLIENT_UPGRADE_MESSAGE } from "../../lib/sync/device-summary";
import { preparingActionLabel, resumePreparing, syncError, useCinemaAccount, usePreparingPoll } from "./sync-client";
import { leaveLabel } from "./sync-management";

type Cause = Extract<Access, { view: "locked" }>["cause"];
export function lockCopy(cause: Cause, mobile: boolean): readonly [string, string] {
  switch (cause) {
    case "expired": return mobile ? ["同步已暂停", "当前影院的同步状态已暂停。请在你的电脑或 NAS 主机上更新同步状态后，点击「重新检查状态」恢复。"]
      : ["同步通行证已到期", "这台电脑已暂停访问影院和共享网盘。本机原有片库与网盘原片不受影响。"];
    case "removed": return [mobile ? "这台手机已移出影院" : "这台设备已移出影院", "本机的共享副本已清除。你可以重新登录，或扫描主机上的新二维码。"];
    case "needs-host": return ["等主机准备好", "影院正在准备中。主机完成首次同步后，再检查一次。"];
    case "wiping": return ["正在清理云端数据", "影院已停止同步。清理完成后可以重新登录。"];
    case "deleted": return ["账号已注销", "请返回登录。网盘原片与电脑本地片库不受影响。"];
    case "recheck": return mobile ? ["需要联网确认状态", "暂时无法确认影院的同步状态。请联网后重新检查。"]
      : ["需要联网确认通行证", "这台电脑暂时无法确认影院的同步状态。请联网后重新检查。"];
  }
}

export function lockHeading(cause: Cause, mobile: boolean, upgradeRequired?: boolean): readonly [string, string] {
  if (upgradeRequired && (cause === "recheck" || cause === "needs-host")) {
    return [CLIENT_UPGRADE_MESSAGE, "本机副本和待同步的播放进度已保留。更新后会重新验证访问权限。"];
  }
  return lockCopy(cause, mobile);
}

function resolveLockContent(input: {
  cause: Cause;
  mobile: boolean;
  upgradeRequired?: boolean | undefined;
  preparing: boolean;
  working: boolean;
  consent: boolean;
  localChanged: boolean;
}): readonly [string, string] {
  if (!input.preparing || input.upgradeRequired) {
    return lockHeading(input.cause, input.mobile, input.upgradeRequired);
  }
  if (input.working) {
    return ["正在首次同步片库", "片库和外挂字幕正在后台加密上传到影院。"];
  }
  if (input.localChanged) {
    return ["首次同步尚未完成", "本机片库在接管后发生变动，请重新确认合并范围或选择仅使用云端片库。"];
  }
  if (input.consent) {
    return ["首次同步尚未完成", "请重新确认网盘范围后继续上传。"];
  }
  return ["首次同步尚未完成", "你可以继续完成上一次同步。"];
}

export function CinemaLock() {
  const { summary: s, open, run, busy, error, notice, screen, refresh } = useCinemaAccount();
  const [details, show] = useState(false);
  usePreparingPoll(s?.phase === "preparing" && !!s.preparingActive);
  if (!s || s.access.view !== "locked") return null;
  const { cause } = s.access;
  const mobile = s.surface === "mobile";
  const gone = cause === "deleted" || cause === "removed";
  const preparing = s.phase === "preparing" && s.role === "host";
  const working = preparing && s.preparingActive;
  const localChanged = preparing && s.preparingError === "local_changed";
  const consent = preparing && (s.preparingError === "incomplete_snapshot" || localChanged);
  const [title, text] = resolveLockContent({
    cause, mobile, upgradeRequired: s.upgradeRequired, preparing, working: Boolean(working), consent, localChanged,
  });
  const showUpgradeStatus = Boolean(s.upgradeRequired && cause === "expired");
  const Mark = cause === "expired" ? CirclePause : CloudOff;
  return details ? <MobileAccount back={() => show(false)} /> : <main className={"m2-cinema-lock" + (mobile ? " is-mobile" : "")}>
    <header><MediaryWordmark compact />
      {!gone && <button disabled={!!busy} onClick={() => {
        if (mobile) { show(true); void run({ op: "read" }); }
        else open("account");
      }}><Settings size={17} />账号与同步</button>}
    </header>
    <div className="m2-lock-art" aria-hidden />
    <section>
      <span className="m2-lock-mark"><Mark size={26} /></span>
      <h1>{title}</h1>
      <p>{text}</p>
      {showUpgradeStatus && <p role="status" className="m2-sync-feedback">{CLIENT_UPGRADE_MESSAGE}</p>}
      {!mobile && s.hasLocalDrives && <p>退出后保留你在本机独立登录的网盘。</p>}
    </section>
    <div className="m2-lock-controls">
      {!screen && error && <p role="alert" className="m2-sync-error">{error}</p>}
      {!screen && !error && preparing && !working && !s.upgradeRequired && s.preparingError && !consent &&
        <p role="alert" className="m2-sync-error">{syncError(s.preparingError)}</p>}
      {!screen && notice && <p role="status" className="m2-sync-feedback">{notice}</p>}
      {s.mayBill && cause === "expired" && <Button disabled={!!busy} onClick={() => open("checkout")}>续费恢复影院<ArrowUpRight size={16} /></Button>}
      {!mobile && preparing && cause === "needs-host" && !s.upgradeRequired &&
        <Button disabled={!!busy} onClick={() => open("setup-tv")}>连接客厅电视</Button>}
      {preparing && !working && !s.upgradeRequired && <Button disabled={!!busy}
        onClick={() => void resumePreparing({ needsConsent: consent, summary: s, open, run })}>
        {preparingActionLabel(localChanged, consent)}
      </Button>}
      {!gone && <Button disabled={!!busy} variant={s.mayBill && cause === "expired" ? "secondary" : "primary"}
        onClick={() => void run({ op: "check" })}><RefreshCw size={16} />重新检查状态</Button>}
      {!mobile && cause === "needs-host" && s.holder && s.role !== "host" &&
        <button className="m2-sync-safe" disabled={!!busy} onClick={() => open("switch")}>将这台设为影院主机</button>}
      <div className="m2-sync-actions">
        {mobile && <button disabled={!!busy} onClick={() => open("leave")}>切换账号</button>}
        {!mobile && s.needsEmail && <button disabled={!!busy} onClick={() => open("email")}>验证持有人邮箱</button>}
        {gone ? <button disabled={!!busy} onClick={async () => {
          if (await run({ op: "leave" })) { if (mobile) refresh(); else window.location.replace("/"); }
        }}>{mobile ? "返回登录" : "恢复为本机独立使用"}</button>
          : <button disabled={!!busy} onClick={() => open("leave")}>{leaveLabel(s)}</button>}
      </div>
    </div>
  </main>;
}

/** Shared account surface for the mobile contract. No purchase controls or
 * financial details are rendered, irrespective of viewport width. */
export function MobileAccount({ back }: { back: () => void }) {
  const { summary: s, account, open, run, busy, error } = useCinemaAccount();
  if (!s) return null;
  const hostLabel = s.roster.find(d => d.role === "host")?.label;
  let syncStatusText = "同步已暂停";
  if (s.active) syncStatusText = syncTime(s);
  else if (s.access.view === "locked") syncStatusText = lockHeading(s.access.cause, true, s.upgradeRequired)[0] ?? "同步已暂停";
  const showUpgradeNote = Boolean(s.upgradeRequired && s.access.view === "locked" && s.access.cause === "expired");
  const accountFailed = !account && !busy && Boolean(error);
  return <main className="m2-mobile-account">
    <header><button onClick={back}><ChevronLeft size={18} />设置</button><MediaryWordmark compact /></header>
    <h1>账号与同步</h1>
    {accountFailed ? (
      <div className="m2-pref-row">
        <div className="min-w-0 flex-1">
          <p role="alert" className="m2-sync-error">{error}</p>
        </div>
        <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void run({ op: "read" })}>重试</Button>
      </div>
    ) : (
      <div className="m2-pref-row">
        <span className="m2-device-icon"><CueFace size={28} /></span>
        <div className="min-w-0 flex-1"><strong>{s.holder ? account?.email ?? "正在读取邮箱…" : "快捷登录"}</strong>
          <p className="m2-pref-note">{s.holder ? "邮箱登录 · 影院持有人" : "观影设备"}</p>
        </div>
      </div>
    )}
    <dl>
      {hostLabel && <div><dt>当前影院</dt><dd>{hostLabel}</dd></div>}
      <div><dt>同步状态</dt><dd>{s.active && <CloudCheck size={16} />}{syncStatusText}</dd></div>
    </dl>
    {showUpgradeNote && <p role="status" className="m2-pref-note">{CLIENT_UPGRADE_MESSAGE}</p>}
    <button disabled={!!busy} onClick={() => open("leave")}>退出登录<LogOut size={16} /></button>
    {s.holder && <button className="m2-sync-danger" disabled={!!busy} onClick={() => open("delete")}>注销账号<ChevronRight size={16} /></button>}
    <p className="m2-pref-note">退出只会清除这台手机上的共享副本。其他设备可以继续使用。</p>
  </main>;
}
