"use client";

import { ChevronRight, Copy, QrCode, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  SyncActionResult,
  SyncDeviceRole,
  SyncDriveCredentialMode,
  SyncDrivePolicyItem,
  SyncPairingReveal,
  SyncStatusSnapshot,
} from "../../lib/sync-types";
import { ServiceBlock } from "../service-block";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

const ROLE_LABEL = { primary: "主巡检设备", follower: "仅点播从设备" } satisfies Record<SyncDeviceRole, string>;
const ACTION_NOTICE = {
  enable: "已开启多端同步。",
  pair: "本机已接入同步库。",
  reveal: "",
  "sync-now": "本轮同步已完成。",
  role: "已保存本机同步设置。",
  "drive-mode": "已保存网盘登录态策略。",
  unlink: "本机已断开同步，片库仍保留在本机。",
  rotate: "已轮换密钥，请用新密钥重新配对其他设备。",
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
  | { action: "rotate"; input: { wipePreviousRemoteVault: boolean } };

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

export async function syncAfterActivation(onPending: (action: Action) => void, onFeedback: (feedback: Feedback) => void) {
  onPending("sync-now");
  const synced = await submitSyncRequest({ action: "sync-now" });
  if (!synced.ok) onFeedback({ action: "sync-now", ok: false, message: synced.message });
  return synced;
}

export function SyncPanel({ initialStatus }: { initialStatus: SyncStatusSnapshot }) {
  const [status, setStatus] = useState(initialStatus);
  const [reveal, setReveal] = useState<SyncPairingReveal | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const inFlight = useRef(false);
  const initialProbe = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!initialStatus.enabled) return;
    const controller = new AbortController();
    initialProbe.current = controller;
    void fetch("/api/sync/status", {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) return;
      const result = await response.json() as SyncActionResult;
      if (controller.signal.aborted || !result.ok) return;
      const { remoteQuota, patrolLease } = result.status;
      setStatus((current) => sameVault(current, result.status) ? { ...current, remoteQuota, patrolLease } : current);
    }).catch(() => { /* The local status remains usable offline. */ });
    return () => controller.abort();
  }, [initialStatus.enabled]);

  const mutate: Mutate = async (command) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const { action } = command;
    setPending(action);
    setFeedback(null);
    try {
      const result = await submitSyncRequest(command);
      if (!result.ok) {
        setFeedback({ action, ok: false, message: result.message });
        return;
      }
      initialProbe.current?.abort();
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
        if (synced.ok) {
          setStatus(synced.status);
          void fetch("/api/sync/status", { cache: "no-store", credentials: "same-origin" })
            .then(async (r) => (r.ok ? (await r.json() as SyncActionResult) : null))
            .then((probed) => {
              if (probed?.ok) {
                setStatus((cur) => sameVault(cur, probed.status)
                  ? { ...cur, remoteQuota: probed.status.remoteQuota, patrolLease: probed.status.patrolLease }
                  : cur);
              }
            })
            .catch(() => {});
        }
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
        pending={pending}
        mutate={mutate}
        enableFeedback={feedbackFor("enable", "unlink")}
        pairFeedback={feedbackFor("pair")}
      />
    );
  }

  const primary = status.role === "primary";
  const lease = status.patrolLease;
  const quota = status.remoteQuota;
  const lastSync = status.lastSyncResult;
  return (
    <div aria-busy={pending !== null}>
      <ServiceBlock
        name="同步状态"
        pills={[
          { label: "已开启 · E2EE", tone: "on" },
          { label: ROLE_LABEL[status.role], tone: "neutral" },
          ...(primary ? [lease.active
            ? lease.holderIsSelf
              ? { label: "巡检租约生效", tone: "on" } as const
              : { label: "另一设备持有租约", tone: "warn" } as const
            : { label: "尚未取得巡检租约", tone: "neutral" } as const] : []),
        ]}
        summary="同步在后台自动进行，也可手动拉取与推送变更。"
        headerAction={(
          <Button size="sm" variant="secondary" disabled={pending !== null} onClick={() => void mutate({ action: "sync-now" })}>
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
          {lastSync?.ok === false && lastSync.message && feedback?.action !== "sync-now" ? <p>{lastSync.message}</p> : null}
          {quota ? (
            <p>云端记录 {formatNumber.format(quota.recordCount)} / {formatNumber.format(quota.maxRecords)} · 字幕块 {toMB(quota.blobBytes)} MB / {toMB(quota.maxBlobBytes)} MB</p>
          ) : null}
        </div>
        {feedbackFor("sync-now")}
      </ServiceBlock>

      <SyncPairingBlock
        status={status}
        reveal={reveal}
        pending={pending !== null}
        onReveal={() => void mutate({ action: "reveal" })}
        onHide={() => setReveal(null)}
      >
        {feedbackFor("enable", "pair", "reveal")}
        {feedback?.action === "rotate" && feedback.ok ? feedbackFor("rotate") : null}
      </SyncPairingBlock>

      <RoleSettings key={JSON.stringify([status.role, status.deviceLabel, status.serverUrl])} status={status} pending={pending !== null} mutate={mutate}>
        {feedbackFor("role")}
      </RoleSettings>

      {status.drives.length ? (
        <ServiceBlock name="网盘登录态同步策略" summary="掉线状态仅限本机，不会冻结其他设备上的网盘。">
          <ul className="divide-y divide-[var(--m2-rule-subtle)]">
            {status.drives.map((drive) => <DriveRow key={drive.storageId} drive={drive} pending={pending !== null} mutate={mutate} />)}
          </ul>
          {feedbackFor("drive-mode")}
        </ServiceBlock>
      ) : null}

      <DangerSettings pending={pending !== null} mutate={mutate}>
        {feedbackFor("unlink")}
        {feedback?.action === "rotate" && !feedback.ok ? feedbackFor("rotate") : null}
      </DangerSettings>
    </div>
  );
}

function sameVault(left: SyncStatusSnapshot, right: SyncStatusSnapshot) {
  return left.vaultId === right.vaultId && left.serverUrl === right.serverUrl && left.enabled === right.enabled;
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
  return Object.fromEntries(drives.map(drive => [drive.storageId,
    drive.singleSessionSensitive && !drive.credentialModeExplicit ? "local_override" : drive.credentialMode]));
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

function SetupSync({ serverUrl, drives, pending, mutate, enableFeedback, pairFeedback }: {
  serverUrl: string;
  drives: SyncDrivePolicyItem[];
  pending: Action | null;
  mutate: Mutate;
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
      {drives.length ? (
        <ServiceBlock name="本机已有网盘的登录态策略" summary="此选择对下方两种接入方式都生效。选本机独立登录仍会同步追踪记录，但不会上传本机登录态。">
          <ul className="divide-y divide-[var(--m2-rule-subtle)]">
            {drives.map(drive => {
              const label = drive.label || DRIVE_BRANDS.get(drive.provider) || drive.provider;
              return (
                <li key={drive.storageId} className="py-2 first:pt-0 last:pb-0">
                  <label className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{label}</span>
                    <select aria-label={`${label}：登录态策略`} className="m2-select max-w-full" value={driveModes[drive.storageId]} disabled={busy}
                      onChange={(event) => { const mode = event.currentTarget.value as SyncDriveCredentialMode; setDriveModes(current => ({ ...current, [drive.storageId]: mode })); }}>
                      <option value="synced">同步登录态</option>
                      <option value="local_override">本机独立登录</option>
                    </select>
                  </label>
                </li>
              );
            })}
          </ul>
        </ServiceBlock>
      ) : null}
      <ServiceBlock name="新建加密同步库" summary="本机作为首台主设备。开启后，可用配对二维码或密钥接入其他设备。">
        <form method="post" onSubmit={(event) => submit(event, "enable")}>
          <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-3">
            <div className="min-w-0 w-full sm:max-w-xs"><DeviceNameField /></div>
            <Button type="submit" size="sm" disabled={busy}>{pending === "enable" ? "正在开启…" : "开启多端同步"}</Button>
          </fieldset>
        </form>
        <div className="mt-3">
          <FieldDisclosure title="同步服务地址">
            <input aria-label="同步服务地址" className="m2-input w-full" type="url" value={address} onChange={(event) => setAddress(event.currentTarget.value)} maxLength={2048} disabled={busy} autoComplete="off" />
            <p className="self-center text-xs leading-relaxed text-[var(--m2-ink-2)]">两种接入方式均支持自托管 HTTPS。HTTP 或内网地址需要部署方允许。</p>
          </FieldDisclosure>
        </div>
        {enableFeedback}
      </ServiceBlock>
      <ServiceBlock name="接入已有同步库" summary="从另一台设备获取同步密钥或配对链接，再粘贴到下方。二维码内也包含配对链接。">
        <form method="post" onSubmit={(event) => submit(event, "pair")}>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            <label className="block">
              <span className="m2-field-label">同步密钥或配对链接</span>
              <input aria-label="同步密钥或配对链接" aria-describedby={pairOrigin ? "sync-pair-server" : undefined} className="m2-input w-full font-mono" type="password" placeholder="MS1-… / mediary-sync://pair?…" value={keyOrUri} onChange={(event) => setKeyOrUri(event.currentTarget.value)} maxLength={2500} autoComplete="off" spellCheck={false} required />
            </label>
            {pairOrigin ? (
              <p id="sync-pair-server" role="status" className="break-all text-xs leading-relaxed text-[var(--m2-ink-2)]">
                配对链接指定同步服务：{pairOrigin}{addressOverridesLink ? "（将使用上方手动填写的地址）" : ""}
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="min-w-0">
                <span className="m2-field-label">本机角色</span>
                <select className="m2-select w-full" name="role" defaultValue="follower" aria-describedby="sync-pair-role-note">
                  <option value="follower">仅点播从设备（推荐）</option>
                  <option value="primary">主巡检设备</option>
                </select>
              </label>
              <DeviceNameField />
            </div>
            <p id="sync-pair-role-note" className="text-xs leading-relaxed text-[var(--m2-ink-2)]">从设备不跑后台网盘巡检，可降低多 IP 并发触发风控的风险。</p>
            <Button type="submit" size="sm" variant="secondary" disabled={busy || !keyOrUri.trim()}>{pending === "pair" ? "正在验证…" : "验证并接入"}</Button>
          </fieldset>
        </form>
        {pairFeedback}
      </ServiceBlock>
    </div>
  );
}

export function SyncPairingBlock({ status, reveal, pending, onReveal, onHide, children }: {
  status: Pick<SyncStatusSnapshot, "maskedKey" | "vaultId">;
  reveal: SyncPairingReveal | null;
  pending: boolean;
  onReveal: () => void;
  onHide: () => void;
  children?: ReactNode;
}) {
  const showButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!reveal && restoreFocus.current) {
      showButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [reveal]);

  return (
    <ServiceBlock name="配对新设备" summary="扫描二维码获取配对链接，或复制密钥；在新设备的「接入已有同步库」中粘贴。">
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--m2-ink-2)]">
        <div className="flex min-w-0 flex-wrap gap-x-2"><dt>同步密钥</dt><dd className="break-all font-mono">{status.maskedKey ?? "—"}</dd></div>
        <div className="flex min-w-0 flex-wrap gap-x-2"><dt>Vault ID</dt><dd className="break-all font-mono">{status.vaultId ?? "—"}</dd></div>
      </dl>
      {reveal ? (
        <PairingDetails key={reveal.vaultId} reveal={reveal} onHide={() => { restoreFocus.current = true; onHide(); }} />
      ) : (
        <Button ref={showButton} size="sm" variant="secondary" className="mt-3" disabled={pending} onClick={onReveal}>
          <QrCode size={14} aria-hidden />显示配对二维码与密钥
        </Button>
      )}
      {children}
    </ServiceBlock>
  );
}

function PairingDetails({ reveal, onHide }: { reveal: SyncPairingReveal; onHide: () => void }) {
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
    <div ref={region} role="group" aria-label="配对二维码与密钥" tabIndex={-1} className="mt-4 flex flex-col gap-4 rounded-lg sm:flex-row sm:items-start">
      {/* A private, on-demand data URL must stay local rather than go through an image optimizer. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={reveal.qrDataUrl} alt="Mediary Sync 配对二维码" width={176} height={176} className="h-auto max-w-full shrink-0 rounded-lg [image-rendering:pixelated]" />
      <div className="min-w-0 flex-1 space-y-2.5">
        <code className="block break-all rounded-lg bg-[var(--m2-paper-2)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]">{reveal.formattedKey}</code>
        <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">请妥善保存该主密钥；服务端采用零知识架构，遗失后无法代为找回。</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => void copy("key")}><Copy size={13} aria-hidden />复制同步密钥</Button>
          <Button size="sm" variant="secondary" onClick={() => void copy("link")}>复制配对链接</Button>
          <Button size="sm" variant="ghost" onClick={onHide}>隐藏密钥</Button>
        </div>
        {copyResult ? <p role="status" className="text-xs text-[var(--m2-ink-2)]">{manual ? "无法访问剪贴板，请手动复制。" : copyResult === "key" ? "已复制同步密钥。" : "已复制配对链接。"}</p> : null}
        {manual ? (
          <input aria-label={copyResult === "manual-key" ? "同步密钥（手动复制）" : "配对链接（手动复制）"} className="m2-input w-full font-mono" readOnly value={copyResult === "manual-key" ? reveal.formattedKey : reveal.pairingUri} onFocus={(event) => event.currentTarget.select()} />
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
    <ServiceBlock name="本机角色与多 IP 防风控" summary="同一时刻仅主巡检设备执行定时追更与目录清理；从设备浏览片库不访问网盘，避免同凭证多 IP 并发触发风控。">
      <form method="post" onSubmit={save}>
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          <label className="block max-w-xs">
            <span className="m2-field-label">本机角色</span>
            <select className="m2-select w-full" name="role" defaultValue={status.role}>
              <option value="primary">{ROLE_LABEL.primary}</option>
              <option value="follower">{ROLE_LABEL.follower}</option>
            </select>
          </label>
          <FieldDisclosure title="本机名称与同步服务地址">
            <DeviceNameField active defaultValue={status.deviceLabel} />
            <label className="min-w-0">
              <span className="m2-field-label">同步服务地址</span>
              <input className="m2-input w-full" name="serverUrl" type="url" defaultValue={status.serverUrl} placeholder={status.defaultServerUrl} maxLength={2048} autoComplete="off" />
            </label>
          </FieldDisclosure>
          <Button size="sm" variant="secondary" type="submit" disabled={pending}>保存</Button>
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
          <Switch checked={synced} disabled={pending} aria-label={`${drive.label || brand}：同步登录态`} onCheckedChange={(checked) => void mutate({ action: "drive-mode", input: { storageId: drive.storageId, credentialMode: checked ? "synced" : "local_override" } })} />
          <span>{synced ? "同步登录态" : "本机独立登录"}</span>
        </label>
      </div>
      {drive.singleSessionSensitive ? (
        <p className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs leading-relaxed text-[var(--m2-ink-2)]">
          <span className="m2-badge m2-badge-warn">123云盘单会话限制</span>
          <span>多端异地活跃易互踢，异地设备建议仅浏览或改用本机独立登录。</span>
        </p>
      ) : null}
    </li>
  );
}

function DangerSettings({ pending, mutate, children }: { pending: boolean; mutate: Mutate; children: ReactNode }) {
  const [confirmation, setConfirmation] = useState<"unlink" | "rotate" | null>(null);
  const [wipe, setWipe] = useState(false);
  const unlink = confirmation === "unlink";

  function choose(action: typeof confirmation) {
    setWipe(false);
    setConfirmation(action);
  }

  return (
    <ServiceBlock name="密钥轮换与断开同步" collapsible summary="本机片库会保留；销毁云端密文后，其他设备将无法从对应信箱拉取变更。">
      {confirmation ? (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-[var(--m2-ink-2)]">{unlink ? "断开后，本机不再同步，但本地片库保留。" : "轮换会生成新的同步密钥并重新加密，其他设备需要用新密钥重新配对。"}</p>
          <label className="flex items-center gap-2 text-xs text-[var(--m2-ink)]">
            <input type="checkbox" className="size-4 accent-[var(--m2-accent)]" checked={wipe} disabled={pending} onChange={(event) => setWipe(event.currentTarget.checked)} />
            {unlink ? "同时销毁云端加密信箱数据" : "销毁旧信箱密文"}
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="danger" disabled={pending} onClick={() => {
              const command = unlink ? { action: "unlink", input: { wipeRemoteVault: wipe } } as const : { action: "rotate", input: { wipePreviousRemoteVault: wipe } } as const;
              choose(null);
              void mutate(command);
            }}>{unlink ? "确认断开同步" : "确认轮换密钥"}</Button>
            <Button size="sm" variant="secondary" disabled={pending} onClick={() => choose(null)}>取消</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={pending} onClick={() => choose("unlink")}>断开本机同步</Button>
          <Button size="sm" variant="secondary" disabled={pending} onClick={() => choose("rotate")}>轮换同步密钥</Button>
        </div>
      )}
      {children}
    </ServiceBlock>
  );
}
