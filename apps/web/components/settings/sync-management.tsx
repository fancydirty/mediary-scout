"use client";

import Image from "next/image";
import { STORAGE_BRAND_LABELS, shortDriveLabel } from "@media-track/workflow/storage-brand-labels";
import { useState } from "react";
import { CloudOff, LogOut, Mail, MonitorSmartphone, Server, Ticket, Trash2 } from "lucide-react";
import type { DeviceSummary } from "../../lib/sync/device-summary";
import type { AccountView, DriveChoice } from "../../lib/sync/v2-actions";
import type { SyncDriveCredentialMode, SyncOrderViewState } from "../../lib/sync-types";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useCinemaAccount } from "./sync-client";
import { SyncConfirm, SyncLine, SyncPage } from "./sync-ui";

const providers: Readonly<Record<string, string>> = STORAGE_BRAND_LABELS;
type Modes = Record<string, SyncDriveCredentialMode>;

export function driveName(d: DriveChoice) {
  const brand = Object.hasOwn(providers, d.provider) ? providers[d.provider]! : d.provider;
  return d.label && !d.label.includes(shortDriveLabel(brand)) ? brand + " · " + d.label : d.label || brand;
}

function driveHint(d: DriveChoice, shared: boolean, sharingId?: string): string {
  if (d.storageId === sharingId) return "正在确认共享状态…";
  if (d.sharePending) return "未能确认共享是否已上传，请重新检查状态。";
  return shared ? "组内共用，其他设备可以播放这里的内容。" : "仅本机登录，凭证不会离开这台设备。";
}

export function DriveChoices({ drives, modes, choose, disabled, check, sharingId }: {
  drives: DriveChoice[]; modes: Modes; choose: (id: string, mode: SyncDriveCredentialMode) => void; disabled: boolean;
  check?: () => void; sharingId?: string | undefined;
}) {
  if (!drives.length) return <p className="m2-pref-note">本机暂未登录网盘。以后连接时可以单独选择登录方式。</p>;
  return <div className="m2-sync-drives">
    {drives.map(d => {
      const shared = (modes[d.storageId] ?? d.mode) === "synced";
      return <SyncLine key={d.storageId} name={driveName(d)}
        graphic={Object.hasOwn(providers, d.provider) &&
          <Image unoptimized width={32} height={32} src={"/brands/" + d.provider + ".svg"} alt="" />}
        hint={<>{driveHint(d, shared, sharingId)}
          {d.provider === "pan123" && "多地同时登录可能使其他设备掉线。"}</>}>
        {d.sharePending ? check && <Button variant="secondary" size="sm" disabled={disabled} onClick={check}>重新检查状态</Button>
          : <Switch aria-label={driveName(d) + "组内共用"} checked={shared} disabled={disabled}
            onCheckedChange={value => choose(d.storageId, value ? "synced" : "local_override")} />}
      </SyncLine>;
    })}
  </div>;
}

function driveSwitchBody(mode: SyncDriveCredentialMode, invalid: boolean): string {
  if (invalid) return "网盘状态有变化，请返回列表重新核对。";
  if (mode === "local_override") return "这台设备需要独立登录，其他设备的登录不会改变。";
  return "重新读取组内登录，不覆盖其他设备的凭据。首次共享本机新增的网盘时，组内设备将能使用这份登录。";
}

export function DriveSharing({ account }: { account: AccountView }) {
  const { busy, run, clearMessage } = useCinemaAccount();
  const [draft, setDraft] = useState<{ drive: DriveChoice; mode: SyncDriveCredentialMode }>();
  const [sharingDriveId, setSharingDriveId] = useState<string>();
  const [mismatch, setMismatch] = useState(false);
  const current = draft && account.drives.find(d => d.storageId === draft.drive.storageId);
  const changed = !!draft && (!current || !!current.sharePending || current.provider !== draft.drive.provider ||
    current.mode !== draft.drive.mode || current.label !== draft.drive.label);
  return <SyncPage title="网盘共享">
    <DriveChoices drives={account.drives} modes={{}} disabled={!!busy}
      sharingId={busy === "drive" ? (sharingDriveId ?? (draft?.mode === "synced" ? draft.drive.storageId : undefined)) : undefined} check={() => {
      setDraft(undefined);
      void run({ op: "check" });
    }} choose={(id, mode) => {
      const drive = account.drives.find(d => d.storageId === id);
      if (!drive || drive.sharePending || drive.mode === mode) return;
      setMismatch(false);
      clearMessage();
      setDraft({ drive, mode });
    }} />
    {draft && !current?.sharePending && <SyncConfirm title={"切换" + driveName(draft.drive) + "的登录方式？"} yes="确认"
      disabled={changed || mismatch} cancel={() => setDraft(undefined)}
      body={driveSwitchBody(draft.mode, changed || mismatch)}
      confirm={async () => {
        if (!current || changed || mismatch) return;
        const consumed = draft;
        // Consume the approval before awaiting so a later background refresh
        // returning the prior local mode can never reopen this confirmation.
        setDraft(undefined);
        if (consumed.mode === "synced") setSharingDriveId(current.storageId);
        try {
          const result = await run({ op: "drive", storageId: current.storageId, mode: consumed.mode });
          if (!result && consumed.mode === "synced") {
            const readback = await run({ op: "read" }, { silent: true });
            const latest = readback?.scope === account.scope && readback.drives.find(d =>
              d.storageId === current.storageId && d.provider === current.provider);
            if (latest && (latest.sharePending || latest.mode === "synced")) clearMessage();
            return;
          }
          if (!result) return;
          const applied = result.scope === account.scope && (consumed.mode !== "synced" ||
            result.online && !result.upgradeRequired && result.access.view === "cinema" && result.mayRequestOwnDeletion) &&
            result.drives.some(d => d.storageId === current.storageId && d.provider === current.provider && !d.sharePending && d.mode === consumed.mode);
          if (!applied) {
            setMismatch(true);
            setDraft(consumed);
          }
        } finally {
          setSharingDriveId(undefined);
        }
      }} />}
  </SyncPage>;
}

const states: Record<SyncOrderViewState, string> = {
  waiting_for_device: "等待主机上线", dispatched: "已交给主机", running: "正在处理", done: "已完成", failed: "未成功", cancelled: "已取消",
};

export function OrderQueue({ account }: { account: AccountView }) {
  const { busy, run, summary } = useCinemaAccount();
  return <SyncPage title="跨设备获取队列" size="large">
    {!account.orders?.length && <p className="m2-pref-note">暂无获取请求。</p>}
    {account.orders?.map(order => <SyncLine key={order.key} name={order.title + (order.op === "replace" ? " · 换源" : " · 获取")}
      hint={[states[order.state], order.message].filter(Boolean).join(" · ")}>
      {summary?.role === "host" && order.canCancel !== false && (order.state === "dispatched" || order.state === "waiting_for_device") &&
        <Button variant="ghost" size="sm" aria-label={`取消「${order.title}」的请求`} disabled={!!busy}
          onClick={() => void run({ op: "cancel-order", key: order.key })}>取消</Button>}
    </SyncLine>)}
  </SyncPage>;
}

export function leaveLabel({ hasLocalLibrary, hasLocalDrives, role, surface }: {
  hasLocalLibrary: boolean; hasLocalDrives: boolean; role: string; surface: string;
}) {
  if (surface === "mobile") return "退出登录";
  if (role === "host") return "退出同步组";
  if (role === "standalone") return "退出登录";
  if (hasLocalLibrary) return "退出影院，回到原来的单机片库";
  return hasLocalDrives ? "退出影院，保留本机网盘" : "退出影院，转为全新免费单机";
}

export function passDate(ms: number) {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "long" }).format(ms);
}

function passHint(s: DeviceSummary): string {
  if (s.passEnd && s.passEnd > s.serverNow && !s.expired) {
    const prefix = s.enabled && !s.fresh ? "上次记录 · " : "";
    return prefix + "有效至 " + passDate(s.passEnd);
  }
  if (s.expired) return "已到期，主机仍可在本机使用。";
  return "尚未开通";
}

export function ManageCinema({ s }: { s: DeviceSummary }) {
  const { account, open, busy } = useCinemaAccount();
  const mobile = s.surface === "mobile";
  const host = s.role === "host";
  const verified = s.holder && account?.scope === s.scope && account.mayRequestOwnDeletion;
  const canVerify = host || (!s.enabled && s.needsEmail);
  const canPay = verified && !mobile && s.mayBill && !s.upgradeRequired && (!s.enabled || s.fresh || s.expired);
  const pass = Boolean(s.passEnd && s.passEnd > s.serverNow && !s.expired);
  return <SyncPage title={mobile ? "账号与同步" : "管理影院"}>
    {verified ? <SyncLine icon={Mail} name="影院持有人" hint={account.email} />
      : canVerify && <SyncLine icon={Mail} name="验证邮箱" id="sync-account-email" disabled={!!busy}
          hint={s.expired && !mobile ? "验证持有人邮箱后可续费或管理影院账号。" : "验证持有人邮箱后可管理这座影院。"} onClick={() => open("email")} />}
    {!mobile && (verified || host) && <SyncLine icon={Ticket} name="同步通行证" hint={passHint(s)}>
      {canPay && <Button variant="secondary" id="sync-account-checkout" disabled={!!busy}
        onClick={() => open("checkout")}>{pass || s.expired ? "续费" : "开通"}</Button>}
    </SyncLine>}
    {(s.enabled || s.hasCinema) && <SyncLine icon={MonitorSmartphone} name="设备席位"
      hint={s.enabled && s.access.view !== "locked" ? `已使用 ${s.used} / ${s.limit} 台` : `最多 ${s.limit} 台设备`}
      id="sync-account-seats" disabled={!!busy}
      onClick={verified && !s.enabled && s.access.view !== "locked" ? e => open("roster", e.currentTarget) : undefined} />}
    {verified && host && s.enabled && !s.draining &&
      <SyncLine icon={Server} name="移交主机" hint="选择已验证且在线的观影电脑" id="sync-account-handoff"
        disabled={!!busy} onClick={e => open("roster", e.currentTarget)} />}
    {verified && !host && s.enabled && s.surface === "desktop" && <SyncLine icon={Server} name="将这台设为影院主机"
      id="sync-account-switch" disabled={!!busy} onClick={() => open("switch")} />}
    <SyncLine icon={LogOut} name={leaveLabel(s)} id="sync-account-leave" disabled={!!busy} onClick={() => open("leave")} />
    {verified && host && <SyncLine icon={CloudOff} name="清空云端数据" danger id="sync-account-wipe" disabled={!!busy}
      onClick={() => open("wipe")} />}
    {verified && <SyncLine icon={Trash2} name="注销账号" danger id="sync-account-delete" disabled={!!busy} onClick={() => open("delete")} />}
  </SyncPage>;
}
