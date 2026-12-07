import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import QRCode from "qrcode";
import {
  DEFAULT_ACCOUNT_ID, fetchWithPinnedAddress, hasOutboundHttpProxyEnv, resolveAndValidateEndpointUrl,
  validateEndpointUrlStatic, type WorkflowRepository,
} from "@media-track/workflow";
import {
  base64UrlToBytes, bytesToBase64Url, deriveVaultKeys, formatMasterSyncKey, formatSyncPairingUri, generateMasterSyncKey,
  MediarySyncHttpClient, parseMasterSyncKeyOrUri, releaseLease, runSyncCycle, SyncHttpError, SyncVaultResetError,
  tryAcquireOrRenewLease, type LeaseGrant,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import type {
  SyncActionResult, SyncDeviceRole, SyncDriveCredentialMode, SyncLastCycleSummary, SyncPairingReveal, SyncStatusSnapshot,
} from "../sync-types";
import { DRIVE_MODES_KEY, credentialEpoch, credentialMode, drivePolicy, hasUsableCredential, isPortableDriveKey, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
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
  configGeneration: number;
  incarnation: string | null;
  cursor: number;
  hlc: string | null;
  lastSyncAt: string | null;
  lastSyncResult: SyncLastCycleSummary | null;
  leaseGrant: LeaseGrant | null;
  leaseValidUntilLocalMs: number | null;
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
const leaseChecks = new Map<string, { at: number; vaultId: string; configGeneration: number; allowed: boolean }>();
const VAULT_RESET_MESSAGE = "云端同步信箱已被清空或重建，请轮换密钥或断开后重新开启同步。";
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

async function readConfig({ repo, accountId }: AccountContext) {
  const raw = await repo.getAccountSetting(accountId, CONFIG_KEY);
  const config: LocalConfig | null = raw ? {
    configGeneration: 0, incarnation: null, leaseValidUntilLocalMs: null, ...JSON.parse(raw),
  } : null;
  return { raw, config };
}
const configOf = async (ctx: AccountContext) => (await readConfig(ctx)).config;

async function compareAndSave(ctx: AccountContext, raw: string | null, config: LocalConfig) {
  if (!ctx.repo.compareAndSetAccountSettingsBatch || !await ctx.repo.compareAndSetAccountSettingsBatch(
    ctx.accountId, CONFIG_KEY, raw, [{ key: CONFIG_KEY, value: JSON.stringify(config) }],
  )) throw new SyncLocalRaceError();
}

async function updateLiveConfig(ctx: AccountContext, expected: LocalConfig, update: (config: LocalConfig) => LocalConfig) {
  const { raw, config } = await readConfig(ctx);
  if (!config?.enabled || config.vaultId !== expected.vaultId || config.configGeneration !== expected.configGeneration ||
      config.role !== expected.role) throw new SyncLocalRaceError();
  const next = update(config);
  await compareAndSave(ctx, raw, next);
  return next;
}
const modesOf = async ({ repo, accountId }: AccountContext) => objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;

class SyncNetworkError extends Error { override name = "SyncNetworkError"; }
class SyncEndpointError extends Error { override name = "SyncEndpointError"; }

function endpointPolicy(url: URL) {
  const operatorOrigin = process.env.MEDIARY_SYNC_URL?.trim();
  const configuredOrigin = !!operatorOrigin && URL.canParse(operatorOrigin) && new URL(operatorOrigin).origin === url.origin;
  const allowPrivate = configuredOrigin || process.env.MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS === "1";
  return { configuredOrigin, requireHttps: !allowPrivate, blockPrivateAndLoopback: !allowPrivate };
}

async function validateServer(url: string, policy = endpointPolicy(new URL(url))) {
  const check = "mock" in globalThis.fetch ? validateEndpointUrlStatic(url, policy) : await resolveAndValidateEndpointUrl(url, policy);
  if (!check.ok) {
    if (check.reason === "dns_failed") throw new SyncNetworkError();
    throw new SyncEndpointError();
  }
  return check;
}

const transport: typeof fetch = async (input, init) => {
  const url = String(input);
  const policy = endpointPolicy(new URL(url));
  const check = await validateServer(url, policy);
  const signal = AbortSignal.timeout(8000);
  try {
    // A proxy may re-resolve hostnames. Only the exact operator origin may
    // use it; URLs supplied by users are always pinned, including LAN opt-in.
    if ("pinned" in check && (!hasOutboundHttpProxyEnv() || !policy.configuredOrigin)) {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const body = init?.body;
      if (body != null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("Invalid sync body");
      return await fetchWithPinnedAddress(url, check.pinned, {
        method: init?.method ?? "GET", headers, ...(body != null ? { body } : {}), signal, maxResponseBytes: 64 * 1024 * 1024,
      });
    }
    // Mock transports and explicitly trusted operator endpoints behind an outbound proxy.
    return await globalThis.fetch(input, { ...init, signal, redirect: "error" });
  } catch { throw new SyncNetworkError(); }
};

// The core grant exposes its absolute server deadline but not the server clock
// from the successful CAS. Capture that clock here, without another network RTT.
class PatrolClient extends MediarySyncHttpClient {
  leaseClock: { serverTime: number; requestStartedAt: number } | undefined;
  constructor(private readonly config: LocalConfig, keys: Awaited<ReturnType<typeof deriveVaultKeys>>) {
    super(config.serverUrl, keys, transport);
  }
  override async status() {
    const status = await super.status();
    if (((this.config.cursor > 0 || this.config.incarnation) && !status.exists) ||
        (this.config.incarnation && status.incarnation !== this.config.incarnation)) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
    return status;
  }
  override async putRecord(...args: Parameters<MediarySyncHttpClient["putRecord"]>) {
    const requestStartedAt = Date.now();
    const result = await super.putRecord(...args);
    if (this.config.incarnation && result.incarnation !== this.config.incarnation) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
    if (result.ok) this.leaseClock = { serverTime: result.serverTime, requestStartedAt };
    return result;
  }
}

async function connection(config: LocalConfig) {
  const keys = await deriveVaultKeys(base64UrlToBytes(config.masterKeyBase64Url));
  if (keys.vaultId !== config.vaultId) throw new Error("Invalid local Mediary Sync config");
  return { client: new MediarySyncHttpClient(config.serverUrl, keys, transport), keys, deviceId: config.deviceId, purpose: LEASE_PURPOSE };
}

function normalizeServer(input: string) {
  if (!URL.canParse(input.trim())) throw new SyncEndpointError();
  const url = new URL(input.trim());
  if (!/^https?:\/\//i.test(input.trim()) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new SyncEndpointError();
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
    configGeneration: (previous?.configGeneration ?? 0) + 1, incarnation: null,
    cursor: 0, hlc: null, lastSyncAt: null, lastSyncResult: null, leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null };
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
  const holder = grant ? { holderDeviceId: grant.payload.holderDeviceId, expiresAtMs: config.leaseValidUntilLocalMs } : config?.observedLease;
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
      expiresAtMs: holder?.expiresAtMs ?? null, active: !!holder?.holderDeviceId && (config && holder.holderDeviceId === config.deviceId
        ? patrolLeaseDeadline(config) > 0 : (holder.expiresAtMs ?? 0) > Date.now()) },
    drives: drives.map(drive => drivePolicy(drive, modes)) };
}

export async function getSyncStatusSnapshot(accountId?: string, options?: { probeRemote?: boolean }): Promise<SyncStatusSnapshot> {
  return snapshot(await context(accountId), options?.probeRemote);
}

function reportError(error: unknown): Failure {
  if (error instanceof SyncVaultResetError) return failure("vault_reset", VAULT_RESET_MESSAGE);
  if (error instanceof SyncEndpointError) return failure("invalid_endpoint", "自定义同步服务必须使用公网 HTTPS 地址，除非部署方已明确允许。");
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

async function activate(ctx: AccountContext, config: LocalConfig, expectedConfig: string | null, driveModes?: DriveModes, applySetupDefaults = false) {
  if (!ctx.repo.clearSyncState || !ctx.repo.commitSyncProjection || !ctx.repo.compareAndSetAccountSettingsBatch) {
    throw new Error("Mediary Sync requires a durable repository");
  }
  const settings = [];
  if (driveModes || applySetupDefaults) {
    const modes = await modesOf(ctx);
    let dirtyModes = Boolean(driveModes);
    for (const [key, mode] of Object.entries(driveModes ?? {})) {
      if (isPortableDriveKey(key) && (mode === "synced" || mode === "local_override")) modes[key] = mode;
    }
    for (const drive of await ctx.repo.listConnectedStorages(ctx.accountId)) {
      const key = portableDriveKey(drive.provider, drive.providerUid);
      if (!key) continue;
      const mode = driveModes && Object.hasOwn(driveModes, drive.id) ? driveModes[drive.id]
        : driveModes && Object.hasOwn(driveModes, key) ? driveModes[key] : undefined;
      if (mode === "synced" || mode === "local_override") {
        delete modes[drive.id];
        modes[key] = mode;
        dirtyModes = true;
      } else if (applySetupDefaults && drive.provider === "pan123" && !Object.hasOwn(modes, drive.id) && !Object.hasOwn(modes, key)) {
        modes[key] = "local_override";
        dirtyModes = true;
      }
    }
    if (dirtyModes) settings.push({ key: DRIVE_MODES_KEY, value: JSON.stringify(modes) });
  }
  // Config, cursor reset and credential consent become visible together.
  if (!await ctx.repo.clearSyncState(ctx.accountId, JSON.stringify(config), { expectedConfig, settings })) throw new SyncLocalRaceError();
  lastTick.delete(ctx.accountId);
  leaseChecks.delete(ctx.accountId);
}

export async function enableMediarySync(input?: {
  accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole; driveModes?: DriveModes;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(input?.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (previous?.enabled) return failure("already_enabled", "Mediary Sync 已启用，可查看现有配对密钥。");
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: input?.serverUrl?.trim() || defaultUrl(),
      deviceLabel: input?.deviceLabel, role: input?.role ?? "primary", previous });
    await validateServer(config.serverUrl);
    const reveal = await pairing(config);
    await activate(ctx, config, raw, input?.driveModes, true);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}

export async function pairMediarySync(input: {
  keyOrUri: string; accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole; driveModes?: DriveModes;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (previous?.enabled) return failure("already_enabled", "请先取消现有 Mediary Sync 配对。");
    let key: ReturnType<typeof parseMasterSyncKeyOrUri>;
    try { key = parseMasterSyncKeyOrUri(input.keyOrUri); }
    catch { return failure("invalid_key", "无法识别此配对密钥或链接。"); }
    const config = await newConfig({ master: key.masterBytes, serverUrl: input.serverUrl?.trim() || key.serverUrl || defaultUrl(),
      deviceLabel: input.deviceLabel, role: input.role ?? "follower", previous });
    const { client } = await connection(config);
    const remote = await client.status();
    if (!remote.exists) return failure("vault_not_found", "未找到该密钥对应的云端同步库，请确认首台设备已开启同步并完成首次推送。");
    await activate(ctx, { ...config, incarnation: remote.incarnation ?? null }, raw, input.driveModes, true);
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

function patrolLeaseDeadline(config: LocalConfig): number {
  const deadline = config.leaseValidUntilLocalMs ?? 0;
  return config.enabled && config.role === "primary" && config.leaseGrant?.payload.holderDeviceId === config.deviceId &&
    deadline > Date.now() ? deadline : 0;
}

async function renew(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>): Promise<number> {
  if (config.role !== "primary") return 0;
  try {
    const client = new PatrolClient(config, conn.keys);
    const grant = await tryAcquireOrRenewLease({ ...conn, client, ttlMs: PATROL_LEASE_TTL_MS });
    const clock = client.leaseClock;
    // Use the start of the CAS request (rather than the receipt time) as a
    // conservative local bound; neither clock skew nor network lag adds TTL.
    const deadline = grant && clock ? clock.requestStartedAt + Math.max(0, grant.payload.expiresAt - clock.serverTime) : null;
    const updated = await updateLiveConfig(ctx, config, latest => {
      if (latest.leaseGrant && latest.leaseGrant.rev > (config.leaseGrant?.rev ?? 0) &&
          (!grant || latest.leaseGrant.rev >= grant.rev)) return latest;
      const observedLease = grant ? { holderDeviceId: config.deviceId, expiresAtMs: deadline }
        : latest.observedLease?.holderDeviceId && latest.observedLease.holderDeviceId !== config.deviceId
          ? latest.observedLease : null;
      return { ...latest, incarnation: grant?.incarnation ?? latest.incarnation, leaseGrant: grant, leaseValidUntilLocalMs: deadline, observedLease };
    });
    const liveDeadline = patrolLeaseDeadline(updated);
    leaseChecks.set(ctx.accountId, { at: Date.now(), vaultId: config.vaultId, configGeneration: config.configGeneration, allowed: liveDeadline > 0 });
    return liveDeadline;
  } catch (error) {
    if (!(error instanceof SyncNetworkError)) throw error;
    // Offline may consume only the remaining lifetime of an actual grant.
    const latest = await configOf(ctx);
    return latest?.configGeneration === config.configGeneration && latest.vaultId === config.vaultId ? patrolLeaseDeadline(latest) : 0;
  }
}

async function recordCycleFailure(ctx: AccountContext, config: LocalConfig, error: unknown) {
  const result = reportError(error);
  const at = new Date().toISOString();
  try {
    await updateLiveConfig(ctx, config, latest => ({ ...latest, lastSyncAt: at,
      ...(error instanceof SyncVaultResetError ? { leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null } : {}),
      lastSyncResult: { ok: false, pulled: 0, pushed: 0, remainingConflicts: 0, at, message: result.message } }));
  } catch (race) { return reportError(race); }
  if (error instanceof SyncVaultResetError) leaseChecks.delete(ctx.accountId);
  return result;
}

async function cycle(ctx: AccountContext): Promise<SyncActionResult> {
  const config = await configOf(ctx);
  if (!config?.enabled) return notEnabled();
  lastTick.set(ctx.accountId, Date.now());
  try {
    const conn = await connection(config);
    if (config.role === "primary") await renew(ctx, config, conn);
    const adapter = new RepositorySyncAdapter(ctx.repo, ctx.accountId, config.deviceId,
      { configGeneration: config.configGeneration, vaultId: config.vaultId });
    const result = await runSyncCycle({ ...conn, adapter });
    const at = new Date().toISOString();
    await updateLiveConfig(ctx, config, latest => ({ ...latest, lastSyncAt: at,
      lastSyncResult: { ok: true, pulled: result.pulled, pushed: result.pushed, skippedOversized: result.skippedOversized,
        remainingConflicts: result.remainingConflicts, at } }));
    return success(ctx);
  } catch (error) {
    return recordCycleFailure(ctx, config, error);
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

type PatrolGate = { allowed: true; leaseDeadlineMs?: number } | { allowed: false; reason: "not_primary" };
export async function canCurrentDeviceRunScheduledPatrol(accountId = DEFAULT_ACCOUNT_ID): Promise<PatrolGate> {
  const ctx = await context(accountId);
  return serial(accountId, async () => {
    const config = await configOf(ctx);
    if (!config?.enabled) return { allowed: true };
    if (config.role === "primary") {
      const recent = leaseChecks.get(accountId);
      const cachedDeadline = patrolLeaseDeadline(config);
      // Avoid hammering the lease endpoint on idle polls, but never cache
      // permission past the local deadline of the lease that authorized it.
      if (recent?.vaultId === config.vaultId && recent.configGeneration === config.configGeneration && Date.now() - recent.at < TICK_INTERVAL_MS) {
        if (recent.allowed && cachedDeadline) return { allowed: true, leaseDeadlineMs: cachedDeadline };
        if (!recent.allowed) return { allowed: false, reason: "not_primary" };
      }
      try {
        const leaseDeadlineMs = await renew(ctx, config, await connection(config));
        if (leaseDeadlineMs > Date.now()) return { allowed: true, leaseDeadlineMs };
      } catch (error) {
        if (error instanceof SyncVaultResetError) await recordCycleFailure(ctx, config, error);
        // Auth/protocol errors fail closed; only renew handles offline fallback.
      }
    }
    return { allowed: false, reason: "not_primary" };
  });
}

export async function isMediarySyncFollower(accountId = DEFAULT_ACCOUNT_ID): Promise<boolean> {
  const config = await configOf(await context(accountId));
  return !!config?.enabled && config.role === "follower";
}

export async function tryRefreshDriveCredentialFromSyncBeforeFreeze(storageId: string, failedEpoch?: number): Promise<boolean> {
  if (isDemoMode()) return false;
  try {
    const { repo } = await context(DEFAULT_ACCOUNT_ID);
    for (const accountId of new Set([DEFAULT_ACCOUNT_ID, ...(await repo.listAccounts()).map(a => a.id)])) {
      const ctx = { accountId, repo };
      if (!(await configOf(ctx))?.enabled) continue;
      const drive = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
      if (!drive || credentialMode(await modesOf(ctx), storageId, portableDriveKey(drive.provider, drive.providerUid)) !== "synced") continue;
      const currentEpoch = hasUsableCredential(drive.provider, drive.payload) ? credentialEpoch(drive.payload) : credentialEpoch(drive.payload, 0);
      const epoch = failedEpoch ?? currentEpoch;
      if (currentEpoch > epoch && hasUsableCredential(drive.provider, drive.payload)) return true;
      await runMediarySyncNow(accountId);
      const current = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
      return !!current && credentialEpoch(current.payload) > epoch && hasUsableCredential(current.provider, current.payload);
    }
  } catch { /* Freeze behavior remains unchanged if the replica is unavailable. */ }
  return false;
}

export async function updateMediarySyncRole(input: {
  role?: SyncDeviceRole; deviceLabel?: string; serverUrl?: string; accountId?: string;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const { config, raw } = await readConfig(ctx);
    if (!config?.enabled) return notEnabled();
    const serverUrl = input.serverUrl !== undefined ? normalizeServer(input.serverUrl.trim() || defaultUrl()) : config.serverUrl;
    const targetChanged = serverUrl !== config.serverUrl;
    const role = input.role ?? config.role;
    const updated: LocalConfig = { ...config, role, serverUrl, customServerUrl: serverUrl !== normalizeServer(defaultUrl()),
      deviceLabel: input.deviceLabel?.trim().slice(0, 80) || config.deviceLabel };
    if (targetChanged) {
      const { client } = await connection(updated);
      const remote = await client.status();
      await release(config);
      await activate(ctx, { ...updated, configGeneration: config.configGeneration + 1, incarnation: remote.incarnation ?? null,
        cursor: 0, hlc: null, leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null, lastSyncAt: null, lastSyncResult: null }, raw);
    } else {
      if (role !== config.role) leaseChecks.delete(ctx.accountId);
      if (role === "follower") {
        await release(config);
        updated.leaseGrant = null;
        updated.leaseValidUntilLocalMs = null;
        if (updated.observedLease?.holderDeviceId === config.deviceId) updated.observedLease = null;
      }
      await compareAndSave(ctx, raw, updated);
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
    const { config, raw } = await readConfig(ctx);
    if (!config?.enabled) return notEnabled();
    if (input?.wipeRemoteVault) {
      const { client } = await connection(config);
      await client.destroyVault();
    } else await release(config);
    await activate(ctx, { ...config, configGeneration: config.configGeneration + 1, incarnation: null, enabled: false,
      masterKeyBase64Url: "", vaultId: "", cursor: 0, hlc: null, lastSyncAt: null, lastSyncResult: null,
      leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null }, raw);
    return success(ctx);
  });
}

export async function rotateMediarySyncKey(input?: {
  wipePreviousRemoteVault?: boolean; accountId?: string;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(input?.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (!previous?.enabled) return notEnabled();
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: previous.serverUrl, role: previous.role, previous });
    const reveal = await pairing(config);
    if (input?.wipePreviousRemoteVault) {
      const { client } = await connection(previous);
      await client.destroyVault();
    } else await release(previous);
    await activate(ctx, config, raw);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}
