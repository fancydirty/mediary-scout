import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import QRCode from "qrcode";
import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import {
  base64UrlToBytes, bytesToBase64Url, deriveVaultKeys, formatMasterSyncKey, formatSyncPairingUri, generateMasterSyncKey,
  MediarySyncHttpClient, parseMasterSyncKeyOrUri, releaseLease, runSyncCycle, SyncHttpError, tryAcquireOrRenewLease, type LeaseGrant,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import type {
  SyncActionResult, SyncDeviceRole, SyncDriveCredentialMode, SyncLastCycleSummary, SyncPairingReveal, SyncStatusSnapshot,
} from "../sync-types";
import { DRIVE_MODES_KEY, credentialEpoch, credentialMode, drivePolicy, hasUsableCredential, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { CONFIG_KEY } from "./projection";
import { RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";

export const DEFAULT_MEDIARY_SYNC_URL = "https://sync.mediaryscout.app";
export const PATROL_LEASE_TTL_MS = 120_000;
const TICK_INTERVAL_MS = 15_000;
const LEASE_PURPOSE = "patrol";
const defaultUrl = () => process.env.MEDIARY_SYNC_URL?.trim() || DEFAULT_MEDIARY_SYNC_URL;
interface LocalConfig {
  enabled: boolean;
  masterKeyBase64Url: string;
  vaultId: string;
  serverUrl: string;
  customServerUrl: boolean;
  deviceId: string;
  deviceLabel: string;
  role: SyncDeviceRole;
  cursor: number;
  hlc: string | null;
  lastSyncAt: string | null;
  lastSyncResult: SyncLastCycleSummary | null;
  leaseGrant: LeaseGrant | null;
  observedLease: { holderDeviceId: string | null; expiresAtMs: number | null } | null;
}
interface AccountContext { accountId: string; repo: WorkflowRepository }
type Failure = { ok: false; code: string; message: string };
const failure = (code: string, message: string): Failure => ({ ok: false, code, message });
const notEnabled = () => failure("not_enabled", "Mediary Sync 尚未启用。");
// The shared contract defaults to Record<string, never> as an empty extension.
const success = async (ctx: AccountContext) => ({ ok: true, status: await snapshot(ctx) }) as SyncActionResult;
const mutexes = new Map<string, Promise<unknown>>();
const lastTick = new Map<string, number>();
const leaseChecks = new Map<string, { at: number; vaultId: string; serverUrl: string; allowed: boolean }>();
let tickInFlight: Promise<void> | undefined;
let tickCheckedAt = -Infinity;

async function serial<T>(accountId: string, action: () => Promise<T>): Promise<T> {
  const result = (mutexes.get(accountId) ?? Promise.resolve()).catch(() => undefined).then(action);
  mutexes.set(accountId, result);
  try { return await result; } finally { if (mutexes.get(accountId) === result) mutexes.delete(accountId); }
}

/** Serialize token persistence with remote drive projection in this process. */
export const withMediarySyncAccountLock = serial;

async function context(accountId?: string): Promise<AccountContext> {
  const runtime = await import("../workflow-runtime");
  const id = accountId ?? await runtime.requireAuthenticatedAccountId();
  if (!id || id === "acct_unauthenticated") throw new Error("Authentication required");
  return { accountId: id, repo: runtime.getWorkflowRepository() };
}

async function configOf({ repo, accountId }: AccountContext): Promise<LocalConfig | null> {
  const raw = await repo.getAccountSetting(accountId, CONFIG_KEY);
  return raw ? JSON.parse(raw) as LocalConfig : null;
}
const save = ({ repo, accountId }: AccountContext, config: LocalConfig) => repo.setAccountSetting(accountId, CONFIG_KEY, JSON.stringify(config));
const modesOf = async ({ repo, accountId }: AccountContext) => objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;

class SyncNetworkError extends Error { override name = "SyncNetworkError"; }
const transport: typeof fetch = async (input, init) => {
  try { return await globalThis.fetch(input, { ...init, signal: AbortSignal.timeout(8000) }); }
  catch { throw new SyncNetworkError("Mediary Sync server unreachable"); }
};

async function connection(config: LocalConfig) {
  const keys = await deriveVaultKeys(base64UrlToBytes(config.masterKeyBase64Url));
  if (keys.vaultId !== config.vaultId) throw new Error("Invalid local Mediary Sync config");
  return { client: new MediarySyncHttpClient(config.serverUrl, keys, transport), keys, deviceId: config.deviceId, purpose: LEASE_PURPOSE };
}

function normalizeServer(input: string) {
  const url = new URL(input.trim());
  if (!/^https?:\/\//i.test(input.trim()) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new TypeError("Invalid Mediary Sync server URL");
  }
  return url.href.replace(/\/+$/, "");
}

async function newConfig(input: {
  master: Uint8Array; serverUrl: string; deviceLabel?: string | undefined; role: SyncDeviceRole; previous: LocalConfig | null;
}): Promise<LocalConfig> {
  const { master, deviceLabel, role, previous } = input;
  const serverUrl = normalizeServer(input.serverUrl);
  return { enabled: true, masterKeyBase64Url: bytesToBase64Url(master), vaultId: (await deriveVaultKeys(master)).vaultId,
    serverUrl, customServerUrl: serverUrl !== normalizeServer(defaultUrl()), deviceId: previous?.deviceId || randomUUID(),
    deviceLabel: deviceLabel?.trim().slice(0, 80) || previous?.deviceLabel || hostname().slice(0, 80), role,
    cursor: 0, hlc: null, lastSyncAt: null, lastSyncResult: null, leaseGrant: null, observedLease: null };
}

async function pairing(config: LocalConfig): Promise<SyncPairingReveal> {
  const master = base64UrlToBytes(config.masterKeyBase64Url);
  const pairingUri = formatSyncPairingUri(master, config.serverUrl === DEFAULT_MEDIARY_SYNC_URL ? undefined : config.serverUrl);
  return { vaultId: config.vaultId, formattedKey: formatMasterSyncKey(master), pairingUri,
    qrDataUrl: await QRCode.toDataURL(pairingUri, { margin: 1, width: 220, errorCorrectionLevel: "M" }), serverUrl: config.serverUrl };
}

async function snapshot(ctx: AccountContext, probeRemote = false): Promise<SyncStatusSnapshot> {
  const [config, modes, drives] = await Promise.all([configOf(ctx), modesOf(ctx), ctx.repo.listConnectedStorages(ctx.accountId)]);
  const enabled = !!config?.enabled;
  const grant = config?.leaseGrant;
  const holder = grant ? { holderDeviceId: grant.payload.holderDeviceId, expiresAtMs: grant.payload.expiresAt } : config?.observedLease;
  let remoteQuota: SyncStatusSnapshot["remoteQuota"] = null;
  if (enabled && probeRemote && config) try {
    const { client } = await connection(config);
    const remote = await client.status();
    remoteQuota = { exists: remote.exists, recordCount: remote.recordCount, blobBytes: remote.blobBytes, ...remote.quota };
  } catch { /* A quota probe never hides local status. */ }
  const keyParts = enabled && config ? formatMasterSyncKey(base64UrlToBytes(config.masterKeyBase64Url)).split("-") : null;
  return { enabled, serverUrl: config?.serverUrl || defaultUrl(), defaultServerUrl: defaultUrl(), isCustomServerUrl: config?.customServerUrl ?? false,
    deviceId: config?.deviceId ?? "", deviceLabel: config?.deviceLabel ?? "", role: config?.role ?? "primary", vaultId: enabled ? config?.vaultId ?? null : null,
    maskedKey: keyParts ? `MS1-${keyParts[1]}-••••-••••-${keyParts.at(-1)}` : null, cursor: config?.cursor ?? 0,
    lastSyncAt: config?.lastSyncAt ?? null, lastSyncResult: config?.lastSyncResult ?? null, remoteQuota,
    patrolLease: { holderDeviceId: holder?.holderDeviceId ?? null, holderIsSelf: !!holder?.holderDeviceId && holder.holderDeviceId === config?.deviceId,
      expiresAtMs: holder?.expiresAtMs ?? null, active: !!holder?.holderDeviceId && (holder.expiresAtMs ?? 0) > Date.now() },
    drives: drives.map(drive => drivePolicy(drive, modes)) };
}

export async function getSyncStatusSnapshot(accountId?: string, options?: { probeRemote?: boolean }): Promise<SyncStatusSnapshot> {
  return snapshot(await context(accountId), options?.probeRemote);
}

function reportError(error: unknown): Failure {
  if (error instanceof SyncNetworkError) return failure("remote_unreachable", "暂时无法连接 Mediary Sync 服务器。");
  if (error instanceof SyncHttpError) return failure("remote_http_error", `Mediary Sync 服务器返回 HTTP ${error.status}。`);
  if (error instanceof SyncLocalRaceError) return failure("local_changed", "同步过程中本机数据发生变化，请重试。");
  return failure("sync_failed", "Mediary Sync 操作失败，请检查配置后重试。");
}

async function action<T>(accountId: string | undefined, run: (ctx: AccountContext) => Promise<T>): Promise<T | Failure> {
  if (isDemoMode()) return failure("demo_mode", "演示模式不支持修改 Mediary Sync。");
  try {
    const ctx = await context(accountId);
    return await serial(ctx.accountId, () => run(ctx));
  } catch (error) { return reportError(error); }
}

async function activate(ctx: AccountContext, config: LocalConfig) {
  if (!ctx.repo.clearSyncState || !ctx.repo.commitSyncProjection) throw new Error("Mediary Sync requires a durable repository");
  // The cursor belongs to this vault/endpoint. Reset it before the new replica
  // is allowed to run so a stopped rotation cannot push old revision numbers.
  await ctx.repo.clearSyncState(ctx.accountId, JSON.stringify(config));
  lastTick.delete(ctx.accountId);
  leaseChecks.delete(ctx.accountId);
}

export async function enableMediarySync(input?: {
  accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(input?.accountId, async ctx => {
    const previous = await configOf(ctx);
    if (previous?.enabled) return failure("already_enabled", "Mediary Sync 已启用，可查看现有配对密钥。");
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: input?.serverUrl?.trim() || defaultUrl(),
      deviceLabel: input?.deviceLabel, role: input?.role ?? "primary", previous });
    const reveal = await pairing(config);
    await activate(ctx, config);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}

export async function pairMediarySync(input: {
  keyOrUri: string; accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const previous = await configOf(ctx);
    if (previous?.enabled) return failure("already_enabled", "请先取消现有 Mediary Sync 配对。");
    let key: ReturnType<typeof parseMasterSyncKeyOrUri>;
    try { key = parseMasterSyncKeyOrUri(input.keyOrUri); }
    catch { return failure("invalid_key", "无法识别此配对密钥或链接。"); }
    const config = await newConfig({ master: key.masterBytes, serverUrl: input.serverUrl?.trim() || key.serverUrl || defaultUrl(),
      deviceLabel: input.deviceLabel, role: input.role ?? "follower", previous });
    const { client } = await connection(config);
    await client.status(); // Validate the key/endpoint before touching local state.
    await activate(ctx, config);
    return success(ctx);
  });
}

export async function revealMediarySyncPairing(accountId?: string): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    return { ok: true as const, status: await snapshot(ctx), reveal: await pairing(config) };
  });
}

async function release(config: LocalConfig): Promise<void> {
  if (!config.leaseGrant) return;
  try { await releaseLease(await connection(config), config.leaseGrant); }
  catch { /* Demotion/unlink is local even if the old lease must expire remotely. */ }
}

async function renew(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>): Promise<boolean> {
  if (config.role !== "primary") return false;
  try {
    const grant = await tryAcquireOrRenewLease({ ...conn, ttlMs: PATROL_LEASE_TTL_MS });
    // Null from the CAS API means a confirmed denial, not an offline server.
    // The next changes page normally fills in the holder's device ID.
    const observedLease = grant ? { holderDeviceId: config.deviceId, expiresAtMs: grant.payload.expiresAt }
      : config.observedLease?.holderDeviceId && config.observedLease.holderDeviceId !== config.deviceId
        ? config.observedLease : { holderDeviceId: null, expiresAtMs: Date.now() + PATROL_LEASE_TTL_MS };
    await save(ctx, { ...config, leaseGrant: grant, observedLease });
    leaseChecks.set(ctx.accountId, { at: Date.now(), vaultId: config.vaultId, serverUrl: config.serverUrl, allowed: !!grant });
    return !!grant;
  } catch (error) {
    if (!(error instanceof SyncNetworkError)) throw error;
    // Offline is intentionally distinct from an authenticated lease denial.
    return config.observedLease === null || config.observedLease.holderDeviceId === config.deviceId ||
      (config.observedLease.holderDeviceId === null && config.observedLease.expiresAtMs === null);
  }
}

async function cycle(ctx: AccountContext): Promise<SyncActionResult> {
  const config = await configOf(ctx);
  if (!config?.enabled) return notEnabled();
  lastTick.set(ctx.accountId, Date.now());
  try {
    const conn = await connection(config);
    if (config.role === "primary") await renew(ctx, config, conn);
    const adapter = new RepositorySyncAdapter(ctx.repo, ctx.accountId, config.deviceId);
    const result = await runSyncCycle({ ...conn, adapter });
    const at = new Date().toISOString();
    await save(ctx, { ...(await configOf(ctx))!, lastSyncAt: at,
      lastSyncResult: { ok: true, pulled: result.pulled, pushed: result.pushed, remainingConflicts: result.remainingConflicts, at } });
    return success(ctx);
  } catch (error) {
    const result = reportError(error);
    const at = new Date().toISOString();
    await save(ctx, { ...(await configOf(ctx))!, lastSyncAt: at,
      lastSyncResult: { ok: false, pulled: 0, pushed: 0, remainingConflicts: 0, at, message: result.message } });
    return result;
  }
}

export async function runMediarySyncNow(accountId?: string): Promise<SyncActionResult> {
  return action(accountId, cycle);
}

export async function runMediarySyncTickIfDue(): Promise<void> {
  if (isDemoMode()) return;
  if (tickInFlight) return tickInFlight;
  if (Date.now() - tickCheckedAt < TICK_INTERVAL_MS) return;
  tickCheckedAt = Date.now();
  const task = (async () => {
    const { repo } = await context(DEFAULT_ACCOUNT_ID);
    const accounts = await repo.listAccounts();
    await Promise.all([...new Set([DEFAULT_ACCOUNT_ID, ...accounts.map(a => a.id)])].map(async accountId => {
      if (Date.now() - (lastTick.get(accountId) ?? -Infinity) < TICK_INTERVAL_MS) return;
      const ctx = { repo, accountId };
      if (!(await configOf(ctx))?.enabled) return;
      await serial(accountId, async () => {
        if (Date.now() - (lastTick.get(accountId) ?? -Infinity) >= TICK_INTERVAL_MS) await cycle(ctx);
      });
    }));
  })();
  tickInFlight = task;
  try { await task; } finally { tickInFlight = undefined; }
}

type PatrolGate = { allowed: true } | { allowed: false; reason: "not_primary" };
export async function canCurrentDeviceRunScheduledPatrol(accountId = DEFAULT_ACCOUNT_ID): Promise<PatrolGate> {
  const ctx = await context(accountId);
  return serial(accountId, async () => {
    const config = await configOf(ctx);
    if (!config?.enabled) return { allowed: true };
    if (config.role === "primary") {
      const recent = leaseChecks.get(accountId);
      const knownSelf = config.leaseGrant?.payload.holderDeviceId === config.deviceId;
      // Reuse the current tick's live CAS result; idle worker polls should not
      // hammer the lease endpoint every three seconds. A confirmed denial remains
      // distinct from an offline fallback and is never accidentally cached as true.
      if (recent?.vaultId === config.vaultId && recent.serverUrl === config.serverUrl && Date.now() - recent.at < TICK_INTERVAL_MS) {
        if (recent.allowed && knownSelf && config.leaseGrant!.payload.expiresAt > Date.now()) return { allowed: true };
        if (!recent.allowed) return { allowed: false, reason: "not_primary" };
      }
      try { if (await renew(ctx, config, await connection(config))) return { allowed: true }; }
      catch { /* Auth/protocol errors fail closed; only renew handles offline fallback. */ }
    }
    return { allowed: false, reason: "not_primary" };
  });
}

export async function isMediarySyncFollower(accountId = DEFAULT_ACCOUNT_ID): Promise<boolean> {
  const config = await configOf(await context(accountId));
  return !!config?.enabled && config.role === "follower";
}

export async function tryRefreshDriveCredentialFromSyncBeforeFreeze(storageId: string): Promise<boolean> {
  if (isDemoMode()) return false;
  try {
    const { repo } = await context(DEFAULT_ACCOUNT_ID);
    for (const accountId of new Set([DEFAULT_ACCOUNT_ID, ...(await repo.listAccounts()).map(a => a.id)])) {
      const ctx = { accountId, repo };
      if (!(await configOf(ctx))?.enabled) continue;
      const drive = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
      if (!drive || credentialMode(await modesOf(ctx), storageId, portableDriveKey(drive.provider, drive.providerUid)) !== "synced") continue;
      await runMediarySyncNow(accountId);
      const current = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
      return !!current && credentialEpoch(current.payload) > credentialEpoch(drive.payload) && hasUsableCredential(current.provider, current.payload);
    }
  } catch { /* Freeze behavior remains unchanged if the replica is unavailable. */ }
  return false;
}

export async function updateMediarySyncRole(input: {
  role?: SyncDeviceRole; deviceLabel?: string; serverUrl?: string; accountId?: string;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    const serverUrl = input.serverUrl !== undefined ? normalizeServer(input.serverUrl.trim() || defaultUrl()) : config.serverUrl;
    const targetChanged = serverUrl !== config.serverUrl;
    const role = input.role ?? config.role;
    const updated: LocalConfig = { ...config, role, serverUrl, customServerUrl: serverUrl !== normalizeServer(defaultUrl()),
      deviceLabel: input.deviceLabel?.trim().slice(0, 80) || config.deviceLabel };
    if (targetChanged) {
      const { client } = await connection(updated);
      await client.status();
      await release(config);
      await activate(ctx, { ...updated, cursor: 0, hlc: null, leaseGrant: null, observedLease: null, lastSyncAt: null, lastSyncResult: null });
    } else {
      if (role !== config.role) leaseChecks.delete(ctx.accountId);
      if (role === "follower") {
        await release(config);
        updated.leaseGrant = null;
        if (updated.observedLease?.holderDeviceId === config.deviceId) updated.observedLease = null;
      }
      await save(ctx, updated);
    }
    return success(ctx);
  });
}

export async function setMediarySyncDriveMode(input: {
  storageId: string; credentialMode: SyncDriveCredentialMode; accountId?: string;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const drive = (await ctx.repo.listConnectedStorages(ctx.accountId)).find(row => row.id === input.storageId);
    if (!drive) return failure("drive_not_found", "未找到该网盘。");
    const modes = await modesOf(ctx);
    const key = portableDriveKey(drive.provider, drive.providerUid);
    if (!key) return failure("unsupported_drive", "该网盘不支持 Mediary Sync。");
    if (input.credentialMode !== "synced" && input.credentialMode !== "local_override") return failure("invalid_mode", "无效的凭证同步模式。");
    delete modes[drive.id]; // The portable key keeps the preference on local re-bind.
    await ctx.repo.setAccountSetting(ctx.accountId, DRIVE_MODES_KEY, JSON.stringify({ ...modes, [key]: input.credentialMode }));
    return success(ctx);
  });
}

export async function unlinkMediarySync(input?: { wipeRemoteVault?: boolean; accountId?: string }): Promise<SyncActionResult> {
  return action(input?.accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    if (input?.wipeRemoteVault) {
      const { client } = await connection(config);
      await client.destroyVault();
    } else await release(config);
    if (!ctx.repo.clearSyncState) throw new Error("Mediary Sync requires a durable repository");
    await ctx.repo.clearSyncState(ctx.accountId, JSON.stringify({ ...config, enabled: false, masterKeyBase64Url: "", vaultId: "", cursor: 0, hlc: null,
      lastSyncAt: null, lastSyncResult: null, leaseGrant: null, observedLease: null }));
    lastTick.delete(ctx.accountId);
    leaseChecks.delete(ctx.accountId);
    return success(ctx);
  });
}

export async function rotateMediarySyncKey(input?: {
  wipePreviousRemoteVault?: boolean; accountId?: string;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(input?.accountId, async ctx => {
    const previous = await configOf(ctx);
    if (!previous?.enabled) return notEnabled();
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: previous.serverUrl, role: previous.role, previous });
    const reveal = await pairing(config);
    if (input?.wipePreviousRemoteVault) {
      const { client } = await connection(previous);
      await client.destroyVault();
    } else await release(previous);
    await activate(ctx, config);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}
