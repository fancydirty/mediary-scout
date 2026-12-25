"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { MonitorSmartphone, QrCode, RefreshCw, Ticket, TvMinimal } from "lucide-react";
import type { AccountView } from "../../lib/sync/v2-actions";
import type { SyncDriveCredentialMode, SyncOrderView } from "../../lib/sync-types";
import { CLIENT_UPGRADE_MESSAGE, deviceSummary, deviceWarning, type DeviceSummary } from "../../lib/sync/device-summary";
import { localDate, syncTime } from "../cinema-devices";
import { Button } from "../ui/button";
import { ServiceBlock } from "../service-block";
import { SyncShowcase } from "./sync-showcase";
import { SyncRoster } from "./sync-roster";
import { DriveChoices, leaveLabel } from "./sync-dialogs";
import { syncError, useCinemaAccount } from "./sync-client";

const orders: Record<SyncOrderView["state"], string> = {
  waiting_for_device: "等待主机上线", dispatched: "已交给主机", running: "正在处理", done: "已完成", failed: "未成功", cancelled: "已取消",
};

function pendingSyncNote(s: DeviceSummary): string {
  if (s.accountState === "wiping") return "正在清理云端副本。旧副本无法恢复。";
  if (s.accountState === "preparing") return "等主机准备好后重新检查。";
  if (s.hasCinema && s.surface === "desktop" && s.accountState !== "needs_host") {
    return "已找到影院，确认后这台电脑将作为观影设备加入。";
  }
  if (s.hasCinema) return "已找到影院，请确认连接范围。";
  return "本机独立使用，确认后才会启用同步。";
}

function DriveSharing({ status }: { status: AccountView }) {
  const { busy, run } = useCinemaAccount();
  const [draft, setDraft] = useState<{ id: string; mode: SyncDriveCredentialMode }>();
  return <ServiceBlock name="网盘共享设置" summary="" collapsible>
    <DriveChoices drives={status.drives} modes={draft ? { [draft.id]: draft.mode } : {}} disabled={!!busy}
      choose={(id, mode) => setDraft(mode === status.drives.find(d => d.storageId === id)?.mode ? undefined : { id, mode })} />
    {draft && <>
      <p className="m2-pref-note">{draft.mode === "local_override"
        ? "切换后会清除本机的共享登录，需要在这台设备上重新登录该网盘。"
        : "切换后会重新读取影院中的有效登录，本机的独立登录不会自动覆盖它。"}</p>
      <div className="m2-sync-actions">
        <button onClick={() => setDraft(undefined)}>取消</button>
        <Button size="sm" disabled={!!busy} onClick={async () => {
          if (await run({ op: "drive", storageId: draft.id, mode: draft.mode })) setDraft(undefined);
        }}>确认切换</Button>
      </div>
    </>}
  </ServiceBlock>;
}

export function SyncPanel({ initialStatus }: { initialStatus: AccountView }) {
  const { summary, account, screen, open, run, busy, error, notice } = useCinemaAccount();
  const status = account && account.revision >= initialStatus.revision ? account : initialStatus;
  const s = summary && summary.revision >= status.revision ? summary : deviceSummary(status);
  const lastRefreshedRevision = useRef(status.revision);
  const [preparingTick, setPreparingTick] = useState(0);
  useEffect(() => {
    if (!summary || summary.scope !== status.scope || screen || busy) return;
    if (summary.revision > status.revision && summary.revision > lastRefreshedRevision.current) {
      lastRefreshedRevision.current = summary.revision;
      void run({ op: "read" }, { silent: true });
    }
  }, [summary, status.scope, status.revision, screen, busy, run]);
  const pollPreparing = useEffectEvent(async () => {
    if (screen || busy) return;
    await run({ op: "read" }, { silent: true });
    setPreparingTick(n => n + 1);
  });
  useEffect(() => {
    if (screen || busy || s.phase !== "preparing" || !s.preparingActive) return;
    const timer = setTimeout(() => { void pollPreparing(); }, 3000);
    return () => clearTimeout(timer);
  }, [screen, busy, s.phase, s.preparingActive, preparingTick]);
  const daysLeft = Math.ceil(((s.passEnd ?? 0) - s.serverNow) / 86_400_000);
  const host = s.role === "host";
  const solo = !s.enabled && !s.holder && !s.needsEmail && s.phase !== "preview";
  const warning = deviceWarning(s);
  const full = s.used >= s.limit;
  const restricted = status.scope !== s.scope;
  const disabled = !!busy;
  let accountNote: string | undefined;
  if (s.holder) {
    accountNote = status.email;
  } else if (s.upgradeRequired) {
    accountNote = "本机保留了上次同步的设备记录。";
  } else if (s.needsEmail) {
    if (!s.enabled) {
      accountNote = "验证持有人邮箱后可继续设置影院。";
    } else if (s.expired) {
      accountNote = "验证持有人邮箱后可续费或管理影院账号。";
    } else if (s.active) {
      accountNote = "影院同步照常运行。验证持有人邮箱后，可调整网盘共享、续费、添加电视或移除设备。";
    } else {
      accountNote = "验证持有人邮箱后，可调整网盘共享、续费、添加电视或移除设备。";
    }
  } else {
    accountNote = "本机为观影设备，尚未登录持有人账号。";
  }

  function renderSyncContent() {
    if (s.upgradeRequired && s.enabled && !s.expired) {
      return <div className="m2-sync-head" role="status">
        <div><h2 className="m2-card-title">{CLIENT_UPGRADE_MESSAGE}</h2>
          <p className="m2-pref-note">本机片库和待同步的播放进度已保留。更新后会自动重试。</p>
          {s.lastSuccessAt && <p className="m2-pref-note">{syncTime(s)}</p>}
        </div>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run({ op: "check" })}>
          <RefreshCw size={14} />重新检查状态
        </Button>
      </div>;
    }
    if (s.legacy) {
      return <>
        <h2 className="m2-card-title">保留本机片库</h2>
        <p className="m2-card-note">旧开发版同步已停止。请先核对本机片库，确认后再用邮箱重新加入或新建影院。邮箱不能恢复旧云端副本。</p>
        <Button disabled={disabled} onClick={() => open("retain")}>保留本机片库并继续</Button>
      </>;
    }
    if (solo) {
      return <SyncShowcase surface={s.surface} limit={s.limit} disabled={disabled} onEmail={() => open("email")} onScan={() => open("scan")} />;
    }
    if (!s.enabled) {
      return <>
        <h2 className="m2-card-title">{s.phase === "preview" ? "尚未确认加入影院" : "设备与同步"}</h2>
        <p className="m2-card-note">{pendingSyncNote(s)}</p>
        <div className="m2-sync-actions">
          <Button disabled={disabled} onClick={() => open(s.needsEmail ? "email" : "consent")}>{s.needsEmail ? "重新验证邮箱" : "继续设置同步"}</Button>
          {s.holder && <button disabled={disabled} onClick={() => void run({ op: "check" })}>重新检查状态</button>}
        </div>
        {s.hasCinema && s.holder && <button className="m2-sync-safe" disabled={disabled} onClick={() => open("roster")}>查看设备</button>}
      </>;
    }
    if (s.phase === "preparing") {
      const needsConsent = s.preparingError === "incomplete_snapshot";
      const resumePreparing = async () => {
        if (needsConsent) {
          open(s.needsEmail ? "email" : "consent");
          return;
        }
        await run({ op: "sync" });
      };
      let preparingNote = "上次首次同步未能完成，可以继续把剩余内容上传到影院。";
      if (s.preparingActive) {
        preparingNote = "片库和外挂字幕正在后台加密上传到影院，完成后会自动进入已连接状态。";
      } else if (needsConsent) {
        preparingNote = "首次导入尚未完成，请重新确认网盘范围后继续上传。";
      }
      return <>
        <div className="m2-sync-head">
          <div>
            <h2 className="m2-card-title">{s.preparingActive ? "正在首次同步片库" : "首次同步尚未完成"}</h2>
            <p className="m2-pref-note">{preparingNote}</p>
          </div>
          {!s.preparingActive && <Button size="sm" variant="primary" disabled={disabled} onClick={() => void resumePreparing()}>
            <RefreshCw size={14} className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />
            {needsConsent ? "重新确认并上传" : "继续完成同步"}
          </Button>}
        </div>
        {!s.preparingActive && !needsConsent && s.holder && <button type="button" className="m2-sync-safe" disabled={disabled}
          onClick={() => open(s.needsEmail ? "email" : "consent")}>重新确认网盘范围</button>}
        {!s.preparingActive && s.preparingError && !needsConsent && <p role="alert" className="m2-sync-error">{syncError(s.preparingError)}</p>}
      </>;
    }
    const passLabel = s.surface === "mobile" ? "同步" : "同步通行证";
    return <>
      <div className="m2-sync-head">
        <div><h2 className="m2-card-title">影院设备 <small className="m2-tabular">{s.used} / {s.limit} 台</small></h2>
          <p className="m2-pref-note">{syncTime(s)}</p></div>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run({ op: s.active ? "sync" : "check" })}>
          <RefreshCw size={14} className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />{s.active ? "立即同步" : "重新检查状态"}
        </Button>
      </div>
      {(s.holder || host || s.needsEmail) && s.passEnd && !s.expired && daysLeft > 0 ? <div className="pass-line m2-tabular">
        <Ticket size={17} aria-hidden />
        <span>{s.fresh
          ? <>{passLabel} <b>有效至 {localDate(s.passEnd)}</b> · 还剩 {daysLeft} 天</>
          : <>{passLabel} · 上次同步记录 <b>{localDate(s.passEnd)}</b>（请先刷新状态）</>}</span>
        {s.fresh
          ? s.mayBill && <button type="button" disabled={disabled} onClick={() => open("checkout")}>续费</button>
          : <button type="button" disabled={disabled} onClick={() => void run({ op: s.active ? "sync" : "check" })}>刷新状态</button>}
      </div> : null}
      {warning === "expired" ? <div className="m2-sync-pause" role="status">
        <h3>同步已暂停 · 本机照常可用</h3>
        <p>片库、播放、找片和追更均可继续使用。手机和观影电脑已暂停访问。</p>
        {s.purgeAt && s.purgeAt > s.serverNow ? <p>云端副本保留至 {localDate(s.purgeAt)}。</p> : null}
      </div> : <>
        {!s.fresh && <p className="m2-pref-note">暂时无法联网，正在显示上次的设备记录。</p>}
        <SyncRoster status={status} />
        {s.draining ? <div className="m2-pref-row"><p>已暂停接单，等待新主机完成验证。</p>
          <Button size="sm" disabled={disabled} onClick={() => void run({ op: "resume" })}>取消移交</Button></div>
          : (s.canAddTv || s.canIssue) && <div className="m2-pref-row">
            <div><h3>添加设备</h3><p className="m2-pref-note">{full ? `已满 ${s.limit} 台。添加电视时可选择替换一台设备。` : "电视用短码连接。手机可直接扫码加入影院。"}</p></div>
            <div className="flex flex-wrap gap-2">
              {s.canAddTv && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => open("tv")}><TvMinimal size={16} aria-hidden />添加电视</Button>}
              {s.canIssue && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => open("quick")}><QrCode size={16} />显示快捷登录二维码</Button>}
            </div>
          </div>}
      </>}
      {s.holder && status.drives.length > 0 && <DriveSharing status={status} />}
      {s.holder && !!status.orders?.length && <ServiceBlock name="跨设备获取队列" summary="" collapsible>
        {status.orders.map(order => <div key={order.key} className="m2-pref-row"><div>{order.title} · {order.op === "replace" ? "换源" : "获取"}
          <p className="m2-pref-note">{orders[order.state]} {order.message}</p></div>
          {host && (order.state === "dispatched" || order.state === "waiting_for_device") && <Button variant="ghost" size="sm"
            aria-label={`取消「${order.title}」的请求`} disabled={disabled} onClick={() => void run({ op: "cancel-order", key: order.key })}>取消</Button>}
        </div>)}</ServiceBlock>}
    </>;
  }

  if (restricted) return <p role="status">正在更新设备信息…</p>;
  return <div className="m2-sync-panel" aria-busy={disabled}>
    {s.upgradeRequired && (!s.enabled || s.expired) && <p role="status" className="m2-pref-note">{CLIENT_UPGRADE_MESSAGE}</p>}
    {renderSyncContent()}
    {!solo && !s.legacy && <div className="m2-sync-settings-account">
      <div className="m2-pref-row">
        <MonitorSmartphone className="shrink-0" size={21} />
        <div className="min-w-0 flex-1"><h3>影院持有人账号</h3>
          <p className="m2-pref-note">{accountNote}</p>
        </div>
        {s.mayBill && s.enabled && s.expired && <Button size="sm" variant="primary"
          disabled={disabled} onClick={() => open("checkout")}>前往续费</Button>}
        {!s.holder && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => open("email")}>
          {s.enabled && s.needsEmail ? "验证邮箱" : "用邮箱登录"}
        </Button>}
      </div>
      <div className="m2-sync-actions">
        <button disabled={disabled} onClick={() => open("leave")}>{leaveLabel(s)}</button>
        <button disabled={disabled} onClick={() => open("privacy")}>数据与隐私</button>
      </div>
      {host && s.holder && <button className="m2-sync-danger" disabled={disabled} onClick={() => open("wipe")}>清空云端数据</button>}
      {s.holder && <button className="m2-sync-danger" disabled={disabled} onClick={() => open("delete")}>注销账号</button>}
    </div>}
    {s.deletionPending && <button className="m2-sync-safe" disabled={disabled} onClick={() => open("receipt")}>查看注销清理进度</button>}
    {status.remoteReleasePending && <p role="status" className="m2-pref-note">本机已退出。尚未确认远端席位释放。</p>}
    {!screen && error && <p role="alert" className="m2-sync-error">{error}</p>}
    {!screen && notice && <p role="status" className="m2-sync-feedback">{notice}</p>}
  </div>;
}
