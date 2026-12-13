import { ChevronRight, Laptop, Server, Smartphone } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { SyncDeviceView, SyncStatusSnapshot } from "../../lib/sync-types";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

const PLATFORM_ICON = { server: Server, desktop: Laptop, mobile: Smartphone };
const PRESENCE_LABEL = { online: "在线", recent: "近期活跃", offline: "离线", unknown: "状态未知" };
type Device = Pick<SyncDeviceView, "deviceId" | "label" | "role" | "platformKind" | "isSelf" | "holdsPatrol" | "presence" | "evicted">
  & Partial<Pick<SyncDeviceView, "supportsHandoff" | "registered" | "canAcquire">>;

interface RosterProps {
  status: SyncStatusSnapshot;
  pending: boolean;
  onRemove: (deviceId: string) => void;
  onStandby: (deviceId: string, enabled: boolean) => void;
  onTransfer: (deviceId: string) => void;
}

export function SyncRoster(props: RosterProps) {
  const { status } = props;
  const devices: Device[] = status.group?.devices.length ? status.group.devices : [{
    deviceId: status.deviceId, label: status.deviceLabel, role: status.role, platformKind: "desktop",
    isSelf: true, holdsPatrol: status.patrolLease.holderIsSelf && status.patrolLease.active, presence: "unknown", evicted: false,
  }];
  const current = devices.filter(d => !d.evicted);
  const order = (d: Device) => d.role === "primary" ? 0 : d.isSelf ? 1 : 2;
  return (
    <ul className="divide-y divide-rule-subtle" aria-label="影院设备">
      {current.sort((a,b) => order(a) - order(b)).map(d => <DeviceRow key={d.deviceId} {...props} device={d} />)}
    </ul>
  );
}

function DeviceRow({ status, device, pending, onRemove, onStandby, onTransfer }: RosterProps & { device: Device }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"remove" | "move">();
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const Icon = PLATFORM_ICON[device.platformKind];
  const label = device.label.trim() || "未命名设备";
  const host = device.role === "primary" && device.platformKind !== "mobile";
  const standby = status.cinema?.standbyIds.includes(device.deviceId);
  const canEdit = status.role === "primary" && !device.isSelf && !device.evicted;
  const assignable = !!status.cinema && !!device.supportsHandoff && device.registered && device.platformKind !== "mobile";
  const statusText = device.holdsPatrol && (host || standby) ? "正在负责追更" :
    standby && device.presence === "online" && !device.canAcquire ? "缺少可用片源或网盘" : null;

  function close() {
    setOpen(false);
    setConfirm(undefined);
    trigger.current?.focus();
  }

  return (
    <li>
      <div className="m2-pref-row">
        <Icon size={23} strokeWidth={1.65} aria-hidden className="shrink-0 text-ink-2" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 font-medium">
            {label}{device.isSelf && <span className="text-xs font-normal text-ink-2">本机</span>}
          </div>
          <p className="m2-pref-note">
            <span>{host ? "影院主机" : standby ? "备用设备" : "观影设备"}</span>
            {" · "}<span>{PRESENCE_LABEL[device.presence]}</span>
            {statusText && <span className={device.holdsPatrol ? "text-accent-text" : "text-warn"}> · {statusText}</span>}
          </p>
        </div>
        {canEdit && <Button ref={trigger} size="sm" variant="ghost" aria-label={`管理「${label}」`}
          aria-expanded={open} aria-controls={open ? id : undefined} disabled={pending}
          onClick={() => open ? close() : setOpen(true)}>管理<ChevronRight size={15} aria-hidden className={open ? "rotate-90" : ""} /></Button>}
      </div>
      {canEdit && open && (
        <div id={id} className="pb-5 sm:pl-9">
          {!confirm && assignable && (
            <div className="m2-pref-row">
              <label htmlFor={id + "-standby"} className="min-w-0">
                允许在主机离线时接手
                <span className="m2-pref-note">仅在有可用网盘和片源时处理任务。影院设置仍由主机管理。</span>
              </label>
              <Switch id={id + "-standby"} checked={!!standby} disabled={pending} onCheckedChange={value => onStandby(device.deviceId, value)} />
            </div>
          )}
          {confirm ? <>
            <p id={id + "-confirm"} className="mb-3 text-sm leading-6 text-ink-2 [overflow-wrap:anywhere]">
              {confirm === "move"
                ? `将影院交给「${label}」？这台设备会变为观影设备。新主机沿用追更时间，内网片源和消息通道需要在新主机连接。`
                : `移除「${label}」？它下次联网时会退出影院，原有片库保留。设备遗失时，请同时更换恢复密钥。`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant={confirm === "move" ? "primary" : "danger"} disabled={pending} aria-describedby={id + "-confirm"}
                onClick={() => { if (confirm === "move") onTransfer(device.deviceId); else onRemove(device.deviceId); close(); }}>
                {confirm === "move" ? "确认移交" : "确认移除"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(undefined)}>取消</Button>
            </div>
          </> : (
            <div className="flex flex-wrap items-center gap-2">
              {assignable && device.presence === "online" && <Button size="sm" variant="secondary"
                disabled={pending} onClick={() => setConfirm("move")}>移交主机</Button>}
              <Button size="sm" variant="ghost" className="text-danger" disabled={pending} onClick={() => setConfirm("remove")}>移除设备</Button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
