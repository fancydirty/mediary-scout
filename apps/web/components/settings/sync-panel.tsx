"use client";

import { useEffect, useRef } from "react";
import { CloudCheck, LockKeyhole, LogOut, Mail, QrCode, RefreshCw, Tv, UserRound } from "lucide-react";
import type { AccountView } from "../../lib/sync/v2-actions";
import { CLIENT_UPGRADE_MESSAGE, deviceSummary, deviceWarning, trialStatus, type DeviceSummary } from "../../lib/sync/device-summary";
import { localDate, syncTime } from "../cinema-devices";
import { Button } from "../ui/button";
import { ClientDownloadEntry } from "../client-downloads";
import { LocalDriveLogins } from "./drive-settings";
import { SyncLine } from "./sync-ui";
import { SyncShowcase } from "./sync-showcase";
import { rosterIcon, SyncRoster } from "./sync-roster";
import { MOBILE_HOST_GUIDE, preparingActionLabel, resumePreparing, syncError, useCinemaAccount, usePreparingPoll } from "./sync-client";
import { passDate } from "./sync-management";
import { needsHostSetup, TRIAL_SETUP, TRIAL_STARTED, TRIAL_USED, trialUsed } from "./sync-payment";

function accountHint(s: DeviceSummary) {
  if (s.surface === "mobile") return;
  if (!s.holder && s.needsEmail) return "验证持有人邮箱后管理影院";
  if (s.expired) return "同步通行证已到期";
  if (!s.passEnd || s.passEnd <= s.serverNow) return "同步通行证待开通";
  if (!s.fresh && s.enabled) return "上次同步记录 · 请先刷新状态";
  return "同步通行证 · 有效至 " + passDate(s.passEnd);
}

function pendingSyncNote(s: DeviceSummary): string {
  if (s.accountState === "wiping") return "正在清理云端副本。旧副本无法恢复。";
  if (s.accountState === "preparing") return "等主机准备好后重新检查。";
  if (s.surface === "mobile" && !s.hasCinema) return MOBILE_HOST_GUIDE;
  if (s.hasCinema && s.surface === "desktop" && s.accountState !== "needs_host") {
    return "已找到影院，确认后这台电脑将作为观影设备加入。";
  }
  if (s.hasCinema) return "已找到影院，请确认连接范围。";
  return "本机独立使用，确认后才会启用同步。";
}

export function SyncPanel({ initialStatus }: { initialStatus: AccountView }) {
  const { summary, account, screen, open, run, busy, error, notice } = useCinemaAccount();
  const status = account && account.scope === summary?.scope &&
    (account.scope !== initialStatus.scope || account.revision >= initialStatus.revision) ? account : initialStatus;
  const s = summary && (summary.scope !== status.scope || summary.revision >= status.revision) ? summary : deviceSummary(status);
  const lastRefreshed = useRef<{ scope: string; revision: number; detailsRevision?: string }>({
    scope: status.scope,
    revision: status.revision,
    ...(status.detailsRevision ? { detailsRevision: status.detailsRevision } : {}),
  });
  usePreparingPoll(s.phase === "preparing" && !!s.preparingActive);
  useEffect(() => {
    if (!summary || summary.scope !== status.scope || screen || busy) return;
    if (summary.detailsRevision && summary.detailsRevision === status.detailsRevision) return;
    const prior = lastRefreshed.current;
    const sameScope = prior.scope === summary.scope;
    const detailsChanged = Boolean(summary.detailsRevision && summary.detailsRevision !== status.detailsRevision);
    const shouldRefresh = (!sameScope || summary.revision > prior.revision || (summary.detailsRevision !== undefined && summary.detailsRevision !== prior.detailsRevision))
      && (summary.revision > status.revision || detailsChanged);
    if (shouldRefresh) {
      lastRefreshed.current = {
        scope: summary.scope,
        revision: summary.revision,
        ...(summary.detailsRevision ? { detailsRevision: summary.detailsRevision } : {}),
      };
      void run({ op: "read" }, { silent: true });
    }
  }, [summary, status.scope, status.revision, status.detailsRevision, screen, busy, run]);
  const daysLeft = Math.ceil(((s.passEnd ?? 0) - s.serverNow) / 86_400_000);
  const host = s.role === "host";
  const solo = !s.enabled && !s.holder && !s.needsEmail && s.phase !== "preview";
  const warning = deviceWarning(s);
  const trial = trialStatus(s);
  const usedTrial = s.mayBill && trialUsed(s);
  const full = s.used >= s.limit;
  const restricted = status.scope !== s.scope;
  const disabled = !!busy;
  const manage = host || s.holder || (!s.enabled && s.needsEmail);
  const normal = s.enabled && !s.legacy && s.phase === "mounted";
  const update = s.active && s.fresh ? "sync" : "check";
  const syncing = busy === "sync";
  const canManageDrives = normal && s.holder && status.drives.length > 0 && !s.upgradeRequired;
  const tv = s.surface !== "mobile" && !s.upgradeRequired &&
    <Button size="sm" variant="secondary" disabled={disabled} onClick={e => open("setup-tv", e.currentTarget, status)}>
      <Tv size={16} aria-hidden />{full ? "替换电视" : "连接客厅电视"}
    </Button>;

  function renderSyncContent() {
    if (s.legacy) {
      return <>
        <h3>保留本机片库</h3>
        <p className="m2-card-note">旧开发版同步已停止。请先核对本机片库，确认后再用邮箱重新加入或新建影院。邮箱不能恢复旧云端副本。</p>
        <Button disabled={disabled} onClick={() => open("retain")}>保留本机片库并继续</Button>
      </>;
    }
    if (solo) {
      return <SyncShowcase surface={s.surface} limit={s.limit} disabled={disabled}
        onEmail={() => open("email")} onScan={() => open("scan")} onTv={() => open("setup-tv")} />;
    }
    if (!s.enabled) {
      const setup = needsHostSetup(s);
      return <>
        <h3>{setup && trial ? TRIAL_STARTED : setup ? "同步通行证已生效" : s.phase === "preview" ? "尚未确认加入影院" : "连接影院"}</h3>
        <p className="m2-pref-note">{setup && trial ? TRIAL_SETUP : usedTrial ? TRIAL_USED : setup ? "还需设置影院主机，手机和其他设备才能加入。无需再次付款。" :
          s.needsEmail ? "验证持有人邮箱后可继续设置影院。" : pendingSyncNote(s)}</p>
        <div className="m2-sync-actions">
          <Button disabled={disabled} onClick={() => open(setup ? "resume-host" : usedTrial ? "checkout" : s.needsEmail ? "email" : "consent")}>
            {setup ? "把本机设为影院主机" : usedTrial ? "购买时长" : s.needsEmail ? "重新验证邮箱" : "继续设置同步"}</Button>
          {tv}
          {s.holder && <button disabled={disabled} onClick={() => void run({ op: "check" })}>重新检查状态</button>}
        </div>
        {s.hasCinema && s.holder && <button className="m2-sync-safe" disabled={disabled} onClick={() => open("roster")}>查看设备</button>}
      </>;
    }
    if (s.phase === "preparing") {
      const localChanged = s.preparingError === "local_changed";
      const needsConsent = s.preparingError === "incomplete_snapshot" || localChanged;
      let preparingNote = "上次首次同步未能完成，可以继续把剩余内容上传到影院。";
      if (s.preparingActive) {
        preparingNote = "片库和外挂字幕正在后台加密上传到影院，完成后会自动进入已连接状态。";
      } else if (localChanged) {
        preparingNote = "本机片库在接管后发生变动，请重新确认合并范围或选择仅使用云端片库。";
      } else if (needsConsent) {
        preparingNote = "首次导入尚未完成，请重新确认网盘范围后继续上传。";
      }
      return <>
        <div className="m2-sync-head">
          <div>
            <h3>{s.preparingActive ? "正在首次同步片库" : "首次同步尚未完成"}</h3>
            <p className="m2-pref-note">{preparingNote}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {tv}
            {!s.preparingActive && <Button size="sm" variant="primary" disabled={disabled}
              onClick={() => void resumePreparing({ needsConsent, summary: s, open, run })}>
              <RefreshCw size={14} className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />
              {preparingActionLabel(localChanged, needsConsent)}
            </Button>}
          </div>
        </div>
        {!s.preparingActive && !needsConsent && s.holder && <button type="button" className="m2-sync-safe" disabled={disabled}
          onClick={() => open(s.needsEmail ? "email" : "consent")}>重新确认网盘范围</button>}
        {!s.preparingActive && s.preparingError && !needsConsent && <p role="alert" className="m2-sync-error">{syncError(s.preparingError)}</p>}
      </>;
    }
    const idleActionLabel = update === "sync" ? "立即同步" : "重新检查状态";
    const actionLabel = syncing ? "同步中" : idleActionLabel;
    return <>
      <div className="sync-banner">
        {s.roster.length > 0 && <div className="roster-logos" aria-hidden>
          {(status.devices ?? []).slice(0, s.limit).map(d => {
            const Icon = rosterIcon(d.kind);
            return <span key={d.slot}><Icon size={23} /></span>;
          })}
        </div>}
        <div>
          <h3>影院设备　<span>{s.used} / {s.limit}</span></h3>
          <small role="status">{syncing ? "正在同步片库…" : syncTime(s)}</small>
        </div>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run({ op: update })}>
          <RefreshCw size={15} aria-hidden className={syncing || busy === "check" ? "animate-spin motion-reduce:animate-none" : ""} />
          {actionLabel}
        </Button>
      </div>
      {warning === "expired" ? <div className="m2-sync-pause" role="status">
        <h3>同步已暂停 · 本机照常可用</h3>
        <p>片库、播放、找片和追更均可继续使用。手机和观影电脑已暂停访问。</p>
        {s.purgeAt && s.purgeAt > s.serverNow ? <p>云端副本保留至 {localDate(s.purgeAt)}。</p> : null}
      </div> : !s.fresh && !s.upgradeRequired && <p role="status" className="m2-pref-note">暂时无法联网，正在显示上次的设备记录。</p>}
      {trial && s.active && s.fresh && host && <div className="m2-trial-status" data-soon={warning === "soon"}>
        <span role="status">{trial}</span>
        {s.mayBill && <button disabled={disabled} onClick={e => open("checkout", e.currentTarget, status)}>购买时长</button>}
      </div>}
      <SyncRoster status={status} />
      {s.draining && host ? <div className="sync-actions">
        <p role="status">已暂停接单，等待新主机完成验证。</p>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run({ op: "resume" })}>取消移交</Button>
      </div> : s.canAddTv && <div className="sync-actions">
        {tv}
        {!full && <Button size="sm" variant="secondary" disabled={disabled} onClick={e => open("quick", e.currentTarget)}>
          <QrCode size={15} aria-hidden />快捷登录
        </Button>}
      </div>}
      {warning === "soon" && !trial &&
        <p className="sync-warning" role="status">同步通行证还剩 {daysLeft} 天，可在「管理影院」中续费。</p>}
    </>;
  }

  if (restricted || summary === null) return <p role="status">正在更新设备信息…</p>;
  return <div className="m2-sync-panel" aria-busy={disabled}>
    <div className="setting-heading">
      <h2>多端同步</h2>
      <ClientDownloadEntry solo={!s.enabled} onClick={e => open("downloads", e.currentTarget)} />
    </div>
    {s.upgradeRequired && <p role="status" className="m2-pref-note">{CLIENT_UPGRADE_MESSAGE}。本机片库和待同步的播放进度已保留。</p>}
    {s.deletionPending && <button className="m2-sync-safe" disabled={disabled} onClick={() => open("receipt")}>查看注销清理进度</button>}
    {status.remoteReleasePending && <p role="status" className="m2-pref-note">本机已退出。尚未确认远端席位释放。</p>}
    {renderSyncContent()}
    {!solo && !s.legacy && <section className="sync-section">
      <h3>共享与隐私</h3>
      {normal && !host && s.active && !s.upgradeRequired && <LocalDriveLogins key={status.scope} drives={status.drives} />}
      {canManageDrives && <SyncLine name="网盘共享" icon={CloudCheck} hint="组内共用或仅本机登录"
        disabled={disabled} onClick={e => open("sharing", e.currentTarget, status)} />}
      <SyncLine name="数据与隐私" icon={LockKeyhole} hint="原始聊天和附件保留在各自设备。"
        disabled={disabled} onClick={e => open("privacy", e.currentTarget)} />
      {!manage && s.enabled && s.needsEmail &&
        <SyncLine name="验证持有人邮箱" icon={Mail} hint="重新验证后可恢复管理权限"
          disabled={disabled} onClick={e => open("email", e.currentTarget)} />}
      {manage
        ? <SyncLine name="管理影院" icon={UserRound} hint={accountHint(s)} disabled={disabled}
            onClick={e => open("account", e.currentTarget, status)} />
        : <SyncLine name="退出这座影院" icon={LogOut} disabled={disabled} onClick={e => open("leave", e.currentTarget)} />}
    </section>}
    {!screen && error && <p role="alert" className="m2-sync-error">{error}</p>}
    {!screen && notice && <p role="status" className="m2-sync-feedback">{notice}</p>}
  </div>;
}
