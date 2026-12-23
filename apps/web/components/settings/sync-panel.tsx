"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight, Laptop, Mail, MonitorSmartphone, Plus, QrCode, RefreshCw, ScanLine, Server, ShieldCheck } from "lucide-react";
import type { AccountView } from "../../lib/sync/v2-actions";
import type { SyncDriveCredentialMode, SyncOrderView } from "../../lib/sync-types";
import { deviceSummary, deviceWarning } from "../../lib/sync/device-summary";
import { deadline, localDate, syncTime } from "../cinema-devices";
import { Button } from "../ui/button";
import { SyncRoster } from "./sync-roster";
import { DriveChoices, leaveLabel } from "./sync-dialogs";
import { useCinemaAccount } from "./sync-client";

const orders: Record<SyncOrderView["state"], string> = {
  waiting_for_device: "等待主机上线", dispatched: "已交给主机", running: "正在处理", done: "已完成", failed: "未成功", cancelled: "已取消",
};

function DriveSharing({ status }: { status: AccountView }) {
  const { busy, run } = useCinemaAccount();
  const [draft, setDraft] = useState<{ id: string; mode: SyncDriveCredentialMode }>();
  return <details className="m2-setting-fold">
    <summary>网盘共享设置<ChevronRight size={16} /></summary>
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
  </details>;
}

export function SyncPanel({ initialStatus }: { initialStatus: AccountView }) {
  const { summary, account, screen, open, run, busy, error, notice } = useCinemaAccount();
  const status = account && account.revision >= initialStatus.revision ? account : initialStatus;
  const s = summary && summary.revision >= status.revision ? summary : deviceSummary(status);
  const lastRefreshedRevision = useRef(status.revision);
  useEffect(() => {
    if (!summary || summary.scope !== status.scope || screen || busy) return;
    if (summary.revision > status.revision && summary.revision > lastRefreshedRevision.current) {
      lastRefreshedRevision.current = summary.revision;
      void run({ op: "read" });
    }
  }, [summary, status.scope, status.revision, screen, busy, run]);
  const nas = s.surface === "nas";
  const host = s.role === "host";
  const solo = !s.enabled && !s.holder && !s.needsEmail && s.phase !== "preview";
  const warning = deviceWarning(s);
  const full = s.used >= s.limit;
  const restricted = status.scope !== s.scope;
  const disabled = !!busy;

  if (restricted) return <p role="status">正在更新设备信息…</p>;
  return <div className="m2-sync-panel" aria-busy={disabled}>
    {s.legacy ? <>
      <h2 className="m2-card-title">保留本机片库</h2>
      <p className="m2-card-note">旧开发版同步已停止。请先核对本机片库，确认后再用邮箱重新加入或新建影院。邮箱不能恢复旧云端副本。</p>
      <Button disabled={disabled} onClick={() => open("retain")}>保留本机片库并继续</Button>
    </> : solo ? <>
      <div className="m2-sync-head">
        <h2 className="m2-card-title">设备与同步</h2>
        <span>{nas ? <Server size={16} /> : <Laptop size={16} />}本机独立使用</span>
      </div>
      <div className="m2-sync-poster">
        <h3>Mediary Sync</h3>
        <p>在另一台设备上接着看。<br />最多 5 台设备共享片库、进度和 Cue 偏好。</p>
        <Button disabled={disabled} onClick={() => open("email")}><Plus size={17} />开通多端同步</Button>
      </div>
      <div className="divide-y divide-rule-subtle">
        <button className="m2-cinema-choice" disabled={disabled} onClick={() => open("email")}><Mail size={22} />
          <span>登录已有账号<span className="m2-pref-note">使用同一个邮箱，找回已同步的片库和观看进度。</span></span><ChevronRight size={18} /></button>
        {!nas && <button className="m2-cinema-choice" disabled={disabled} onClick={() => open("scan")}><ScanLine size={22} />
          <span>连接已有影院<span className="m2-pref-note">扫主机的二维码，登录为观影电脑。</span></span><ChevronRight size={18} /></button>}
      </div>
      <p className="m2-pref-note flex items-center gap-2"><ShieldCheck size={16} />单机永久免费。同步前可逐一选择要共享的网盘。</p>
    </> : !s.enabled ? <>
      <h2 className="m2-card-title">{s.phase === "preview" ? "尚未确认加入影院" : "设备与同步"}</h2>
      <p className="m2-card-note">{s.accountState === "wiping" ? "正在清理云端副本。旧副本无法恢复。"
        : s.accountState === "preparing" ? "等主机准备好后重新检查。"
          : s.hasCinema ? "已找到影院，请确认连接范围。" : "本机独立使用，确认后才会启用同步。"}</p>
      <div className="m2-sync-actions">
        <Button disabled={disabled} onClick={() => open(s.needsEmail ? "email" : "consent")}>{s.needsEmail ? "重新验证邮箱" : "继续设置同步"}</Button>
        {s.holder && <button disabled={disabled} onClick={() => void run({ op: "check" })}>重新检查状态</button>}
      </div>
      {s.hasCinema && s.holder && <button className="m2-sync-safe" disabled={disabled} onClick={() => open("roster")}>查看设备</button>}
    </> : <>
      <div className="m2-sync-head">
        <div><h2 className="m2-card-title">影院设备 <small className="m2-tabular">{s.used} / {s.limit} 台</small></h2>
          <p className="m2-pref-note">{syncTime(s)}</p></div>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void run({ op: s.active ? "sync" : "check" })}>
          <RefreshCw size={14} className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />{s.active ? "立即同步" : "重新检查状态"}
        </Button>
      </div>
      {warning === "expired" ? <div className="m2-sync-pause" role="status">
        <h3>同步已暂停 · 本机照常可用</h3>
        <p>片库、播放、找片和追更均可继续使用。手机和观影电脑已暂停访问。</p>
        {s.purgeAt && s.purgeAt > s.serverNow ? <p>云端副本保留至 {localDate(s.purgeAt)}。</p> : null}
      </div> : <>
        {!s.fresh && <p className="m2-pref-note">暂时无法联网，正在显示上次的设备记录。</p>}
        <SyncRoster status={status} />
        {s.draining ? <div className="m2-pref-row"><p>已暂停接单，等待新主机完成验证。</p>
          <Button size="sm" disabled={disabled} onClick={() => void run({ op: "resume" })}>取消移交</Button></div>
          : host && <div className="m2-pref-row">
            <div><h3>添加设备</h3><p className="m2-pref-note">{full ? `已满 ${s.limit} 台。请先移除一台不用的设备。` : "扫一扫即可登录，仅限一次，2 分钟内有效。"}</p></div>
            {s.canIssue && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => open("quick")}><QrCode size={16} />显示快捷登录二维码</Button>}
          </div>}
      </>}
      {s.holder && status.drives.length > 0 && <DriveSharing status={status} />}
      {s.holder && !!status.orders?.length && <details className="m2-setting-fold"><summary>跨设备获取队列<ChevronRight size={16} /></summary>
        {status.orders.map(order => <div key={order.key} className="m2-pref-row"><div>{order.title} · {order.op === "replace" ? "换源" : "获取"}
          <p className="m2-pref-note">{orders[order.state]} {order.message}</p></div>
          {host && (order.state === "dispatched" || order.state === "waiting_for_device") && <Button variant="ghost" size="sm"
            aria-label={`取消「${order.title}」的请求`} disabled={disabled} onClick={() => void run({ op: "cancel-order", key: order.key })}>取消</Button>}
        </div>)}</details>}
    </>}
    {!solo && !s.legacy && <div className="m2-sync-settings-account">
      <div className="m2-pref-row">
        <MonitorSmartphone className="shrink-0" size={21} />
        <div className="min-w-0 flex-1"><h3>账号与同步</h3>
          <p className="m2-pref-note">{s.holder ? status.email : s.needsEmail ? "验证邮箱后可以管理影院" : "快捷登录 · 观影设备"}</p>
          {s.mayBill && s.enabled && s.passEnd && !s.expired && s.fresh ? <p className="m2-pref-note">{warning ? deadline(s) : localDate(s.passEnd) + " 到期"}</p> : null}
        </div>
        {s.mayBill && s.enabled && (s.fresh || s.expired) && <Button size="sm" variant={warning ? "primary" : "secondary"}
          disabled={disabled} onClick={() => open("checkout")}>前往续费<ArrowUpRight size={15} /></Button>}
        {!s.holder && <Button size="sm" variant="secondary" disabled={disabled} onClick={() => open("email")}>用邮箱登录</Button>}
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
