"use client";

import { useRef } from "react";
import { ArrowRight, ArrowUpRight, ChevronRight, CloudCheck, CloudOff, Laptop, Mail, Monitor, MonitorSmartphone, QrCode, RefreshCw,
  ScanLine, Server, Smartphone, TvMinimal, X } from "lucide-react";
import { deviceWarning, type DeviceRow, type DeviceSummary } from "../lib/sync/device-summary";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger, returnTopbarFocus } from "./ui/popover";
import { useCinemaAccount, type SyncScreen } from "./settings/sync-client";

export const presenceLabel = { online: "在线", recent: "近期活跃", offline: "离线", unknown: "状态未知" };
export const deviceIcon = (kind: string, role: string) => {
  if (kind === "nas") return Server;
  if (kind === "mobile") return Smartphone;
  if (kind === "tv") return TvMinimal;
  return role === "host" ? Monitor : Laptop;
};
export const roleLabel = (kind: string, role: string) => {
  if (kind === "tv") return "电视";
  if (role === "host") return "影院主机";
  if (role === "standby") return "备用观影电脑";
  if (role === "standalone") return kind === "mobile" ? "手机" : "本机独立使用 · 永久免费";
  return kind === "mobile" ? "手机" : "观影电脑";
};

export function localDate(timestamp: number) {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23", timeZoneName: "short", timeZone: "Asia/Shanghai" }).format(timestamp);
}
export function syncTime(s: DeviceSummary) {
  if (!s.lastSuccessAt) return "尚未完成同步";
  const elapsed = Math.max(0, s.serverNow - s.lastSuccessAt);
  if (elapsed < 60_000 && s.fresh) return "刚刚同步";
  if (elapsed < 3_600_000 && s.fresh) return Math.max(1, Math.floor(elapsed / 60_000)) + " 分钟前同步";
  return "上次同步于 " + localDate(s.lastSuccessAt);
}
export function deadline(s: DeviceSummary) {
  const left = (s.passEnd ?? 0) - s.serverNow;
  return left > 86_400_000 ? "同步还剩 " + Math.ceil(left / 86_400_000) + " 天" : localDate(s.passEnd!) + " 到期";
}

function Row({ row, showPresence }: { row: DeviceRow; showPresence: boolean }) {
  const Icon = deviceIcon(row.kind, row.role);
  return <li className={"m2-device-row" + (row.self ? " is-self" : "")}>
    <span className="m2-device-icon"><Icon size={21} strokeWidth={1.8} aria-hidden /></span>
    <div className="min-w-0"><strong>{row.label || "未命名设备"}</strong>
      <p>{roleLabel(row.kind, row.role)}{row.self && row.role !== "standalone" ? " · 本机" : ""}</p>
    </div>
    {showPresence && <span className="m2-device-presence" data-state={row.presence}>{presenceLabel[row.presence]}</span>}
  </li>;
}

function Continuity() {
  return <div className="pop-continuity m2-tabular" aria-label="双屏续看示意">
    <div className="frame"><div className="cap"><b>电脑</b><span>间谍过家家 S1E5</span></div>
      <div className="bar"><i /></div></div>
    <ArrowRight size={16} aria-hidden />
    <div className="frame"><div className="cap"><b>手机</b><span>08:12</span></div>
      <div className="bar"><i /></div></div>
  </div>;
}

export function CinemaDevices({ visible, toggle, storageId }: {
  visible: boolean; toggle: (next: boolean) => void; storageId?: string | undefined;
}) {
  const { summary: s, run, error, notice, busy, open, clearMessage } = useCinemaAccount();
  const trigger = useRef<HTMLButtonElement>(null);
  if (s === null) return null;
  const host = s?.role === "host";
  const warning = s && deviceWarning(s);
  const paused = warning === "expired";
  const preparing = !!s && s.phase === "preparing";
  const soon = warning === "soon";
  const full = !!s && s.used >= s.limit;
  const standalone = !s?.enabled;
  const intro = s && standalone && !s.holder && !s.legacy && !s.needsEmail && s.phase !== "preview";
  const current: DeviceRow | null = s ? { self: true, label: s.localLabel, role: s.role, kind: s.surface, presence: "unknown" } : null;
  const showPresence = !standalone && !paused && !preparing;
  const localRows = current ? [current] : [];
  const rows = showPresence && s?.roster.length ? s.roster : localRows;
  function action(next: SyncScreen) {
    toggle(false);
    open(next, trigger.current);
  }
  function manage() {
    toggle(false);
    const params = new URLSearchParams(window.location.search);
    const drive = storageId ?? params.get("w") ?? /^\/w\/([^/]+)/.exec(window.location.pathname)?.[1];
    const q = new URLSearchParams({ tab: "sync" });
    if (drive) q.set("w", drive);
    window.location.assign("/settings?" + q.toString());
  }
  const renew = () => action(s?.mayBill ? "checkout" : "email");
  const label = warning ? "影院设备，" + (paused ? "同步已暂停" : deadline(s!)) : "影院设备";
  return <Popover open={visible} onOpenChange={value => { clearMessage(); toggle(value); }}>
    <PopoverTrigger asChild>
      <button ref={trigger} className="m2-activity-bell m2-devices" type="button" aria-label={label} title="影院设备">
        <MonitorSmartphone size={22} strokeWidth={1.8} aria-hidden />
        {warning && <i className="m2-device-warning" aria-hidden />}
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" sideOffset={10} collisionPadding={12} aria-label="影院设备" className="m2-devices-pop"
      onCloseAutoFocus={returnTopbarFocus}>
      <header><h2>影院设备</h2>
        {s?.enabled && !paused && s.used > 0 && <span className="m2-tabular">{s.used} / {s.limit} 台</span>}
        <button type="button" aria-label="收起影院设备" onClick={() => toggle(false)}><X size={14} /></button>
      </header>
      <div className="m2-devices-body">
        <ul>{rows.map((row, index) => <Row key={index} row={row} showPresence={showPresence} />)}</ul>
        {!s ? <p role="status" className="py-6">设备状态暂不可用，请稍后再试。</p> : standalone ?
          <div className="m2-devices-intro">
            {intro && s.surface !== "mobile" && <h3>合上电脑，手机接着看</h3>}
            <p>{(() => {
              if (s.legacy) return "检测到旧开发版同步配置。请先保留本机片库，旧云端副本无法通过邮箱恢复。";
              if (s.holder) {
                if (s.accountState === "wiping") return "正在清理云端副本。旧副本无法恢复，请等清理完成后再继续。";
                if (s.accountState === "preparing") return "影院正在准备中。完成首次同步后再检查。";
                return s.hasCinema ? "已验证邮箱，继续连接已有影院。" : "邮箱已验证。请确认要同步的片库和网盘。";
              }
              if (s.surface === "mobile" || s.needsEmail) return "使用影院主机上的邮箱登录，接着看之前的片库。";
              return <>最多 {s.limit} 台设备共享片库、进度和 Cue 偏好。主机还是这台，负责找片和追更。</>;
            })()}</p>
            {intro && s.surface !== "mobile" && <Continuity />}
            <Button disabled={!!busy} onClick={() => action(s.legacy ? "retain" : s.holder ? "consent" : "email")}>
              {s.legacy ? "保留本机片库" : s.holder ? "继续设置同步" : !intro || s.surface === "mobile" ? "用邮箱登录"
                : <><Mail size={17} aria-hidden />用邮箱开通或登录</>}
            </Button>
            {intro && s.surface !== "mobile" && <p className="pop-note">第一次用会自动开通，已有账号会直接登录。</p>}
            {s.holder && (s.accountState === "wiping" || s.accountState === "preparing") && (
              <button type="button" className="m2-sync-safe mt-2" disabled={!!busy} onClick={() => void run({ op: "check" })}>重新检查状态</button>
            )}
          </div> : paused ? <div className="m2-devices-intro is-paused">
            <h3>同步已暂停 · 本机照常可用</h3>
            <p>手机和观影电脑已暂停访问。<br />{s.purgeAt && s.purgeAt > s.serverNow
              ? "云端副本保留至 " + localDate(s.purgeAt) + "。" : "请先确认云端副本是否仍在。"}</p>
            {s.mayBill || s.needsEmail ? <Button disabled={!!busy} onClick={renew}>{s.mayBill ? "前往续费" : "用邮箱登录"}<ArrowUpRight size={16} /></Button> : null}
          </div> : preparing ? <div className="m2-devices-intro">
            <h3>{s.preparingActive ? "正在首次上传片库" : "首次同步尚未完成"}</h3>
            <p>{s.preparingActive
              ? "片库和外挂字幕正在后台加密上传，完成后会自动连接。"
              : "上次首次同步未完成，请前往设备与同步继续上传。"}</p>
          </div> : <>
            {soon && <div className="m2-devices-line is-soon"><span>{deadline(s)}</span>
              {(s.mayBill || s.needsEmail) && <button disabled={!!busy} onClick={renew}>{s.mayBill ? "前往续费" : "验证邮箱"}<ArrowUpRight size={15} /></button>}
            </div>}
            <div className="m2-devices-line">
              <span role="status">{s.fresh ? <CloudCheck size={17} /> : <CloudOff size={17} />}{busy === "sync" ? "同步中…" : notice || syncTime(s)}</span>
              <button disabled={!!busy} onClick={() => void run({ op: "sync" })}><RefreshCw size={14}
                className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />立即同步</button>
            </div>
            {(s.canIssue || s.canAddTv) && <div className="mb-4 flex flex-wrap gap-2">
              {s.canAddTv && <Button className="grow" variant="secondary" disabled={!!busy} onClick={() => action("tv")}>
                <TvMinimal size={17} aria-hidden />添加电视</Button>}
              {s.canIssue && <Button className="grow" variant="secondary" disabled={!!busy} onClick={() => action("quick")}>
                <QrCode size={17} aria-hidden />显示快捷登录二维码</Button>}
            </div>}
            {!s.fresh && <p className="m2-device-note">暂时无法确认在线状态，正在显示上次的设备记录。</p>}
            {full && s.canAddTv && <p className="m2-device-note">已满 {s.limit} 台。添加电视时可选择替换一台设备。</p>}
          </>}
        {error && <p role="alert" className="m2-sync-error">{error}</p>}
      </div>
      {s && <footer className={intro ? "is-intro" : undefined}>
        {standalone && !s.holder && !s.legacy ? <>
          {intro && s.surface === "mobile" && <button disabled={!!busy} onClick={() => action("scan")}><ScanLine size={16} aria-hidden />扫码加入家里的影院</button>}
          <button onClick={manage}>设备与同步 <ChevronRight size={15} aria-hidden /></button>
        </> : <>
          {paused && <button disabled={!!busy} onClick={() => void run({ op: "check" })}>重新检查状态</button>}
          <button onClick={manage}>{full && host && !paused ? "设备已满，前往管理" : host && s.holder && s.surface !== "mobile" ? "管理设备与通行证"
            : s.holder || s.legacy ? "设备与同步" : "查看设备"}<ArrowRight size={15} /></button>
        </>}
      </footer>}
    </PopoverContent>
  </Popover>;
}
