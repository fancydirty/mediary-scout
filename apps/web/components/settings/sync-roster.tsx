"use client";

import { useRef, useState } from "react";
import { Mail, Monitor, RefreshCw, Server, Smartphone, Trash2, Tv } from "lucide-react";
import { classifyDevicePresence, PRESENCE_ONLINE_WINDOW_MS, type PresenceTier } from "@media-track/workflow/sync";
import type { AccountView } from "../../lib/sync/v2-actions";
import { deviceLabels, deviceSummary } from "../../lib/sync/device-summary";
import { presenceLabel } from "../cinema-devices";
import { HostLinks } from "../host-links";
import { useCinemaAccount } from "./sync-client";
import { SyncConfirm, SyncLine, SyncPage, SyncSheet } from "./sync-ui";

export function rosterIcon(kind: string) {
  switch (kind) {
    case "nas": return Server;
    case "tv": return Tv;
    case "mobile": return Smartphone;
    default: return Monitor;
  }
}

function deviceRoleLabel(role: Device["role"]) {
  switch (role) {
    case "host": return "主机";
    case "standby": return "备用观影端";
    default: return "观影端";
  }
}

function rosterConfirmBody(label: string, mode: "assign" | "remove", assignable: boolean) {
  if (mode === "remove") {
    return <><bdi>{label}</bdi> 下次联网时将清除共享副本。原有片库和本机独立登录不受影响。</>;
  }
  if (!assignable) {
    return <><bdi>{label}</bdi> 暂时无法接管，请重新检查设备状态。</>;
  }
  return <><bdi>{label}</bdi> 将接手找片和追更。当前主机会暂停接单，请在目标电脑验证邮箱并完成移交。仅本机登录的网盘和私网连接器需重新连接。</>;
}

function lastSeen(tier: PresenceTier, at: number, now: number) {
  const day = (ms: number) => Math.floor((ms + 8 * 3_600_000) / 86_400_000);
  return tier === "offline" && day(now) - day(at) === 1 ? "昨天在线" : presenceLabel[tier];
}

type Device = NonNullable<AccountView["devices"]>[number];

export function SyncRoster({ status }: { status: AccountView }) {
  const { summary, busy, run, open, error, clearMessage } = useCinemaAccount();
  const [target, select] = useState<{ slot: string; mode?: "assign" | "remove" } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const base = deviceSummary(status);
  const s = summary && summary.scope === status.scope && summary.revision >= status.revision ? summary : base;
  const prejoin = !s.enabled && !status.enabled;
  const prejoinFresh = s.fresh && base.observedAt !== null &&
    s.serverNow >= base.observedAt - 60_000 &&
    s.serverNow - base.observedAt <= PRESENCE_ONLINE_WINDOW_MS;
  const fresh = prejoin ? prejoinFresh : s.active && s.fresh && !s.expired;
  const devices = status.devices ?? [];
  const labels = deviceLabels(devices, s.localLabel);
  const labelOf = (d: Device) => labels.get(d.slot)!;
  const detailsAligned = (!s.detailsRevision && !status.detailsRevision) ||
    Boolean(s.detailsRevision && s.detailsRevision === status.detailsRevision);
  const tier = (d: Device): PresenceTier => {
    if (!fresh) return "unknown";
    if (!prejoin && d.self) return s.roster.find(r => r.self)?.presence ?? "unknown";
    if (!prejoin && !detailsAligned) {
      const label = labelOf(d);
      const matches = s.roster.filter(r => r.label === label && r.kind === d.kind && r.role === d.role && r.self === d.self);
      return matches.length === 1 ? matches[0]!.presence : "unknown";
    }
    return classifyDevicePresence(d.lastSeenAt, prejoin ? s.serverNow : status.serverNow);
  };
  const verifySelfForHost = (d: Device) => d.self && s.enabled && s.surface === "desktop" &&
    !s.holder && !s.needsEmail && s.role === "viewer" && d.role !== "host" && !s.upgradeRequired;
  const promoteSelf = (d: Device) => d.self && s.enabled && s.surface === "desktop" &&
    s.holder && d.role !== "host" && s.role !== "host";
  const editable = (d: Device) => !s.upgradeRequired && (
    verifySelfForHost(d) || (s.holder && (promoteSelf(d) || (!d.self && d.role !== "host" && (s.role === "host" || prejoin))))
  );
  const current = devices.find(d => d.slot === target?.slot && editable(d));
  const assignable = current?.kind === "desktop" && !current.self && s.role === "host" &&
    !s.draining && detailsAligned && tier(current) === "online" && current.ownerVerified === true;
  function dismiss() { clearMessage(); select(null); }
  function renderDeviceActions(device: Device) {
    if (verifySelfForHost(device)) {
      return <SyncLine icon={Mail} name="验证持有人邮箱以设为影院主机" disabled={!!busy}
        onClick={() => { dismiss(); open("email", trigger.current); }} />;
    }
    if (promoteSelf(device)) {
      return <SyncLine icon={Server} name="将这台设为影院主机" disabled={!!busy}
        onClick={() => { dismiss(); open("switch", trigger.current); }} />;
    }
    return <>
      {assignable && <SyncLine icon={Server} name="设为主机" disabled={!!busy}
        onClick={() => select({ slot: device.slot, mode: "assign" })} />}
      {device.kind === "desktop" && s.role === "host" && !s.draining &&
        <SyncLine icon={RefreshCw} name="刷新设备验证状态" disabled={!!busy}
          hint={device.ownerVerified ? "已验证持有人邮箱" : "在线并验证持有人邮箱后才能接管"}
          onClick={() => void run({ op: "roster" })} />}
      <SyncLine icon={Trash2} name="移除设备" danger disabled={!!busy}
        onClick={() => select({ slot: device.slot, mode: "remove" })} />
    </>;
  }
  if (!devices.length) return <p className="m2-pref-note" role="status">暂无设备记录，请重新检查状态。</p>;
  return <>
    <ul aria-label="影院设备" className="roster" ref={list} tabIndex={-1}>
      {devices.map(d => {
        const presence = tier(d);
        const role = deviceRoleLabel(d.role);
        return <li key={d.slot}>
          <SyncLine name={<bdi>{labelOf(d)}</bdi>} icon={rosterIcon(d.kind)} chevron={false} disabled={!!busy}
            hint={<>{role}{d.self && " · 本机"}{d.role === "host" && d.self && status.mayRunCinemaJobs && s.active && fresh && !s.draining && " · 正在负责追更"}</>}
            onClick={d.role !== "host" && editable(d) ? event => {
              trigger.current = event.currentTarget;
              clearMessage();
              select({ slot: d.slot });
            } : undefined}>
            {d.role === "host" && !prejoin && (d.self ? s.role === "host" : detailsAligned) && <HostLinks summary={s} />}
            <span className="sync-presence" data-state={presence}><i />{lastSeen(presence, d.lastSeenAt, s.serverNow)}</span>
          </SyncLine>
        </li>;
      })}
    </ul>
    {current && target && <SyncSheet dismiss={() => { if (!busy) dismiss(); }}
      restore={() => trigger.current?.isConnected ? trigger.current : list.current}>
      <SyncPage title="设备管理" body={<bdi>{labelOf(current)}</bdi>}>
        {renderDeviceActions(current)}
        {!target.mode && error && <p role="alert" className="m2-sync-error">{error}</p>}
      </SyncPage>
      {target.mode && <SyncConfirm title={target.mode === "assign" ? "移交影院主机？" : "移除这台设备？"}
        body={rosterConfirmBody(labelOf(current), target.mode, assignable)}
        disabled={target.mode === "assign" && !assignable} danger={target.mode === "remove"}
        yes={target.mode === "assign" ? "确认移交" : "确认移除"} cancel={() => select({ slot: current.slot })}
        confirm={async () => {
          if (await run(target.mode === "assign" ? { op: "drain", target: current.slot } : { op: "remove", slot: current.slot })) dismiss();
        }} />}
    </SyncSheet>}
  </>;
}
