"use client";

import { ArrowLeft, ChevronRight, Copy, MonitorSmartphone, QrCode, RefreshCw, ScanLine } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  SyncActionResult,
  SyncDeviceRole,
  SyncDriveCredentialMode,
  SyncDrivePolicyItem,
  SyncOrderView,
  SyncPairingReveal,
  SyncStatusSnapshot,
} from "../../lib/sync-types";
import { ServiceBlock } from "../service-block";
import { settingsNoAutofill } from "../../lib/settings-inputs";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { DriveLogin } from "../add-drive-brand-tabs";
import { TestConnectionButton } from "../test-connection-button";
import type { CinemaChange } from "../../lib/sync";
import { SyncRoster } from "./sync-roster";

const DRIVE_MODE_LABEL = { synced: "组内共用", local_override: "仅本机登录" } satisfies Record<SyncDriveCredentialMode, string>;
const ACTION_NOTICE = {
  enable: "请保存下方的恢复密钥。",
  cinema: "影院设备设置已更新。",
  pair: "已加入同步组。",
  reveal: "",
  "sync-now": "",
  role: "已保存这台设备的设置。",
  "drive-mode": "已保存网盘登录方式。",
  unlink: "已退出同步组，片库仍保留在这台设备上。",
  rotate: "已更换同步组密钥，其他设备请用新邀请码重新加入。",
  "evict-device": "已移除该设备，它下次联网时会自动退出同步组。",
  "cancel-order": "已取消该跨设备请求。",
  "dismiss-notice": "已恢复为本机独立运行。",
} as const;

type DeviceInput = { role?: SyncDeviceRole; deviceLabel?: string; serverUrl?: string };
type DriveModes = Record<string, SyncDriveCredentialMode>;
type SyncCommand =
  | { action: "cinema"; input: CinemaChange }
  | { action: "role"; input: DeviceInput }
  | { action: "enable"; input: DeviceInput & { driveModes?: DriveModes } }
  | { action: "pair"; input: DeviceInput & { keyOrUri: string; role: SyncDeviceRole; confirmMerge?: boolean; driveModes?: DriveModes } }
  | { action: "reveal" | "sync-now"; input?: never }
  | { action: "drive-mode"; input: { storageId: string; credentialMode: SyncDriveCredentialMode } }
  | { action: "unlink"; input: { wipeRemoteVault: boolean } }
  | { action: "rotate"; input: { wipePreviousRemoteVault: boolean } }
  | { action: "evict-device"; input: { deviceId: string } }
  | { action: "cancel-order"; input: { key: string } }
  | { action: "dismiss-notice"; input?: never };

type Action = SyncCommand["action"];
type Feedback = { action: Action; ok: boolean; message: string };
type Mutate = (command: SyncCommand) => Promise<void>;

export async function submitSyncRequest({ action, input }: SyncCommand): Promise<SyncActionResult<{ reveal?: SyncPairingReveal }>> {
  try {
    const response = await fetch(`/api/sync/${action}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      // The remote login proxy can issue a 307; never replay a pairing body to it.
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input ?? {}),
    });
    if (response.status === 401 || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { ok: false, code: "unauthorized", message: "请重新登录后再试。" };
    }
    const result = await response.json() as SyncActionResult<{ reveal?: SyncPairingReveal }>;
    if (response.ok && result?.ok && result.status) return result;
    if (result?.ok === false && typeof result.message === "string") return result;
  } catch {
    // Proxies may respond with HTML, and a network failure may not have a response.
  }
  return { ok: false, code: "request_failed", message: "同步请求未成功，请检查网络后重试。" };
}

function plainSyncMessage(message: string | undefined) {
  // A newer settings panel may still receive copy from an older sync service.
  return message && !/零知识|盲信箱|Vault|E2EE|巡检租约|轮换密钥|密文/i.test(message) ? message : undefined;
}

function failureFeedback(action: Action, result: Extract<SyncActionResult, { ok: false }>): Feedback {
  const message = result.code === "vault_reset"
    ? "云端同步组数据已被清空或重建，请更换同步组密钥，或退出后重新加入。"
    : plainSyncMessage(result.message) ?? "同步请求未成功，请稍后重试。";
  return { action, ok: false, message };
}

export async function syncAfterActivation(onPending: (action: Action) => void, onFeedback: (feedback: Feedback) => void) {
  onPending("sync-now");
  const synced = await submitSyncRequest({ action: "sync-now" });
  if (!synced.ok) onFeedback(failureFeedback("sync-now", synced));
  return synced;
}

export function SyncPanel({ initialStatus, onBack }: { initialStatus: SyncStatusSnapshot; onBack?: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState(initialStatus);
  const [reveal, setReveal] = useState<SyncPairingReveal | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const inFlight = useRef(false);
  const probe = useRef<AbortController | null>(null);

  const refreshStatus = useCallback((expected: SyncStatusSnapshot) => {
    probe.current?.abort();
    const controller = new AbortController();
    probe.current = controller;
    void fetch("/api/sync/status", {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) return;
      const result = await response.json() as SyncActionResult;
      if (controller.signal.aborted || !result.ok) return;
      if (expected.cinemaRole && result.status.cinemaRole && result.status.cinemaRole !== expected.cinemaRole) {
        window.location.reload();
        return;
      }
      setStatus((current) => mergeProbedStatus(current, result.status, expected));
    }).catch(() => { /* The local status remains usable offline. */ });
  }, []);

  useEffect(() => {
    if (!initialStatus.enabled) return;
    const refresh = () => {
      if (!inFlight.current && !document.hidden && panelRef.current && !panelRef.current.closest("[hidden]")) refreshStatus(initialStatus);
    };
    refresh();
    const timer = window.setInterval(refresh, 20_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      probe.current?.abort();
    };
  }, [initialStatus, refreshStatus]);

  const mutate: Mutate = async (command) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const { action } = command;
    setPending(action);
    setFeedback(null);
    try {
      const result = await submitSyncRequest(command);
      if (!result.ok) {
        setFeedback(failureFeedback(action, result));
        if (status.enabled && ["device_evicted", "cinema_changed", "host_required"].includes(result.code)) refreshStatus(status);
        return;
      }
      probe.current?.abort();
      const next = result.status;
      setStatus((current) => sameVault(current, next) && !next.remoteQuota ? { ...next, remoteQuota: current.remoteQuota } : next);
      if (action === "enable" || action === "reveal" || action === "rotate") {
        setReveal(result.reveal ?? null);
      } else if (!next.enabled || !sameVault(status, next)) {
        setReveal(null);
      }
      setFeedback({ action, ok: true, message: ACTION_NOTICE[action] });
      if (action === "enable" || action === "pair" || action === "rotate") {
        const synced = await syncAfterActivation(setPending, setFeedback);
        if (synced.ok) setStatus(synced.status);
        const activated = synced.ok ? synced.status : next;
        if (action === "pair" && synced.ok) {
          window.location.replace("/");
          return;
        }
        if (activated.enabled) refreshStatus(activated);
      } else if (action === "unlink" || action === "dismiss-notice" || status.cinemaRole !== next.cinemaRole) {
        window.location.reload();
      } else if (onBack && action === "sync-now") window.location.replace("/");
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  };

  const feedbackFor = (...actions: Action[]) => (
    feedback && actions.includes(feedback.action) && feedback.message ? (
      <p role={feedback.ok ? "status" : "alert"} className={`mt-2 text-xs leading-relaxed ${feedback.ok ? "text-[var(--m2-ink-2)]" : "text-[var(--m2-danger)]"}`}>
        {feedback.message}
      </p>
    ) : null
  );

  if (!status.enabled) return (
    <SetupSync status={status} pending={pending} mutate={mutate}
      {...(onBack ? { joinOnly: true, onBack } : {})}
      feedback={feedbackFor("enable", "unlink", "dismiss-notice", "pair")} />
  );

  const busy = pending !== null;
  if (onBack) return (
    <div ref={panelRef} aria-busy={busy}>
      <h2 className="m2-card-title">{busy ? "正在同步片库和观看进度…" : "同步未完成"}</h2>
      {feedbackFor("sync-now")}
      {!busy && <div className="mt-4 flex flex-wrap gap-3">
        <Button onClick={() => void mutate({ action: "sync-now" })}>继续同步</Button>
        <Button asChild variant="ghost"><a href="/settings?tab=sync">设备与同步</a></Button>
      </div>}
    </div>
  );
  const host = status.role === "primary";
  const quota = status.remoteQuota;
  const lastSync = status.lastSyncResult;
  const liveCount = status.group?.liveCount ?? 1;
  const maxDevices = status.group?.maxDevices ?? 5;
  const full = status.group?.full ?? liveCount >= maxDevices;
  const cinema = status.cinema;
  const manager = status.group?.devices.find(d => d.deviceId === cinema?.hostId);
  const hint = status.cinemaRole === "standby"
    ? "主机离线时，这台设备可接手有片源的任务。"
    : host ? "这台设备负责管理影院。" : "这台设备可以看电影，也可以把找片任务交给主机。";
  return (
    <div aria-busy={busy} ref={panelRef}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="m2-card-title">影院设备
          <span className={`text-sm font-normal m2-tabular ${full ? "text-warn" : "text-ink-2"}`}>{liveCount} / {maxDevices} 台</span>
        </h2>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void mutate({ action: "sync-now" })}>
          <RefreshCw size={14} aria-hidden className={pending === "sync-now" ? "animate-spin motion-reduce:animate-none" : ""} />
          {pending === "sync-now" ? "正在同步…" : "立即同步"}
        </Button>
      </div>
      <p className="m2-pref-note">{hint}</p>
      {lastSync?.ok === false && feedback?.action !== "sync-now"
        ? <p role="alert" className="m2-pref-note text-warn">{plainSyncMessage(lastSync.message) ?? "同步失败，可重试"}</p>
        : <p className="m2-pref-note m2-tabular">{status.lastSyncAt ? `上次同步 ${formatSyncTime(status.lastSyncAt)}` : "等待首次同步"}</p>}
      {!!lastSync?.skippedOversized && <p className="m2-pref-note text-warn">{lastSync.skippedOversized} 条记录过大，未同步。</p>}
      {feedbackFor("sync-now", "evict-device", "cinema", "pair", "enable", "rotate", "reveal")}
      <div className="mt-4">
        <SyncRoster status={status} pending={busy}
          onStandby={(deviceId, enabled) => cinema && void mutate({ action: "cinema", input: { operation: "standby", deviceId, enabled, revision: cinema.rev } })}
          onTransfer={deviceId => cinema && void mutate({ action: "cinema", input: { operation: "transfer", deviceId, revision: cinema.rev } })}
          onRemove={deviceId => void mutate({ action: "evict-device", input: { deviceId } })} />
        {host && <SyncPairingBlock status={status} full={full} reveal={reveal?.vaultId === status.vaultId ? reveal : null} pending={busy}
          onReveal={() => void mutate({ action: "reveal" })} onHide={() => setReveal(null)}
          mustSave={feedback?.action === "enable" || feedback?.action === "rotate"} />}
      </div>
      <div className="mt-6 border-t border-rule">
        <RoleSettings key={JSON.stringify([status.deviceLabel, status.serverUrl])} status={status} pending={busy} mutate={mutate}>
          {feedbackFor("role")}
        </RoleSettings>
        {status.drives.length > 0 &&
          <details className="m2-setting-fold" id="drive-logins">
            <summary>网盘登录<ChevronRight size={17} aria-hidden /></summary>
            <p className="m2-pref-note">默认使用影院共享的登录。可以为这台设备单独登录同一账号。</p>
            <ul className="mt-3 divide-y divide-rule-subtle pb-4">
              {status.drives.map(drive => <DriveRow key={drive.storageId} drive={drive} pending={busy} mutate={mutate} />)}
            </ul>
            {feedbackFor("drive-mode")}
          </details>}
        {status.orders?.length ? (
          <CrossDeviceOrders orders={status.orders} pending={busy} mutate={mutate}>
            {feedbackFor("cancel-order")}
          </CrossDeviceOrders>
        ) : feedbackFor("cancel-order")}
        {host && <details className="m2-setting-fold">
          <summary>同步详情<ChevronRight size={17} aria-hidden /></summary>
          <div className="m2-tabular space-y-1 pb-4 text-sm text-ink-2">
            {lastSync && <p>拉取 {lastSync.pulled} / 推送 {lastSync.pushed}</p>}
            {quota && <p>同步记录 {formatNumber.format(quota.recordCount)} / {formatNumber.format(quota.maxRecords)} · 字幕空间 {toMB(quota.blobBytes)} MB / {toMB(quota.maxBlobBytes)} MB</p>}
            {cinema && <p>追更时间 {cinema.times.join("、")}（北京时间）</p>}
          </div>
        </details>}
        {!host && cinema && manager?.presence !== "online" &&
          <details className="m2-setting-fold">
            <summary>原主机无法恢复<ChevronRight size={17} aria-hidden /></summary>
            <form method="post" className="space-y-3 pb-5" onSubmit={event => {
              event.preventDefault();
              const keyOrUri = String(new FormData(event.currentTarget).get("keyOrUri") ?? "").trim();
              if (keyOrUri) void mutate({ action: "cinema", input: { operation: "recover", keyOrUri, revision: cinema.rev } });
              event.currentTarget.reset();
            }}>
              <p className="m2-pref-note">输入创建影院时保存的密钥，将本机设为新主机。原主机下次上线会变为观影设备。临时断网无需操作。</p>
              <input name="keyOrUri" aria-label="恢复密钥" className="m2-input m2-secret-masked w-full" placeholder="MS1-…" {...settingsNoAutofill} required />
              <Button size="sm" disabled={busy} type="submit">确认由本机接管影院</Button>
            </form>
          </details>}
        <DangerSettings host={host} pending={busy} mutate={mutate}>{feedbackFor("unlink")}</DangerSettings>
      </div>
    </div>
  );
}

function sameVault(left: SyncStatusSnapshot, right: SyncStatusSnapshot) {
  return left.vaultId === right.vaultId && left.serverUrl === right.serverUrl && left.enabled === right.enabled;
}

export function mergeProbedStatus(current: SyncStatusSnapshot, probed: SyncStatusSnapshot, expected = current): SyncStatusSnapshot {
  if (!sameVault(current, expected)) return current;
  if (sameVault(current, probed)) {
    const { remoteQuota, patrolLease, group, orders, notice } = probed;
    const merged = { ...current, remoteQuota, patrolLease,
      ...(probed.cursor >= current.cursor && (probed.cinema?.rev ?? 0) >= (current.cinema?.rev ?? 0)
        ? { ...(probed.cinema ? { cinema: probed.cinema } : {}), drives: probed.drives, lastSyncAt: probed.lastSyncAt, lastSyncResult: probed.lastSyncResult } : {}) };
    if (group === undefined) delete merged.group;
    else merged.group = group;
    if (orders === undefined) delete merged.orders;
    else merged.orders = orders;
    if (notice === undefined) delete merged.notice;
    else merged.notice = notice;
    return merged;
  }
  // Eviction clears the local device and group IDs, so match against the endpoint that was probed.
  if (current.enabled && !probed.enabled && probed.notice?.kind === "evicted" && current.serverUrl === probed.serverUrl) {
    return probed;
  }
  return current;
}

const formatDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Shanghai" });
const formatNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

function formatSyncTime(value: string | null) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? formatDate.format(timestamp) : "尚未同步";
}

function toMB(bytes: number) {
  return formatNumber.format(bytes / (1024 * 1024));
}

function FieldDisclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-xs font-medium text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)] [&::-webkit-details-marker]:hidden">
        <ChevronRight size={13} aria-hidden className="shrink-0 group-open:rotate-90" />
        {title}
      </summary>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">{children}</div>
    </details>
  );
}

function DeviceNameField({ active = false, defaultValue }: { active?: boolean; defaultValue?: string }) {
  return (
    <label className="min-w-0">
      <span className="m2-field-label">{active ? "本机名称" : "本机名称（可选）"}</span>
      <input className="m2-input w-full" name="deviceLabel" defaultValue={defaultValue} maxLength={128} placeholder="如：家里 NAS / 客厅 Mac mini" autoComplete="off" />
    </label>
  );
}

export function pairingServerOrigin(keyOrUri: string) {
  try {
    const uri = new URL(keyOrUri.trim());
    if (uri.protocol !== "mediary-sync:" || uri.host !== "pair") return null;
    const server = uri.searchParams.get("s");
    if (!server) return null;
    const target = new URL(server);
    return ["http:", "https:"].includes(target.protocol) ? target.origin : null;
  } catch { return null; }
}

export function initialDriveModes(drives: readonly SyncDrivePolicyItem[]): DriveModes {
  return Object.fromEntries(drives.map(drive => [drive.storageId, drive.credentialMode]));
}

export function setupCommand(action: "enable" | "pair", fields: FormData, address: string, defaultAddress: string, keyOrUri: string, driveModes: DriveModes): SyncCommand | null {
  const deviceLabel = String(fields.get("deviceLabel") ?? "").trim();
  const serverUrl = address.trim();
  const common = { ...(deviceLabel ? { deviceLabel } : {}), ...(Object.keys(driveModes).length ? { driveModes } : {}) };
  if (action === "enable") return { action, input: { ...common, role: "primary", ...(serverUrl ? { serverUrl } : {}) } };
  if (!keyOrUri.trim()) return null;
  // Leave the untouched default out so the pairing link can supply its endpoint.
  return { action, input: { ...common, role: "follower", keyOrUri: keyOrUri.trim(),
    ...(fields.has("confirmMerge") ? { confirmMerge: true } : {}),
    ...(serverUrl && serverUrl !== defaultAddress ? { serverUrl } : {}) } };
}

export function SetupSync({ status, pending, mutate, feedback, joinOnly = false, onBack }: {
  status: SyncStatusSnapshot;
  pending: Action | null;
  mutate: Mutate;
  feedback: ReactNode;
  joinOnly?: boolean;
  onBack?: () => void;
}) {
  const { serverUrl, drives, notice } = status;
  const [action, choose] = useState<"enable" | "pair" | null>(joinOnly ? "pair" : null);
  const [address, setAddress] = useState(serverUrl);
  const [keyOrUri, setKeyOrUri] = useState("");
  const [driveModes, setDriveModes] = useState(() => initialDriveModes(drives));
  const pairOrigin = pairingServerOrigin(keyOrUri);
  const addressOverridesLink = !!address.trim() && address.trim() !== serverUrl;
  const busy = pending !== null;
  const joining = action === "pair";
  const merge = joining && (!!status.hasLocalLibrary || drives.length > 0);
  function back() {
    setKeyOrUri("");
    if (onBack) onBack();
    else choose(null);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || busy) return;
    const command = setupCommand(action, new FormData(event.currentTarget), address, serverUrl, keyOrUri, driveModes);
    if (command) void mutate(command);
  }

  return (
    <div aria-busy={busy}>
      {notice?.kind === "evicted" && !action &&
        <ServiceBlock name="已移出同步组" pills={[{ label: notice.quarantined ? "自动追更已暂停" : "已移出", tone: "warn" }]}
          summary={`这台设备已被${notice.byLabel ? `「${notice.byLabel}」` : "组内其他设备"}移出同步组。片库仍保留在本机。`}>
          {notice.quarantined && <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => void mutate({ action: "dismiss-notice" })}>恢复为本机独立使用</Button>}
        </ServiceBlock>}
      {!action ? <>
        <h2 className="m2-card-title">设备与同步</h2>
        <p className="m2-card-note">当前独立使用。连接后，最多 5 台设备可共享片库、观看进度和影伴记忆。</p>
        <div className="mt-5 divide-y divide-rule-subtle">
          <button type="button" className="m2-cinema-choice" onClick={() => choose("enable")} disabled={busy}>
            <MonitorSmartphone size={23} aria-hidden />
            <span>邀请其他设备<span className="m2-pref-note">以这里为主机，创建同步组。</span></span><ChevronRight size={17} aria-hidden />
          </button>
          <button type="button" className="m2-cinema-choice" onClick={() => choose("pair")} disabled={busy}>
            <ScanLine size={23} aria-hidden />
            <span>连接已有影院<span className="m2-pref-note">在这台设备上观看，由原主机负责获取和追更。</span></span><ChevronRight size={17} aria-hidden />
          </button>
        </div>
      </> : <>
        <div className="mb-5 flex items-center gap-2">
          <Button aria-label="返回" variant="ghost" size="icon" disabled={busy} onClick={back}><ArrowLeft size={18} /></Button>
          <h2 className="m2-card-title">{joining ? "连接已有影院" : "邀请其他设备"}</h2>
        </div>
        <form method="post" onSubmit={submit}>
          <fieldset disabled={busy} className="min-w-0 space-y-5">
            {joining ? (
              <label className="block">
                <span className="m2-field-label">邀请码或邀请链接</span>
                <input aria-describedby="pair-help" className="m2-input w-full font-mono m2-secret-masked" type="text"
                  placeholder="邀请码（MS1-…）或邀请链接" value={keyOrUri} onChange={event => setKeyOrUri(event.currentTarget.value)}
                  maxLength={2500} {...settingsNoAutofill} required />
                <span id="pair-help" className="m2-pref-note">在主机打开「设置 → 设备与同步」，点「邀请新设备」。</span>
                {pairOrigin && <span role="status" className="m2-pref-note">同步服务 {pairOrigin}{addressOverridesLink && "（将使用手动填写的地址）"}</span>}
              </label>
            ) : <p className="m2-card-note">本机会负责管理影院、获取影片和自动追更。请妥善保存下一步生成的恢复密钥。</p>}
            <div className="max-w-sm"><DeviceNameField /></div>
            {drives.length > 0 && (
              <div>
                <h3 className="text-[15px] font-semibold">网盘登录</h3>
                <p className="m2-pref-note">{joining
                  ? "同一账号可沿用影院登录，或保留本机登录。主机没有的网盘只留在本机。"
                  : "组内共用时，其他设备可直接播放。选择仅本机登录，其他设备需单独登录这个网盘。"}</p>
                <ul className="mt-2 divide-y divide-rule-subtle">
                  {drives.map(drive => {
                    const label = drive.label || DRIVE_BRANDS.get(drive.provider) || drive.provider;
                    const mode = driveModes[drive.storageId] ?? drive.credentialMode;
                    return (
                      <li key={drive.storageId} className="py-3">
                        <label className="flex flex-wrap items-center justify-between gap-3">
                          <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{label}</span>
                          <select aria-label={`${label}：网盘登录方式`} className="m2-select max-w-full" value={mode}
                            onChange={event => { const mode = event.currentTarget.value as SyncDriveCredentialMode; setDriveModes(current => ({ ...current, [drive.storageId]: mode })); }}>
                            <option value="synced">{DRIVE_MODE_LABEL.synced}</option>
                            <option value="local_override">{DRIVE_MODE_LABEL.local_override}</option>
                          </select>
                        </label>
                        {drive.singleSessionSensitive && <SingleSessionNote mode={mode} />}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            <FieldDisclosure title="同步服务地址">
              <input aria-label="同步服务地址" className="m2-input w-full" type="url" value={address}
                onChange={event => setAddress(event.currentTarget.value)} maxLength={2048} autoComplete="off" />
            </FieldDisclosure>
            {merge && <label className="flex items-start gap-2.5 text-sm leading-6 text-ink-2">
              <input type="checkbox" name="confirmMerge" required className="mt-1 size-4 shrink-0 accent-[var(--m2-accent)]" />
              我同意合并片库、观看进度和影伴记忆，并按以上选择使用网盘登录。原始聊天留在本机。
            </label>}
            {!joining && <p className="m2-pref-note">创建后，片库、所选网盘登录和公网模型配置将加密同步。原始聊天和内网片源留在本机。</p>}
            <Button type="submit" disabled={busy || (joining && !keyOrUri.trim())}>
              {busy ? "正在连接…" : joining ? (merge ? "合并并连接" : "连接影院") : "创建同步组"}
            </Button>
          </fieldset>
        </form>
      </>}
      {feedback}
    </div>
  );
}

export function SyncPairingBlock({ status, full, reveal, pending, onReveal, onHide, children, mustSave }: {
  mustSave?: boolean;
  status: Pick<SyncStatusSnapshot, "maskedKey">;
  full: boolean;
  reveal: SyncPairingReveal | null;
  pending: boolean;
  onReveal: () => void;
  onHide: () => void;
  children?: ReactNode;
}) {
  const inviteId = useId();
  return (
    <div className="mt-4 border-t border-[var(--m2-rule-subtle)] pt-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <dl className="flex min-w-0 flex-wrap gap-x-2 text-xs text-[var(--m2-ink-2)]">
          <dt>邀请码</dt><dd className="break-all font-mono">{status.maskedKey ?? "—"}</dd>
        </dl>
        <Button size="sm" variant="secondary" aria-expanded={!!reveal} aria-controls={inviteId} disabled={!reveal && pending} onClick={reveal ? onHide : onReveal}>
          <QrCode size={14} aria-hidden />{reveal ? (mustSave ? "已保存密钥" : "收起邀请码") : full ? "显示邀请码" : "邀请新设备"}
        </Button>
      </div>
      {full ? <p className="mt-2 text-xs leading-relaxed text-[var(--m2-ink-2)]">当前已满 5 台设备，新设备扫码会提示名额已满，请先移除一台旧设备。</p> : null}
      <div id={inviteId}>{reveal ? <PairingDetails key={reveal.vaultId} reveal={reveal} /> : null}</div>
      {children}
    </div>
  );
}

function PairingDetails({ reveal }: { reveal: SyncPairingReveal }) {
  const [copyResult, setCopyResult] = useState<"key" | "link" | "manual-key" | "manual-link" | null>(null);
  const manual = copyResult === "manual-key" || copyResult === "manual-link";
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus(); }, []);

  async function copy(kind: "key" | "link") {
    try {
      await navigator.clipboard.writeText(kind === "key" ? reveal.formattedKey : reveal.pairingUri);
      setCopyResult(kind);
    } catch {
      setCopyResult(kind === "key" ? "manual-key" : "manual-link");
    }
  }

  return (
    <div ref={region} role="group" aria-label="邀请码与二维码" tabIndex={-1} className="mt-4 flex flex-col gap-4 rounded-lg sm:flex-row sm:items-start">
      {/* A private, on-demand data URL must stay local rather than go through an image optimizer. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={reveal.qrDataUrl} alt="同步组邀请二维码" width={176} height={176} className="h-auto max-w-full shrink-0 rounded-lg [image-rendering:pixelated]" />
      <div className="min-w-0 flex-1 space-y-2.5">
        <code className="block break-all rounded-lg bg-[var(--m2-paper-2)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]">{reveal.formattedKey}</code>
        <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">邀请码也是恢复密钥。持有人能访问片库和共享的网盘登录，请妥善保管，只给自己的设备使用。</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => void copy("key")}><Copy size={13} aria-hidden />复制邀请码</Button>
          <Button size="sm" variant="secondary" onClick={() => void copy("link")}>复制邀请链接</Button>
        </div>
        {copyResult ? <p role="status" className="text-xs text-[var(--m2-ink-2)]">{manual ? "无法访问剪贴板，请手动复制。" : copyResult === "key" ? "已复制邀请码。" : "已复制邀请链接。"}</p> : null}
        {manual ? (
          <input aria-label={copyResult === "manual-key" ? "邀请码（手动复制）" : "邀请链接（手动复制）"} className="m2-input w-full font-mono" readOnly value={copyResult === "manual-key" ? reveal.formattedKey : reveal.pairingUri} onFocus={(event) => event.currentTarget.select()} />
        ) : null}
      </div>
    </div>
  );
}

function RoleSettings({ status, pending, mutate, children }: { status: SyncStatusSnapshot; pending: boolean; mutate: Mutate; children: ReactNode }) {
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const deviceLabel = String(fields.get("deviceLabel") ?? "").trim();
    const serverUrl = String(fields.get("serverUrl") ?? "").trim() || status.defaultServerUrl;
    if (!deviceLabel) return;
    void mutate({ action: "role", input: { deviceLabel,
      ...(status.role === "primary" && serverUrl !== status.serverUrl ? { serverUrl } : {}),
    } });
  }
  return (
    <details className="m2-setting-fold">
      <summary><span>本机名称</span><span className="ml-auto truncate text-sm text-ink-2">{status.deviceLabel}</span><ChevronRight size={17} aria-hidden /></summary>
      <form method="post" onSubmit={save} className="pb-4">
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          <DeviceNameField active defaultValue={status.deviceLabel} />
          {status.role === "primary" && <FieldDisclosure title="同步服务地址">
            <input aria-label="同步服务地址" className="m2-input w-full" name="serverUrl" type="url" defaultValue={status.serverUrl} placeholder={status.defaultServerUrl} maxLength={2048} autoComplete="off" />
          </FieldDisclosure>}
          <Button size="sm" variant="secondary" type="submit" disabled={pending}>保存设置</Button>
        </fieldset>
      </form>
      {children}
    </details>
  );
}

const DRIVE_BRANDS = new Map([
  ["pan115", "115 网盘"], ["quark", "夸克网盘"], ["uc", "UC 网盘"],
  ["guangya", "光鸭云盘"], ["tianyi", "天翼云盘"], ["pan123", "123 云盘"],
]);

function SingleSessionNote({ mode }: { mode: SyncDriveCredentialMode }) {
  return (
    <p className="mt-2 text-xs leading-relaxed text-[var(--m2-ink-2)]">
      {mode === "local_override"
        ? "123 云盘现在推荐设为「组内共用」，由主处理设备统一执行，避免多端分别扫码互踢。"
        : "123 云盘同一时间只允许一个登录会话：保持组内共用即可，请勿在其他设备上单独重复扫码。"}
    </p>
  );
}

function DriveRow({ drive, pending, mutate }: { drive: SyncDrivePolicyItem; pending: boolean; mutate: Mutate }) {
  const brand = DRIVE_BRANDS.get(drive.provider) ?? drive.provider;
  const frozen = drive.status === "frozen";
  const loggedIn = drive.credentialEpoch > 0;
  const synced = drive.credentialMode === "synced";
  const [login, setLogin] = useState(false);
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="m2-badge">{brand}</span>
          {drive.label && drive.label !== brand ? <span className="text-sm font-medium [overflow-wrap:anywhere]">{drive.label}</span> : null}
          <span className={`m2-badge ${frozen || !loggedIn ? "m2-badge-warn" : "m2-badge-ok"}`}>{frozen ? "本机掉线" : !loggedIn ? "需要登录" : "本机正常"}</span>
        </div>
        <label className="inline-flex items-center gap-2.5 text-xs text-[var(--m2-ink-2)]">
          <Switch checked={synced} disabled={pending} aria-label={`${drive.label || brand}：组内共用`} onCheckedChange={(checked) => void mutate({ action: "drive-mode", input: { storageId: drive.storageId, credentialMode: checked ? "synced" : "local_override" } })} />
          <span>{DRIVE_MODE_LABEL[drive.credentialMode]}</span>
        </label>
      </div>
      {drive.singleSessionSensitive ? <SingleSessionNote mode={drive.credentialMode} /> : null}
      {!synced && <div className="mt-3">
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" disabled={pending} aria-expanded={login}
            onClick={() => setLogin(!login)}>{login ? "收起登录" : "在本机登录"}</Button>
          <TestConnectionButton storageId={drive.storageId} />
        </div>
        {login && <div className="mt-4"><p className="m2-pref-note mb-3">请登录影院中已连接的同一账号。</p><DriveLogin provider={drive.provider} /></div>}
      </div>}
    </li>
  );
}

const DANGER_ACTIONS = [
  { action: "rotate", label: "更换同步组密钥", summary: "其他设备需要用新邀请码重新加入。", wipeLabel: "同时清空旧同步组的云端数据" },
  { action: "unlink", label: "退出同步组", summary: "本机不再同步，但片库仍保留在这台设备上。", wipeLabel: "同时清空云端同步组数据（组内所有设备都将停止同步）" },
] as const;

function DangerSettings({ host, pending, mutate, children }: { host: boolean; pending: boolean; mutate: Mutate; children: ReactNode }) {
  const [confirmation, setConfirmation] = useState<"unlink" | "rotate" | null>(null);

  return (
    <ServiceBlock name={host ? "更换密钥与退出" : "退出影院"} collapsible summary="">
      <div className="grid gap-5 sm:grid-cols-2">
        {DANGER_ACTIONS.filter(item => host || item.action === "unlink").map(({ action, label, summary, wipeLabel }) => {
          const confirming = confirmation === action;
          return (
            <form key={action} method="post" onSubmit={(event) => {
              event.preventDefault();
              if (!confirming) {
                setConfirmation(action);
                return;
              }
              const wipe = host && new FormData(event.currentTarget).has("wipe");
              event.currentTarget.reset();
              setConfirmation(null);
              void mutate(action === "rotate"
                ? { action, input: { wipePreviousRemoteVault: wipe } }
                : { action, input: { wipeRemoteVault: wipe } });
            }}>
              <fieldset disabled={pending || (confirmation !== null && !confirming)} className="min-w-0 space-y-2.5">
                <legend className="text-sm font-medium">{label}</legend>
                <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">{summary}</p>
                {host && <label className="flex items-start gap-2 text-xs leading-relaxed text-[var(--m2-ink)]">
                  <input type="checkbox" name="wipe" className="size-4 shrink-0 accent-[var(--m2-accent)]" />
                  {wipeLabel}
                </label>}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant={confirming ? "danger" : "secondary"} type="submit">{confirming ? `确认${label}` : label}</Button>
                  {confirming ? <Button size="sm" variant="ghost" type="reset" onClick={() => setConfirmation(null)}>取消</Button> : null}
                </div>
              </fieldset>
            </form>
          );
        })}
      </div>
      {children}
    </ServiceBlock>
  );
}

const ORDER_STATE_LABEL = {
  running: "正在处理",
  dispatched: "已交给主处理设备",
  waiting_for_device: "等待主处理设备上线",
  done: "已完成",
  failed: "未成功",
  cancelled: "已取消",
} satisfies Record<SyncOrderView["state"], string>;

function CrossDeviceOrders({ orders, pending, mutate, children }: { orders: SyncOrderView[]; pending: boolean; mutate: Mutate; children: ReactNode }) {
  return (
    <ServiceBlock name="跨设备获取队列" summary="" collapsible defaultOpen={orders.some(o => o.state === "running" || o.state === "waiting_for_device")}>
      <ul className="divide-y divide-[var(--m2-rule-subtle)]">
        {orders.map((order) => {
          const canCancel = order.state === "dispatched" || order.state === "waiting_for_device";
          const stateLabel = order.state === "dispatched" && order.executorLabel ? `已交给 ${order.executorLabel}` : ORDER_STATE_LABEL[order.state];
          const message = plainSyncMessage(order.message);
          return (
            <li key={order.key} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-sm font-medium [overflow-wrap:anywhere]">{order.title}</span>
                  <span className="m2-badge">{order.op === "replace" ? "换源" : "获取"}</span>
                  <span className="text-xs text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{stateLabel}</span>
                </div>
                {canCancel ? (
                  <Button size="sm" variant="ghost" aria-label={`取消「${order.title}」的请求`} disabled={pending} onClick={() => void mutate({ action: "cancel-order", input: { key: order.key } })}>取消</Button>
                ) : null}
              </div>
              {message ? <p className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{message}</p> : null}
            </li>
          );
        })}
      </ul>
      {children}
    </ServiceBlock>
  );
}
