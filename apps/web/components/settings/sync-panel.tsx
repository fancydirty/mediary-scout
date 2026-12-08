"use client";

import { ChevronRight, Copy, QrCode, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  SyncActionResult,
  SyncDeviceRole,
  SyncDriveCredentialMode,
  SyncDrivePolicyItem,
  SyncEvictionNotice,
  SyncOrderView,
  SyncPairingReveal,
  SyncStatusSnapshot,
} from "../../lib/sync-types";
import { ServiceBlock } from "../service-block";
import { settingsNoAutofill } from "../../lib/settings-inputs";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ROLE_LABEL, SyncRoster } from "./sync-roster";

const DRIVE_MODE_LABEL = { synced: "组内共用", local_override: "仅本机登录" } satisfies Record<SyncDriveCredentialMode, string>;
const ACTION_NOTICE = {
  enable: "同步组已创建，用邀请码把其他设备加进来吧。",
  pair: "已加入同步组。",
  reveal: "",
  "sync-now": "已完成同步。",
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
  | { action: "role"; input: DeviceInput }
  | { action: "enable"; input: DeviceInput & { driveModes?: DriveModes } }
  | { action: "pair"; input: DeviceInput & { keyOrUri: string; role: SyncDeviceRole; driveModes?: DriveModes } }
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

export function SyncPanel({ initialStatus }: { initialStatus: SyncStatusSnapshot }) {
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
      setStatus((current) => mergeProbedStatus(current, result.status, expected));
    }).catch(() => { /* The local status remains usable offline. */ });
  }, []);

  useEffect(() => {
    if (initialStatus.enabled) refreshStatus(initialStatus);
    return () => probe.current?.abort();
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
        if (status.enabled && result.code === "device_evicted") refreshStatus(status);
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
        if (activated.enabled) refreshStatus(activated);
      }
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

  if (!status.enabled) {
    return (
      <SetupSync
        serverUrl={status.serverUrl}
        drives={status.drives}
        notice={status.notice}
        pending={pending}
        mutate={mutate}
        noticeFeedback={feedbackFor("dismiss-notice")}
        enableFeedback={feedbackFor("enable", "unlink")}
        pairFeedback={feedbackFor("pair")}
      />
    );
  }

  const busy = pending !== null;
  const holdsPatrol = status.role === "primary" && status.patrolLease.active && status.patrolLease.holderIsSelf;
  const quota = status.remoteQuota;
  const lastSync = status.lastSyncResult;
  const lastSyncMessage = plainSyncMessage(lastSync?.message);
  const liveCount = status.group?.liveCount ?? 1;
  const maxDevices = status.group?.maxDevices ?? 5;
  const full = status.group?.full ?? (liveCount >= maxDevices);
  return (
    <div aria-busy={busy}>
      <ServiceBlock
        name="多端同步组"
        pills={[
          { label: "已加入同步组", tone: "on" },
          { label: `本机：${ROLE_LABEL[status.role]}`, tone: "neutral" },
          ...(holdsPatrol ? [{ label: "负责自动追更", tone: "on" } as const] : []),
        ]}
        summary="片库、观看进度和影伴记忆会在设备间自动同步。"
        headerAction={(
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void mutate({ action: "sync-now" })}>
            <RefreshCw size={14} aria-hidden />
            {pending === "sync-now" ? "正在同步…" : "立即同步"}
          </Button>
        )}
      >
        <div className="m2-tabular space-y-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          <p className={lastSync?.ok === false ? "text-[var(--m2-warn)]" : undefined}>
            最近同步：{formatSyncTime(lastSync?.at ?? status.lastSyncAt)}
            {lastSync ? lastSync.ok ? ` · 拉取 ${lastSync.pulled} / 推送 ${lastSync.pushed}` : " · 同步失败，可重试" : null}
            {lastSync?.skippedOversized ? ` · ${lastSync.skippedOversized} 条超出大小限制，未推送` : null}
          </p>
          {lastSync?.ok === false && lastSyncMessage && feedback?.action !== "sync-now" ? <p>{lastSyncMessage}</p> : null}
          {quota ? (
            <p>同步记录 {formatNumber.format(quota.recordCount)} / {formatNumber.format(quota.maxRecords)} · 字幕空间 {toMB(quota.blobBytes)} MB / {toMB(quota.maxBlobBytes)} MB</p>
          ) : null}
        </div>
        {feedbackFor("sync-now")}
      </ServiceBlock>

      <ServiceBlock
        name="组内设备"
        pills={[{ label: `${liveCount} / ${maxDevices} 台`, tone: full ? "warn" : "neutral" }]}
        summary={full ? "同步组已满 5 台设备，移除不用的旧设备后即可邀请新设备。" : "最多可同时加入 5 台设备，主处理设备在线时会自动接手观影设备的获取请求。"}
      >
        <SyncRoster status={status} holdsPatrol={holdsPatrol} pending={busy} onRemove={(deviceId) => void mutate({ action: "evict-device", input: { deviceId } })} />
        {feedbackFor("evict-device")}
        <SyncPairingBlock
          status={status}
          full={full}
          reveal={reveal?.vaultId === status.vaultId ? reveal : null}
          pending={busy}
          onReveal={() => void mutate({ action: "reveal" })}
          onHide={() => setReveal(null)}
        >
          {feedbackFor("enable", "pair", "reveal")}
          {feedback?.ok ? feedbackFor("rotate") : null}
        </SyncPairingBlock>
      </ServiceBlock>

      {status.orders?.length ? (
        <CrossDeviceOrders orders={status.orders} pending={busy} mutate={mutate}>
          {feedbackFor("cancel-order")}
        </CrossDeviceOrders>
      ) : feedbackFor("cancel-order")}

      <RoleSettings key={JSON.stringify([status.role, status.deviceLabel, status.serverUrl])} status={status} pending={busy} mutate={mutate}>
        {feedbackFor("role")}
      </RoleSettings>

      {status.drives.length ? (
        <ServiceBlock name="网盘登录" summary="掉线仅影响本机，不会冻结组内其他设备上的网盘。">
          <ul className="divide-y divide-[var(--m2-rule-subtle)]">
            {status.drives.map((drive) => <DriveRow key={drive.storageId} drive={drive} pending={busy} mutate={mutate} />)}
          </ul>
          {feedbackFor("drive-mode")}
        </ServiceBlock>
      ) : null}

      <DangerSettings pending={busy} mutate={mutate}>
        {feedbackFor("unlink")}
        {feedback?.action === "rotate" && !feedback.ok ? feedbackFor("rotate") : null}
      </DangerSettings>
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
    const merged = { ...current, remoteQuota, patrolLease };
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
  return { action, input: { ...common, role: fields.get("role") === "primary" ? "primary" : "follower", keyOrUri: keyOrUri.trim(),
    ...(serverUrl && serverUrl !== defaultAddress ? { serverUrl } : {}) } };
}

function SetupSync({ serverUrl, drives, notice, pending, mutate, noticeFeedback, enableFeedback, pairFeedback }: {
  serverUrl: string;
  drives: SyncDrivePolicyItem[];
  notice: SyncEvictionNotice | null | undefined;
  pending: Action | null;
  mutate: Mutate;
  noticeFeedback: ReactNode;
  enableFeedback: ReactNode;
  pairFeedback: ReactNode;
}) {
  const [address, setAddress] = useState(serverUrl);
  const [keyOrUri, setKeyOrUri] = useState("");
  const [driveModes, setDriveModes] = useState(() => initialDriveModes(drives));
  const pairOrigin = pairingServerOrigin(keyOrUri);
  const addressOverridesLink = !!address.trim() && address.trim() !== serverUrl;
  const busy = pending !== null;

  function submit(event: FormEvent<HTMLFormElement>, action: "enable" | "pair") {
    event.preventDefault();
    const command = setupCommand(action, new FormData(event.currentTarget), address, serverUrl, keyOrUri, driveModes);
    if (command) void mutate(command);
  }

  return (
    <div aria-busy={busy}>
      {notice?.kind === "evicted" ? (
        <ServiceBlock
          name="已移出同步组"
          pills={[{ label: notice.quarantined ? "自动追更已暂停" : "已移出", tone: "warn" }]}
          summary={`这台设备已被${notice.byLabel ? `「${notice.byLabel}」` : "组内其他设备"}移出同步组。本机已有片库完整保留；为避免与同步组冲突，本机后台自动追更已暂停。`}
        >
          {notice.quarantined ? (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void mutate({ action: "dismiss-notice" })}>恢复为本机独立使用</Button>
          ) : null}
          {noticeFeedback}
        </ServiceBlock>
      ) : null}
      <ServiceBlock name="多端同步组" summary="让家里主路由、电脑和手机共用同一份片库、观看进度和影伴记忆（最多 5 台设备）。">
        <form method="post" onSubmit={(event) => submit(event, "enable")}>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            <div className="max-w-xs"><DeviceNameField /></div>
            <FieldDisclosure title="同步服务地址">
              <input aria-label="同步服务地址" className="m2-input w-full" type="url" value={address} onChange={(event) => setAddress(event.currentTarget.value)} maxLength={2048} autoComplete="off" />
              <p className="self-center text-xs leading-relaxed text-[var(--m2-ink-2)]">创建或加入同步组时，都可以使用自己的同步服务。</p>
            </FieldDisclosure>
            <Button type="submit" size="sm" disabled={busy}>{pending === "enable" ? "正在创建…" : "创建同步组"}</Button>
          </fieldset>
        </form>
        {enableFeedback}
        {notice?.kind !== "evicted" ? noticeFeedback : null}
      </ServiceBlock>
      {drives.length ? (
        <ServiceBlock name="网盘登录" summary="组内共用后，新设备加入同步组即可直接播放；选「仅本机登录」仍会同步片库与追更进度，但不会共享该网盘登录态。">
          <ul className="divide-y divide-[var(--m2-rule-subtle)]">
            {drives.map(drive => {
              const label = drive.label || DRIVE_BRANDS.get(drive.provider) || drive.provider;
              const mode = driveModes[drive.storageId] ?? drive.credentialMode;
              return (
                <li key={drive.storageId} className="py-2 first:pt-0 last:pb-0">
                  <label className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{label}</span>
                    <select aria-label={`${label}：网盘登录方式`} className="m2-select max-w-full" value={mode} disabled={busy}
                      onChange={(event) => { const mode = event.currentTarget.value as SyncDriveCredentialMode; setDriveModes(current => ({ ...current, [drive.storageId]: mode })); }}>
                      <option value="synced">{DRIVE_MODE_LABEL.synced}</option>
                      <option value="local_override">{DRIVE_MODE_LABEL.local_override}</option>
                    </select>
                  </label>
                  {drive.singleSessionSensitive ? <SingleSessionNote mode={mode} /> : null}
                </li>
              );
            })}
          </ul>
        </ServiceBlock>
      ) : null}
      <ServiceBlock name="加入已有同步组" summary="在已加入的设备上打开「设置 → 多端同步」，扫码或复制邀请码。">
        <form method="post" onSubmit={(event) => submit(event, "pair")}>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            <label className="block">
              <span className="m2-field-label">邀请码或邀请链接</span>
              <input aria-describedby={pairOrigin ? "sync-pair-server" : undefined} className="m2-input w-full font-mono m2-secret-masked" type="text" placeholder="邀请码（MS1-…）或邀请链接" value={keyOrUri} onChange={(event) => setKeyOrUri(event.currentTarget.value)} maxLength={2500} {...settingsNoAutofill} required />
            </label>
            {pairOrigin ? (
              <p id="sync-pair-server" role="status" className="break-all text-xs leading-relaxed text-[var(--m2-ink-2)]">
                邀请链接中的同步服务：{pairOrigin}{addressOverridesLink ? "（将使用上方手动填写的地址）" : ""}
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="min-w-0">
                <span className="m2-field-label">这台设备用来</span>
                <select className="m2-select w-full" name="role" defaultValue="follower">
                  <option value="follower">观影与下单（推荐 · 交给主处理设备下载入库）</option>
                  <option value="primary">主处理设备（常开在线 · 负责自动追更、获取和换源）</option>
                </select>
              </label>
              <DeviceNameField />
            </div>
            <Button type="submit" size="sm" variant="secondary" disabled={busy || !keyOrUri.trim()}>{pending === "pair" ? "正在加入…" : "加入同步组"}</Button>
          </fieldset>
        </form>
        {pairFeedback}
      </ServiceBlock>
    </div>
  );
}

export function SyncPairingBlock({ status, full, reveal, pending, onReveal, onHide, children }: {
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
          <QrCode size={14} aria-hidden />{reveal ? "收起邀请码" : full ? "显示邀请码" : "邀请新设备"}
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
        <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">邀请码就是同步组的钥匙，拿到它的人能访问你的片库，请勿发到公开群聊。在任意已加入的设备上随时可以再次查看。</p>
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
    const role = fields.get("role") === "primary" ? "primary" : "follower";
    const deviceLabel = String(fields.get("deviceLabel") ?? "").trim();
    const serverUrl = String(fields.get("serverUrl") ?? "").trim() || status.defaultServerUrl;
    void mutate({ action: "role", input: {
      role,
      ...(deviceLabel !== status.deviceLabel ? { deviceLabel } : {}),
      ...(serverUrl !== status.serverUrl ? { serverUrl } : {}),
    } });
  }
  return (
    <ServiceBlock name="这台设备" summary="主处理设备负责自动追更、获取和换源。观影设备可以播放和下单。">
      <form method="post" onSubmit={save}>
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="min-w-0">
              <span className="m2-field-label">这台设备用来</span>
              <select className="m2-select w-full" name="role" defaultValue={status.role}>
                <option value="primary">{ROLE_LABEL.primary}</option>
                <option value="follower">{ROLE_LABEL.follower}</option>
              </select>
            </label>
            <DeviceNameField active defaultValue={status.deviceLabel} />
          </div>
          <FieldDisclosure title="同步服务地址">
            <input aria-label="同步服务地址" className="m2-input w-full" name="serverUrl" type="url" defaultValue={status.serverUrl} placeholder={status.defaultServerUrl} maxLength={2048} autoComplete="off" />
          </FieldDisclosure>
          <Button size="sm" variant="secondary" type="submit" disabled={pending}>保存设置</Button>
        </fieldset>
      </form>
      {children}
    </ServiceBlock>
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
  const synced = drive.credentialMode === "synced";
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="m2-badge">{brand}</span>
          {drive.label && drive.label !== brand ? <span className="text-sm font-medium [overflow-wrap:anywhere]">{drive.label}</span> : null}
          <span className={`m2-badge ${frozen ? "m2-badge-warn" : "m2-badge-ok"}`}>{frozen ? "本机掉线" : "本机正常"}</span>
        </div>
        <label className="inline-flex items-center gap-2.5 text-xs text-[var(--m2-ink-2)]">
          <Switch checked={synced} disabled={pending} aria-label={`${drive.label || brand}：组内共用`} onCheckedChange={(checked) => void mutate({ action: "drive-mode", input: { storageId: drive.storageId, credentialMode: checked ? "synced" : "local_override" } })} />
          <span>{DRIVE_MODE_LABEL[drive.credentialMode]}</span>
        </label>
      </div>
      {drive.singleSessionSensitive ? <SingleSessionNote mode={drive.credentialMode} /> : null}
    </li>
  );
}

const DANGER_ACTIONS = [
  { action: "rotate", label: "更换同步组密钥", summary: "其他设备需要用新邀请码重新加入。", wipeLabel: "同时清空旧同步组的云端数据" },
  { action: "unlink", label: "退出同步组", summary: "本机不再同步，但片库仍保留在这台设备上。", wipeLabel: "同时清空云端同步组数据（组内所有设备都将停止同步）" },
] as const;

function DangerSettings({ pending, mutate, children }: { pending: boolean; mutate: Mutate; children: ReactNode }) {
  const [confirmation, setConfirmation] = useState<"unlink" | "rotate" | null>(null);

  return (
    <ServiceBlock name="更换密钥与退出" collapsible summary="更换密钥或退出同步组都不会删除本机片库。">
      <div className="grid gap-5 sm:grid-cols-2">
        {DANGER_ACTIONS.map(({ action, label, summary, wipeLabel }) => {
          const confirming = confirmation === action;
          return (
            <form key={action} method="post" onSubmit={(event) => {
              event.preventDefault();
              if (!confirming) {
                setConfirmation(action);
                return;
              }
              const wipe = new FormData(event.currentTarget).has("wipe");
              event.currentTarget.reset();
              setConfirmation(null);
              void mutate(action === "rotate"
                ? { action, input: { wipePreviousRemoteVault: wipe } }
                : { action, input: { wipeRemoteVault: wipe } });
            }}>
              <fieldset disabled={pending || (confirmation !== null && !confirming)} className="min-w-0 space-y-2.5">
                <legend className="text-sm font-medium">{label}</legend>
                <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">{summary}</p>
                <label className="flex items-start gap-2 text-xs leading-relaxed text-[var(--m2-ink)]">
                  <input type="checkbox" name="wipe" className="size-4 shrink-0 accent-[var(--m2-accent)]" />
                  {wipeLabel}
                </label>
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
    <ServiceBlock name="跨设备获取队列" summary="查看交给组内设备的获取和换源请求。">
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
