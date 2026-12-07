import { Laptop, Server, Smartphone } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { SyncDeviceRole, SyncDeviceView, SyncStatusSnapshot } from "../../lib/sync-types";
import { Button } from "../ui/button";

export const ROLE_LABEL = { primary: "主处理设备", follower: "观影设备" } satisfies Record<SyncDeviceRole, string>;

const PLATFORM_ICON = { server: Server, desktop: Laptop, mobile: Smartphone } satisfies Record<SyncDeviceView["platformKind"], typeof Server>;
const PRESENCE_LABEL = { online: "在线", recent: "近期活跃", offline: "离线", unknown: "状态未知" } satisfies Record<SyncDeviceView["presence"], string>;

type RosterDevice = Pick<SyncDeviceView, "deviceId" | "label" | "role" | "platformKind" | "isSelf" | "holdsPatrol" | "presence" | "evicted">;

export function SyncRoster({ status, holdsPatrol, pending, onRemove }: {
  status: SyncStatusSnapshot;
  holdsPatrol: boolean;
  pending: boolean;
  onRemove: (deviceId: string) => void;
}) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const devices: RosterDevice[] = status.group?.devices.length ? status.group.devices : [{
    deviceId: status.deviceId,
    label: status.deviceLabel,
    role: status.role,
    platformKind: status.role === "primary" ? "server" : "desktop",
    isSelf: true,
    holdsPatrol,
    presence: "unknown",
    evicted: false,
  }];

  return (
    <ul className="divide-y divide-[var(--m2-rule-subtle)]">
      {devices.map((device) => (
        <DeviceRow
          key={device.deviceId}
          device={device}
          confirming={confirmingId === device.deviceId}
          pending={pending}
          onConfirmingChange={(open) => setConfirmingId(open ? device.deviceId : null)}
          onRemove={() => onRemove(device.deviceId)}
        />
      ))}
    </ul>
  );
}

function DeviceRow({ device, confirming, pending, onConfirmingChange, onRemove }: {
  device: RosterDevice;
  confirming: boolean;
  pending: boolean;
  onConfirmingChange: (open: boolean) => void;
  onRemove: () => void;
}) {
  const confirmId = useId();
  const removeButton = useRef<HTMLButtonElement>(null);
  const Icon = PLATFORM_ICON[device.platformKind];
  const label = device.label.trim() || "未命名设备";
  const canRemove = !device.isSelf && !device.evicted;

  function closeConfirmation() {
    onConfirmingChange(false);
    removeButton.current?.focus();
  }

  return (
    <li className="py-2.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-start gap-2.5">
          <Icon size={17} aria-hidden className="mt-0.5 shrink-0 text-[var(--m2-ink-2)]" />
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium [overflow-wrap:anywhere]">{label}</span>
            {device.isSelf ? <span className="m2-badge">本机</span> : null}
            <span className="m2-badge">{ROLE_LABEL[device.role]}</span>
            {device.holdsPatrol ? <span className="m2-badge m2-badge-ok">负责自动追更</span> : null}
            {device.evicted ? <span className="m2-badge m2-badge-warn">已移出</span> : null}
            <span className="text-xs text-[var(--m2-ink-2)]">{PRESENCE_LABEL[device.presence]}</span>
          </div>
        </div>
        {canRemove ? (
          <Button ref={removeButton} size="sm" variant="ghost" aria-label={`移除「${label}」`} aria-expanded={confirming} aria-controls={confirming ? confirmId : undefined} disabled={pending} onClick={() => onConfirmingChange(!confirming)}>移除</Button>
        ) : null}
      </div>
      {canRemove && confirming ? (
        <div id={confirmId} className="mt-2 space-y-2 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] p-3">
          <p id={`${confirmId}-description`} className="text-xs leading-relaxed text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{`移除「${label}」？它下次联网时会自动退出同步组，那台设备上的片库不会被删除。若设备遗失，请同时更换同步组密钥。`}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="danger" aria-describedby={`${confirmId}-description`} disabled={pending} onClick={() => { closeConfirmation(); onRemove(); }}>确认移除</Button>
            <Button size="sm" variant="ghost" onClick={closeConfirmation}>取消</Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
