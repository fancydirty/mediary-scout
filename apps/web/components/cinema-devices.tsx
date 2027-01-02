"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, ChevronRight, CloudCheck, CloudOff, Laptop, Monitor, MonitorSmartphone, QrCode, RefreshCw,
  ScanLine, Server, Smartphone, TvMinimal, X } from "lucide-react";
import { CLIENT_UPGRADE_MESSAGE, deviceWarning, trialStatus, type DeviceRow, type DeviceSummary } from "../lib/sync/device-summary";
import { Button } from "./ui/button";
import { HostLinks } from "./host-links";
import { ClientDownloadEntry } from "./client-downloads";
import { Popover, PopoverContent, PopoverTrigger, returnTopbarFocus } from "./ui/popover";
import { MOBILE_HOST_GUIDE, useCinemaAccount, type SyncScreen } from "./settings/sync-client";
import { needsHostSetup, TRIAL_SETUP, TRIAL_STARTED, TRIAL_USED, trialUsed } from "./settings/sync-payment";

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

function Row({ row, showPresence, summary }: { row: DeviceRow; showPresence: boolean; summary: DeviceSummary }) {
  const Icon = deviceIcon(row.kind, row.role);
  return <li className={"m2-device-row" + (row.self ? " is-self" : "")}>
    <span className="m2-device-icon"><Icon size={21} strokeWidth={1.8} aria-hidden /></span>
    <div className="min-w-0"><strong>{row.label || "未命名设备"}</strong>
      <p>{roleLabel(row.kind, row.role)}{row.self && row.role !== "standalone" ? " · 本机" : ""}</p>
    </div>
    {row.role === "host" && <HostLinks summary={summary} />}
    {showPresence && <span className="m2-device-presence" data-state={row.presence}>{presenceLabel[row.presence]}</span>}
  </li>;
}

function Continuity() {
  return <div className="pop-continuity" aria-hidden>
    <i className="pop-screen" /><span /><i className="pop-phone" />
  </div>;
}

function devicesFooterLabel(input: {
  full: boolean;
  host: boolean;
  paused: boolean;
  holder: boolean;
  legacy: boolean;
  surface: string;
}): string {
  if (input.full && input.host && !input.paused) return "设备已满，前往管理";
  if (input.host && input.holder && input.surface !== "mobile") return "管理设备与通行证";
  if (input.holder || input.legacy) return "多端同步";
  return "查看设备";
}

export function CinemaDevices({ visible, toggle, storageId }: {
  visible: boolean; toggle: (next: boolean) => void; storageId?: string | undefined;
}) {
  const { summary: s, run, refreshPresence, error, notice, busy, open, clearMessage } = useCinemaAccount();
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (visible) void refreshPresence(); }, [visible, refreshPresence]);
  if (s === null) return null;
  const host = s?.role === "host";
  const warning = s && deviceWarning(s);
  const paused = warning === "expired";
  const preparing = !!s && s.phase === "preparing";
  const soon = warning === "soon";
  const full = !!s && s.used >= s.limit;
  const standalone = !s?.enabled;
  const setup = s && needsHostSetup(s);
  const trial = s && trialStatus(s);
  const usedTrial = s?.mayBill && trialUsed(s);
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
  let label = "影院设备";
  if (paused) label += "，同步已暂停";
  else if (setup) label += trial ? "，" + TRIAL_STARTED : "，通行证已生效，请设置影院主机";
  else if (soon && s) label += "，" + (trial ?? deadline(s));
  if (s?.upgradeRequired) label += "，" + CLIENT_UPGRADE_MESSAGE;

  function renderBody() {
    if (!s) return <p role="status" className="py-6">设备状态暂不可用，请稍后再试。</p>;
    if (s.upgradeRequired && s.enabled && !paused) {
      return <div className="m2-devices-intro" role="status">
        <h3>{CLIENT_UPGRADE_MESSAGE}</h3>
        <p>本机片库和待同步的播放进度已保留。</p>
      </div>;
    }
    if (standalone) {
      let buttonLabel: ReactNode;
      if (s.legacy) buttonLabel = "保留本机片库";
      else if (setup) buttonLabel = "把本机设为影院主机";
      else if (usedTrial) buttonLabel = "购买时长";
      else if (s.holder) buttonLabel = "继续设置同步";
      else if (!intro || s.surface === "mobile") buttonLabel = "用邮箱登录";
      else buttonLabel = <>免费体验 7 天<ArrowRight size={16} aria-hidden /></>;
      let nextScreen: SyncScreen = "email";
      if (s.legacy) nextScreen = "retain";
      else if (setup) nextScreen = "resume-host";
      else if (usedTrial) nextScreen = "checkout";
      else if (s.holder) nextScreen = "consent";
      let introCopy: ReactNode;
      if (s.legacy) {
        introCopy = "检测到旧开发版同步配置。请先保留本机片库，旧云端副本无法通过邮箱恢复。";
      } else if (setup) {
        introCopy = trial ? TRIAL_SETUP : "同步通行证已生效。还需设置影院主机，手机和其他设备才能加入。无需再次付款。";
      } else if (usedTrial) {
        introCopy = TRIAL_USED;
      } else if (s.holder) {
        if (s.accountState === "wiping") introCopy = "正在清理云端副本。旧副本无法恢复，请等清理完成后再继续。";
        else if (s.accountState === "preparing") introCopy = "影院正在准备中。完成首次同步后再检查。";
        else if (s.surface === "mobile" && !s.hasCinema) introCopy = MOBILE_HOST_GUIDE;
        else introCopy = s.hasCinema ? "已验证邮箱，继续连接已有影院。" : "邮箱已验证。请确认要同步的片库和网盘。";
      } else if (s.needsEmail) {
        introCopy = "请重新验证影院持有人的邮箱。";
      } else if (s.surface === "mobile") {
        introCopy = "请先在电脑或 NAS 上设置影院主机，再用同一邮箱登录。";
      } else {
        introCopy = "填个邮箱直接免费试 7 天，不用先付钱。";
      }
      return <div className="m2-devices-intro">
        {s.upgradeRequired && <p role="status">{CLIENT_UPGRADE_MESSAGE}</p>}
        {intro && s.surface !== "mobile" && <><Continuity /><h3>换到手机或客厅电视接着看</h3></>}
        {setup && trial && <h3>{TRIAL_STARTED}</h3>}
        <p>{introCopy}</p>
        <Button disabled={!!busy} onClick={() => action(nextScreen)}>{buttonLabel}</Button>
        {s.holder && (s.accountState === "wiping" || s.accountState === "preparing") && (
          <button type="button" className="m2-sync-safe mt-2" disabled={!!busy} onClick={() => void run({ op: "check" })}>重新检查状态</button>
        )}
      </div>;
    }
    if (paused) {
      return <div className="m2-devices-intro is-paused">
        <h3>同步已暂停 · 本机照常可用</h3>
        {s.upgradeRequired && <p role="status">{CLIENT_UPGRADE_MESSAGE}</p>}
        <p>手机和观影电脑已暂停访问。<br />{s.purgeAt && s.purgeAt > s.serverNow
          ? "云端副本保留至 " + localDate(s.purgeAt) + "。" : "请先确认云端副本是否仍在。"}</p>
        {s.mayBill || s.needsEmail ? <Button disabled={!!busy} onClick={renew}>{s.mayBill ? "前往续费" : "验证邮箱"}<ArrowUpRight size={16} /></Button> : null}
      </div>;
    }
    if (preparing) {
      return <div className="m2-devices-intro">
        <h3>{s.preparingActive ? "正在首次上传片库" : "首次同步尚未完成"}</h3>
        <p>{s.preparingActive
          ? "片库和外挂字幕正在后台加密上传，完成后会自动连接。"
          : "上次首次同步未完成，请前往多端同步继续上传。"}</p>
      </div>;
    }
    return <>
      {trial && s.active && s.fresh && host ? <div className="m2-trial-status" data-soon={soon}>
        <span role="status">{trial}</span>
        {s.mayBill && <button disabled={!!busy} onClick={renew}>购买时长<ChevronRight size={14} aria-hidden /></button>}
      </div> : soon && <div className="m2-devices-line is-soon"><span>{deadline(s)}</span>
        {(s.mayBill || s.needsEmail) && <button disabled={!!busy} onClick={renew}>{s.mayBill ? "前往续费" : "验证邮箱"}<ArrowUpRight size={15} /></button>}
      </div>}
      <div className="m2-devices-line">
        <span role="status">{s.fresh ? <CloudCheck size={17} /> : <CloudOff size={17} />}{busy === "sync" ? "同步中…" : notice || syncTime(s)}</span>
        <button disabled={!!busy} onClick={() => void run({ op: "sync" })}><RefreshCw size={14}
          className={busy === "sync" ? "animate-spin motion-reduce:animate-none" : ""} />立即同步</button>
      </div>
      {s.canAddTv && <div className="mb-4 flex flex-wrap gap-2">
        <Button className="grow" variant="secondary" disabled={!!busy} onClick={() => action("setup-tv")}>
          <TvMinimal size={17} aria-hidden />{full ? "替换电视" : "连接客厅电视"}</Button>
        {!full && <Button className="grow" variant="secondary" disabled={!!busy} onClick={() => action("quick")}>
          <QrCode size={17} aria-hidden />显示快捷登录二维码</Button>}
      </div>}
      {!s.fresh && <p className="m2-device-note">暂时无法确认在线状态，正在显示上次的设备记录。</p>}
      {full && s.canAddTv && <p className="m2-device-note">已满 {s.limit} 台。添加电视时可选择替换一台设备。</p>}
    </>;
  }

  return <Popover open={visible} onOpenChange={value => { clearMessage(); toggle(value); }}>
    <PopoverTrigger asChild>
      <button ref={trigger} className="m2-activity-bell m2-devices" type="button" aria-label={label} title="影院设备">
        <MonitorSmartphone size={22} strokeWidth={1.8} aria-hidden />
        {(warning || s?.upgradeRequired) && <i className="m2-device-warning" aria-hidden />}
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" sideOffset={10} collisionPadding={12} aria-label="影院设备" className="m2-devices-pop"
      onCloseAutoFocus={returnTopbarFocus}>
      <header><h2>影院设备</h2>
        {s?.enabled && !paused && s.used > 0 && <span className="m2-tabular">{s.used} / {s.limit} 台</span>}
        <button type="button" aria-label="收起影院设备" onClick={() => toggle(false)}><X size={14} /></button>
      </header>
      <div className="m2-devices-body">
        <ul>{s && rows.map((row, index) => <Row key={index} row={row} showPresence={showPresence} summary={s} />)}</ul>
        {renderBody()}
        {error && <p role="alert" className="m2-sync-error">{error}</p>}
      </div>
    {s && standalone && s.surface !== "mobile" && !s.legacy && !s.upgradeRequired ? <footer className="is-intro">
        <button aria-label="连接客厅电视" disabled={!!busy} onClick={() => action("setup-tv")}><TvMinimal size={16} aria-hidden />连接客厅电视</button>
      {intro ? <button disabled={!!busy} onClick={() => action("email")}>已有账号登录</button>
        : <button onClick={manage}>多端同步 <ChevronRight size={15} aria-hidden /></button>}
        <ClientDownloadEntry solo onClick={() => action("downloads")} />
      </footer> : s && <footer>
      {preparing && s.surface !== "mobile" && !s.legacy && !s.upgradeRequired &&
          <button disabled={!!busy} onClick={() => action("setup-tv")}><TvMinimal size={16} aria-hidden />连接客厅电视</button>}
        <ClientDownloadEntry solo={standalone} onClick={() => action("downloads")} />
        {standalone && !s.holder && !s.legacy ? <>
          {intro && s.surface === "mobile" && <button disabled={!!busy} onClick={() => action("scan")}><ScanLine size={16} aria-hidden />扫码加入家里的影院</button>}
          <button onClick={manage}>多端同步 <ChevronRight size={15} aria-hidden /></button>
        </> : <>
          {paused && <button disabled={!!busy} onClick={() => void run({ op: "check" })}>重新检查状态</button>}
          <button onClick={manage}>{devicesFooterLabel({ full, host, paused, holder: s.holder, legacy: s.legacy, surface: s.surface })}<ArrowRight size={15} /></button>
        </>}
      </footer>}
    </PopoverContent>
  </Popover>;
}
