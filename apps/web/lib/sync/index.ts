import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import QRCode from "qrcode";
import {
  DEFAULT_ACCOUNT_ID, fetchWithPinnedAddress, hasOutboundHttpProxyEnv, resolveAndValidateEndpointUrl,
  validateEndpointUrlStatic, type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal, base64UrlToBytes, bytesToBase64Url, canonicalJsonStringify, deriveDeviceSlot, deriveVaultKeys, deviceLogicalKey,
  CUE_QUERY_PREFIX, cueAnswerKey, cueQueryKey, parseCueQuery, readCueAnswer,
  formatMasterSyncKey, formatSyncPairingUri, generateMasterSyncKey, isTicketClaimLive, mergeSyncEnvelope,
  MediarySyncHttpClient, parseMasterSyncKeyOrUri, releaseLease, runSyncCycle, SyncDeviceEvictedError, SyncDeviceLimitError,
  SyncHttpError, SyncPaymentRequiredError, SyncVaultResetError, tryAcquireOrRenewLease, type DevicePayload, type LeaseGrant, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import type {
  SyncActionResult, SyncDeviceRole, SyncDriveCredentialMode, SyncEvictionNotice, SyncLastCycleSummary, SyncPairingReveal, SyncStatusSnapshot,
} from "../sync-types";
import { DRIVE_MODES_KEY, credentialEpoch, credentialMode, drivePolicy, hasUsableCredential, isPortableDriveKey, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { CONFIG_KEY } from "./projection";
import { commitRuntimeRecord, RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";
import { baseProfile, buildRoster, deviceProfile, estimatedServerTime, localDeviceProfile, platformKind, type PresenceCache } from "./roster";
import {
  cancelOrder, localTicket, QUARANTINED_ACQUISITION_MESSAGE, reconcileOrderTickets, renewHeldTicket, requeueHeldOrders,
  RetryUnstartedOrderError, routeOrder, ticketKeyFor, viewOrders,
  type AcquisitionOrder, type AcquisitionRefusal, type HeldTicket, type LocalAcquisitionResult, type OrderRuntime, type RemoteAcquisitionReceipt,
} from "./acquisition-router";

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
  joinedAt: number;
  presence: PresenceCache | null;
  evictionNotice: SyncEvictionNotice | null;
  heldTickets: Record<string, HeldTicket>;
}
interface AccountContext { accountId: string; repo: WorkflowRepository }
type Failure = { ok: false; code: string; message: string };
const failure = (code: string, message: string): Failure => ({ ok: false, code, message });
const notEnabled = () => failure("not_enabled", "尚未加入同步组。");
const alreadyEnabled = () => failure("already_enabled", "这台设备已经在同步组中。");
// The shared contract defaults to Record<string, never> as an empty extension.
const success = async (ctx: AccountContext) => ({ ok: true, status: await snapshot(ctx) }) as SyncActionResult;
const mutexes = new Map<string, Promise<unknown>>();
const lastTick = new Map<string, number>();
const leaseChecks = new Map<string, { at: number; vaultId: string; configGeneration: number; allowed: boolean }>();
const VAULT_RESET_MESSAGE = "这个同步组已在其他设备上被清空或更换了密钥，请用新邀请码重新加入。";
let tickInFlight: Promise<void> | undefined;
let tickCheckedAt = -Infinity;

async function serial<T>(accountId: string, action: () => Promise<T>): Promise<T> {
  const result = (mutexes.get(accountId) ?? Promise.resolve()).catch(() => undefined).then(action);
  mutexes.set(accountId, result);
  try { return await result; } finally { if (mutexes.get(accountId) === result) mutexes.delete(accountId); }
}

/** Serialize token persistence with remote drive projection in this process. */
export const withMediarySyncAccountLock = serial;

async function context(accountId?: string, repo?: WorkflowRepository): Promise<AccountContext> {
  const runtime = repo && accountId ? null : await import("../workflow-runtime");
  const id = accountId ?? await runtime!.requireAuthenticatedAccountId();
  if (!id || id === "acct_unauthenticated") throw new Error("Authentication required");
  return { accountId: id, repo: repo ?? runtime!.getWorkflowRepository() };
}

async function readConfig({ repo, accountId }: AccountContext) {
  const raw = await repo.getAccountSetting(accountId, CONFIG_KEY);
  const config: LocalConfig | null = raw ? {
    configGeneration: 0, incarnation: null, leaseValidUntilLocalMs: null,
    joinedAt: 0, presence: null, evictionNotice: null, heldTickets: {}, ...JSON.parse(raw),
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

class RegisteredSyncClient extends MediarySyncHttpClient {
  constructor(protected readonly config: LocalConfig, keys: Awaited<ReturnType<typeof deriveVaultKeys>>, private readonly slot: string) {
    const url = new URL(config.serverUrl);
    const policy = endpointPolicy(url);
    if (policy.requireHttps && url.protocol === "http:") throw new SyncEndpointError();
    super(config.serverUrl, keys, transport, { deviceSlot: slot, allowInsecureHttp: !policy.requireHttps });
  }
  override async putRecord(...args: Parameters<MediarySyncHttpClient["putRecord"]>) {
    try { return await super.putRecord(...args); }
    catch (error) {
      if (args[0] !== "lease" || !(error instanceof SyncHttpError) || error.code !== "device_unregistered") throw error;
      const expected = args[3] ?? this.config.incarnation;
      const claim = await this.claimDevice(this.slot, expected).catch((claimError: unknown) => {
        if (claimError instanceof SyncHttpError && (claimError.code === "vault_reset" ||
            (claimError.status === 409 && (claimError.code === null || claimError.code === "conflict")))) {
          throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
        }
        throw claimError;
      });
      if (claim.device.evictedAt != null) throw new SyncDeviceEvictedError();
      if (expected && claim.incarnation !== expected) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
      // Retry once, pinned to the vault that registered the slot.
      return super.putRecord(args[0], args[1], args[2], claim.incarnation);
    }
  }
}

// The core grant exposes its absolute server deadline but not the server clock
// from the successful CAS. Capture that clock here, without another network RTT.
class PatrolClient extends RegisteredSyncClient {
  leaseClock: { serverTime: number; requestStartedAt: number } | undefined;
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
  const slot = await deriveDeviceSlot(keys.kId, config.deviceId);
  return { client: new RegisteredSyncClient(config, keys, slot), keys, slot,
    deviceId: config.deviceId, purpose: LEASE_PURPOSE };
}

async function claimSlot(config: LocalConfig): Promise<LocalConfig> {
  const conn = await connection(config);
  try {
    const reply = await conn.client.claimDevice(conn.slot, config.incarnation);
    const { serverTime } = reply;
    // The slot claim is atomic; the optional roster probe is just for display.
    const devices = await conn.client.listDevices().then(result => result.devices).catch(() => [reply.device]);
    return { ...config, joinedAt: reply.device.createdAt, incarnation: reply.incarnation,
      presence: { supported: true, serverTime, fetchedAtMs: Date.now(), devices } };
  } catch (error) {
    if (error instanceof SyncHttpError && error.status === 404) return config; // Legacy endpoint, without a roster.
    if (error instanceof SyncHttpError && error.status === 409) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
    throw error;
  }
}

const syncRows = async (ctx: AccountContext) => await ctx.repo.listSyncStateRecords?.(ctx.accountId) ?? [];
const isEvicted = (error: unknown) => error instanceof SyncDeviceEvictedError || (error instanceof SyncHttpError && error.code === "device_evicted");
const patrolHolder = (config: LocalConfig) => patrolLeaseDeadline(config) > 0 ? config.deviceId
  : (config.observedLease?.expiresAtMs ?? 0) > estimatedServerTime(config.presence) ? config.observedLease?.holderDeviceId ?? null : null;

function sameGroup(current: LocalConfig | null, config: LocalConfig): current is LocalConfig {
  return !!current?.enabled && current.vaultId === config.vaultId && current.configGeneration === config.configGeneration &&
    current.deviceId === config.deviceId && current.role === config.role;
}

async function writeDevice(ctx: AccountContext, config: LocalConfig, profile: DevicePayload, wall: number) {
  const { raw, config: live } = await readConfig(ctx);
  if (!raw || !sameGroup(live, config)) throw new SyncLocalRaceError();
  const key = deviceLogicalKey(profile.deviceId);
  const prior = (await syncRows(ctx)).find(row => row.coll === "device" && row.logicalKey === key);
  const before = deviceProfile(prior);
  if (before?.evictedAt != null || canonicalJsonStringify(before) === canonicalJsonStringify(profile)) return;
  const prev = prior && before ? JSON.parse(prior.envelopeJson) as SyncEnvelope<DevicePayload> : null;
  const clock = live.hlc && live.hlc > (prev?.hlc ?? "") ? live.hlc : prev?.hlc;
  const hlc = advanceHlcLocal(clock, wall, config.deviceId);
  const authored: SyncEnvelope<DevicePayload> = { logicalKey: key, deviceId: config.deviceId, hlc, deleted: false, payload: profile };
  await commitRuntimeRecord({ ...ctx, expectedConfig: raw, coll: "device", prior, remoteRev: prior?.remoteRev ?? 0,
    envelope: prev ? mergeSyncEnvelope("device", prev, authored) : authored, acknowledged: false });
}

async function syncReplica(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>) {
  await writeDevice(ctx, config, await localDeviceProfile(ctx.repo, ctx.accountId, config), Date.now());
  const adapter = new RepositorySyncAdapter(ctx.repo, ctx.accountId, config.deviceId, {
    configGeneration: config.configGeneration, vaultId: config.vaultId,
    ...(config.role === "primary" ? { primaryMobileSettings: async (previousRuns: unknown) => {
      const { loadPrimaryMobileSettings } = await import("./mobile-snapshots");
      return loadPrimaryMobileSettings(ctx.repo, ctx.accountId, previousRuns);
    } } : {}),
  });
  const result = await runSyncCycle({ ...conn, adapter });
  const at = new Date().toISOString();
  return updateLiveConfig(ctx, config, latest => ({ ...latest, lastSyncAt: at,
    presence: result.presence ? { supported: result.presence.supported, serverTime: result.presence.serverTime,
      fetchedAtMs: Date.now(), devices: [...result.presence.devices] } : latest.presence,
    lastSyncResult: { ok: true, pulled: result.pulled, pushed: result.pushed, skippedOversized: result.skippedOversized,
      remainingConflicts: result.remainingConflicts, at } }));
}

function disabledConfig(config: LocalConfig, notice: SyncEvictionNotice | null): LocalConfig {
  return { ...config, enabled: false, masterKeyBase64Url: "", vaultId: "", deviceId: "", configGeneration: config.configGeneration + 1,
    incarnation: null, cursor: 0, hlc: null, lastSyncAt: null, lastSyncResult: null, leaseGrant: null,
    leaseValidUntilLocalMs: null, observedLease: null, presence: null, evictionNotice: notice, heldTickets: {} };
}

async function quarantine(ctx: AccountContext, config: LocalConfig, at: string) {
  const { raw, config: latest } = await readConfig(ctx);
  if (!sameGroup(latest, config)) throw new SyncLocalRaceError();
  const profiles = (await syncRows(ctx)).map(deviceProfile);
  const evictedBy = profiles.find(p => p?.deviceId === config.deviceId)?.evictedBy;
  const byLabel = evictedBy ? profiles.find(p => p?.deviceId === evictedBy)?.label ?? null : null;
  await release(latest);
  await activate(ctx, disabledConfig(latest, { kind: "evicted", byLabel, at, quarantined: true }), raw);
}

async function orderRuntime(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>, capabilities = true): Promise<OrderRuntime> {
  const roster = capabilities ? (await buildRoster({ keys: conn.keys, rows: await syncRows(ctx),
    self: await localDeviceProfile(ctx.repo, ctx.accountId, config), presence: config.presence, patrolHolder: patrolHolder(config), selfOnline: true })).roster : [];
  if (roster.some(device => device.deviceId === config.deviceId && device.evictedAt != null)) throw new SyncDeviceEvictedError();
  return {
    ...ctx, deviceId: config.deviceId, deviceLabel: config.deviceLabel, roster, connection: conn,
    status: async () => {
      const status = await conn.client.status();
      if (config.incarnation && (!status.exists || status.incarnation !== config.incarnation)) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
      return status;
    },
    held: async () => {
      const live = await configOf(ctx);
      if (!sameGroup(live, config)) throw new SyncLocalRaceError();
      return live.heldTickets;
    },
    saveHeld: async (key, held) => {
      await updateLiveConfig(ctx, config, live => {
        if (live.heldTickets[key]?.claimNonce !== held.claimNonce) throw new SyncLocalRaceError();
        return { ...live, heldTickets: { ...live.heldTickets, [key]: held } };
      });
    },
    forgetHeld: async (key, nonce) => {
      await updateLiveConfig(ctx, config, live => {
        if (live.heldTickets[key]?.claimNonce !== nonce) return live;
        const heldTickets = { ...live.heldTickets };
        delete heldTickets[key];
        return { ...live, heldTickets };
      });
    },
    remember: async (key, envelope, remoteRev, held) => {
      const { raw, config: live } = await readConfig(ctx);
      if (!raw || !sameGroup(live, config)) throw new SyncLocalRaceError();
      const prior = (await syncRows(ctx)).find(row => row.coll === "lease" && row.logicalKey === key);
      if (prior && prior.remoteRev >= remoteRev) {
        if (held) throw new SyncLocalRaceError();
        return;
      }
      await commitRuntimeRecord({ ...ctx, coll: "lease", envelope, remoteRev, prior, expectedConfig: raw, acknowledged: true,
        ...(held ? { nextConfig: JSON.stringify({ ...live, heldTickets: { ...live.heldTickets, [key]: held } }) } : {}) });
    },
    execute: async ticket => {
      const runtime = await import("../workflow-runtime");
      // This executor already holds the account mutex. Refresh replica data, not
      // the public sync action (which would re-lock and reconcile this same order).
      return runtime.executeMediarySyncAcquisition(ctx.repo, ctx.accountId, ticket, async () => {
        try { await syncReplica(ctx, config, conn); }
        catch (error) {
          if (error instanceof SyncNetworkError || error instanceof SyncLocalRaceError ||
              (error instanceof SyncHttpError && (error.status === 408 || error.status === 429 || error.status >= 500))) {
            throw new RetryUnstartedOrderError("Could not refresh the replacement message", { cause: error });
          }
          throw error;
        }
      });
    },
  };
}

/** One admission path for all ways a person or background worker can ask for a title. */
export async function routeMediarySyncAcquisition<T extends LocalAcquisitionResult>(input: {
  accountId: string; repo?: WorkflowRepository; storageId?: string | null; prepare: () => AcquisitionOrder | null | Promise<AcquisitionOrder | null>;
  runLocal: () => Promise<T>;
}): Promise<T | RemoteAcquisitionReceipt | AcquisitionRefusal> {
  const ctx = input.repo ? { accountId: input.accountId, repo: input.repo } : await context(input.accountId);
  return serial(ctx.accountId, async () => {
    let config = await configOf(ctx);
    if (!config?.enabled) return config?.evictionNotice?.quarantined
      ? { status: "unsupported", message: QUARANTINED_ACQUISITION_MESSAGE } : input.runLocal();
    try {
      const order = await input.prepare();
      if (!order) return { status: "unsupported", message: "无法识别要处理的影片。" };
      const runtime = await import("../workflow-runtime");
      const workspace = await runtime.resolveQueueStorage(ctx.accountId, input.storageId, ctx.repo);
      const drive = (await ctx.repo.listConnectedStorages(ctx.accountId)).find(d => d.id === workspace.id);
      const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
      if (!driveKey) return { status: "unsupported", code: "drive_not_on_primary", message: "找不到这项任务对应的网盘，请在同步组中连接网盘后重试。" };
      const conn = await connection(config);
      // Publish user_messages before offering a replacement to a remote worker.
      if (order.op === "replace" && !order.automatic) config = await syncReplica(ctx, config, conn);
      return await routeOrder(await orderRuntime(ctx, config, conn), driveKey, order, input.runLocal);
    } catch (error) {
      const refused = await recordCycleFailure(ctx, config, error);
      return { status: "unsupported", message: isEvicted(error) ? QUARANTINED_ACQUISITION_MESSAGE : refused.message };
    }
  });
}

export async function isMediarySyncAcquisitionHeldByPeer(accountId: string, storageId: string | null, target: AcquisitionOrder["target"]): Promise<boolean> {
  const ctx = await context(accountId);
  const config = await configOf(ctx);
  if (!config?.enabled) return config?.evictionNotice?.quarantined === true;
  if (config.role !== "primary" || platformKind() === "mobile") return true;
  const drive = (await ctx.repo.listConnectedStorages(accountId)).find(d => d.id === storageId);
  const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
  if (!driveKey || target.tmdbId < 1) return false;
  const key = ticketKeyFor(driveKey, target);
  const ticket = localTicket((await syncRows(ctx)).find(row => row.coll === "lease" && row.logicalKey === key));
  return !!ticket && ticket.holderDeviceId !== config.deviceId && isTicketClaimLive(ticket, estimatedServerTime(config.presence));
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
    cursor: 0, hlc: null, lastSyncAt: null, lastSyncResult: null, leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null,
    joinedAt: Date.now(), presence: null, evictionNotice: null, heldTickets: {} };
}

async function pairing(config: LocalConfig): Promise<SyncPairingReveal> {
  const master = base64UrlToBytes(config.masterKeyBase64Url);
  const pairingUri = formatSyncPairingUri(master, config.serverUrl === DEFAULT_MEDIARY_SYNC_URL ? undefined : config.serverUrl);
  return { vaultId: config.vaultId, formattedKey: formatMasterSyncKey(master), pairingUri,
    qrDataUrl: await QRCode.toDataURL(pairingUri, { margin: 1, width: 220, errorCorrectionLevel: "M" }), serverUrl: config.serverUrl };
}

async function snapshot(ctx: AccountContext, probeRemote = false): Promise<SyncStatusSnapshot> {
  const [saved, modes, drives] = await Promise.all([configOf(ctx), modesOf(ctx), ctx.repo.listConnectedStorages(ctx.accountId)]);
  let config = saved;
  const enabled = !!config?.enabled;
  const grant = config?.leaseGrant;
  const holder = grant ? { holderDeviceId: grant.payload.holderDeviceId, expiresAtMs: config?.leaseValidUntilLocalMs ?? null } : config?.observedLease;
  let remoteQuota: SyncStatusSnapshot["remoteQuota"] = null;
  let group: SyncStatusSnapshot["group"];
  let orders: SyncStatusSnapshot["orders"];
  if (config?.enabled) {
    const conn = await connection(config);
    if (probeRemote) {
      try {
        const remote = await conn.client.status();
        remoteQuota = { exists: remote.exists, recordCount: remote.recordCount, blobBytes: remote.blobBytes, ...remote.quota };
      } catch { /* A quota probe never hides local status. */ }
      if (config.presence?.supported !== false) try {
        const { serverTime, devices } = await conn.client.listDevices();
        const presence = { supported: true, serverTime, devices, fetchedAtMs: Date.now() };
        try { config = await updateLiveConfig(ctx, config, latest => ({ ...latest, presence })); }
        catch { /* A concurrent cycle may have written a fresher observation. */ }
      } catch { /* Keep cached presence when the remote is offline. */ }
    }
    const rows = await syncRows(ctx);
    const self = deviceProfile(rows.find(row => row.coll === "device" && row.logicalKey === config?.deviceId)) ?? baseProfile(config);
    const view = await buildRoster({ keys: conn.keys, rows, self: { ...self, label: config.deviceLabel, role: config.role, platformKind: platformKind(),
      acquireTargets: config.role === "primary" && platformKind() !== "mobile" ? self.acquireTargets : [] },
      presence: config.presence, patrolHolder: patrolHolder(config) });
    group = view.group;
    orders = viewOrders(rows, view.roster, estimatedServerTime(config.presence));
  }
  const keyParts = enabled && config ? formatMasterSyncKey(base64UrlToBytes(config.masterKeyBase64Url)).split("-") : null;
  return { enabled, serverUrl: config?.serverUrl || defaultUrl(), defaultServerUrl: defaultUrl(), isCustomServerUrl: config?.customServerUrl ?? false,
    deviceId: config?.deviceId ?? "", deviceLabel: config?.deviceLabel ?? "", role: config?.role ?? "primary", vaultId: enabled ? config?.vaultId ?? null : null,
    maskedKey: keyParts ? `MS1-${keyParts[1]}-••••-••••-${keyParts.at(-1)}` : null, cursor: config?.cursor ?? 0,
    lastSyncAt: config?.lastSyncAt ?? null, lastSyncResult: config?.lastSyncResult ?? null, remoteQuota,
    patrolLease: { holderDeviceId: holder?.holderDeviceId ?? null, holderIsSelf: !!holder?.holderDeviceId && holder.holderDeviceId === config?.deviceId,
      expiresAtMs: holder?.expiresAtMs ?? null, active: !!holder?.holderDeviceId && (config && holder.holderDeviceId === config.deviceId
        ? patrolLeaseDeadline(config) > 0 : (holder.expiresAtMs ?? 0) > Date.now()) },
    drives: drives.map(drive => drivePolicy(drive, modes)), ...(group ? { group } : {}), ...(orders ? { orders } : {}),
    notice: config?.evictionNotice ?? null };
}

export async function getSyncStatusSnapshot(accountId?: string, options?: { probeRemote?: boolean }): Promise<SyncStatusSnapshot> {
  const ctx = await context(accountId);
  return options?.probeRemote ? serial(ctx.accountId, () => snapshot(ctx, true)) : snapshot(ctx);
}

function reportError(error: unknown): Failure {
  const code = error instanceof SyncHttpError ? error.code : null;
  if (error instanceof SyncDeviceLimitError || code === "device_limit_reached") return failure("device_limit_reached", "同步组已满 5 台设备，请先在其他设备上移除一台后再加入。");
  if (isEvicted(error)) return failure("device_evicted", "这台设备已被移出同步组。");
  if (error instanceof SyncPaymentRequiredError || code === "payment_required" || (error instanceof SyncHttpError && error.status === 402)) {
    return failure("payment_required", "这个同步组需要开通订阅后才能继续使用或添加设备。");
  }
  if (error instanceof SyncVaultResetError || code === "vault_reset") return failure("vault_reset", VAULT_RESET_MESSAGE);
  if (error instanceof SyncEndpointError) return failure("invalid_endpoint", "自定义同步服务必须使用公网 HTTPS 地址，除非部署方已明确允许。");
  if (error instanceof SyncNetworkError) return failure("remote_unreachable", "暂时无法连接同步组服务器。");
  if (error instanceof SyncHttpError && error.status === 401) return failure("unauthorized", "同步组未授权，请确认邀请码是否有效。");
  if (error instanceof SyncHttpError) return failure("remote_http_error", `同步组服务器返回 HTTP ${error.status}。`);
  if (error instanceof SyncLocalRaceError) return failure("local_changed", "同步过程中本机数据发生变化，请重试。");
  return failure("sync_failed", "同步组操作失败，请检查配置后重试。");
}

async function action<T>(accountId: string | undefined, run: (ctx: AccountContext) => Promise<T>): Promise<T | Failure> {
  if (isDemoMode()) return failure("demo_mode", "演示模式不支持修改同步组。");
  try {
    const ctx = await context(accountId);
    return await serial(ctx.accountId, () => run(ctx));
  } catch (error) { return reportError(error); }
}

async function activate(ctx: AccountContext, config: LocalConfig, expectedConfig: string | null, driveModes?: DriveModes) {
  if (!ctx.repo.clearSyncState || !ctx.repo.commitSyncProjection || !ctx.repo.compareAndSetAccountSettingsBatch) {
    throw new Error("Mediary Sync requires a durable repository");
  }
  const settings = [];
  if (driveModes) {
    const modes = await modesOf(ctx);
    for (const [key, mode] of Object.entries(driveModes)) {
      if (isPortableDriveKey(key) && (mode === "synced" || mode === "local_override")) modes[key] = mode;
    }
    for (const drive of await ctx.repo.listConnectedStorages(ctx.accountId)) {
      const key = portableDriveKey(drive.provider, drive.providerUid);
      if (!key) continue;
      const mode = Object.hasOwn(driveModes, drive.id) ? driveModes[drive.id] : Object.hasOwn(driveModes, key) ? driveModes[key] : undefined;
      if (mode === "synced" || mode === "local_override") {
        delete modes[drive.id];
        modes[key] = mode;
      }
    }
    settings.push({ key: DRIVE_MODES_KEY, value: JSON.stringify(modes) });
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
    if (previous?.enabled) return alreadyEnabled();
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: input?.serverUrl?.trim() || defaultUrl(),
      deviceLabel: input?.deviceLabel, role: input?.role ?? "primary", previous });
    await validateServer(config.serverUrl);
    const reveal = await pairing(config);
    const joined = await claimSlot(config);
    await activate(ctx, joined, raw, input?.driveModes);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}

export async function pairMediarySync(input: {
  keyOrUri: string; accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole; driveModes?: DriveModes;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (previous?.enabled) return alreadyEnabled();
    let key: ReturnType<typeof parseMasterSyncKeyOrUri>;
    try { key = parseMasterSyncKeyOrUri(input.keyOrUri); }
    catch { return failure("invalid_key", "无法识别这个邀请码或邀请链接，请重新复制或扫码。"); }
    const config = await newConfig({ master: key.masterBytes, serverUrl: input.serverUrl?.trim() || key.serverUrl || defaultUrl(),
      deviceLabel: input.deviceLabel, role: input.role ?? "follower", previous });
    const { client } = await connection(config);
    const remote = await client.status();
    if (!remote.exists) return failure("vault_not_found", "未找到该邀请码对应的同步组，请确认创建它的设备已完成首次同步。");
    const joined = await claimSlot({ ...config, incarnation: remote.incarnation ?? null });
    await activate(ctx, joined, raw, input.driveModes);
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
  const existingDeadline = patrolLeaseDeadline(config);
  if (existingDeadline - Date.now() > PATROL_LEASE_TTL_MS / 2) return existingDeadline;
  if (config.role !== "primary" || platformKind() === "mobile") return 0;
  try {
    const client = new PatrolClient(config, conn.keys, conn.slot);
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
  if (isEvicted(error)) {
    try { await quarantine(ctx, config, at); } catch (race) { return reportError(race); }
    return result;
  }
  try {
    await updateLiveConfig(ctx, config, latest => ({ ...latest, lastSyncAt: at,
      ...(error instanceof SyncVaultResetError ? { leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null } : {}),
      lastSyncResult: { ok: false, pulled: 0, pushed: 0, remainingConflicts: 0, at, message: result.message } }));
  } catch (race) { return reportError(race); }
  if (error instanceof SyncVaultResetError) leaseChecks.delete(ctx.accountId);
  return result;
}

// A viewer asks for facts about one tracked episode. This never claims an
// acquisition ticket and only the addressed primary may answer. No polling job
// survives a disconnect. A later query replaces this device's previous slot.
async function answerCueQueries(ctx: AccountContext, config: LocalConfig) {
  if (config.role !== "primary" || platformKind() === "mobile" || isDemoMode()) return false;
  const rows = await syncRows(ctx);
  const pending = rows.filter(r => r.coll === "setting" && r.logicalKey.startsWith(CUE_QUERY_PREFIX));
  if (!pending.length) return false;
  const peers = new Set(rows.map(deviceProfile).filter(d => d && !d.evictedAt).map(d => d!.deviceId));
  const read = (json: string) => JSON.parse(json) as SyncEnvelope<{ value: string }>;
  let changed = false;
  for (const row of pending) {
    const envelope = read(row.envelopeJson);
    const sender = envelope.deviceId;
    if (envelope.deleted || !peers.has(sender) || sender === config.deviceId || row.logicalKey !== cueQueryKey(sender)) continue;
    const query = parseCueQuery(envelope.payload?.value, config.deviceId, Date.now());
    if (!query) continue;
    const logicalKey = cueAnswerKey(sender);
    const prior = rows.find(r => r.coll === "setting" && r.logicalKey === logicalKey);
    const prev = prior && read(prior.envelopeJson);
    if (prev?.deviceId === config.deviceId && readCueAnswer(prev.payload?.value, query)) continue;
    const { checkCueResources } = await import("../cue/resource-check");
    const result = await checkCueResources({ ...ctx, target: query, allowProxyStreams: false, nativePlayback: true });
    const { raw, config: live } = await readConfig(ctx);
    if (!raw || !sameGroup(live, config)) return changed;
    const reply = "checkedAt" in result ? result : { tmdbId: query.tmdbId, mediaType: query.mediaType,
      seasonNumber: query.seasonNumber, episodeNumber: query.episodeNumber, error: result.status, checkedAt: Date.now() };
    const clock = live.hlc && live.hlc > (prev?.hlc ?? "") ? live.hlc : prev?.hlc;
    await commitRuntimeRecord({ ...ctx, expectedConfig: raw, coll: "setting", prior, remoteRev: prior?.remoteRev ?? 0,
      acknowledged: false, envelope: { logicalKey, deviceId: config.deviceId, deleted: false,
        hlc: advanceHlcLocal(clock, Date.now(), config.deviceId), payload: { value: JSON.stringify({ ...reply, requestId: query.requestId }) } } });
    changed = true;
  }
  return changed;
}

async function cycle(ctx: AccountContext, primaryOnly = false): Promise<SyncActionResult> {
  const config = await configOf(ctx);
  if (!config?.enabled || (primaryOnly && config.role !== "primary")) return notEnabled();
  lastTick.set(ctx.accountId, Date.now());
  try {
    const conn = await connection(config);
    const active = await syncReplica(ctx, config, conn);
    if (active.role === "primary") await renew(ctx, active, conn);
    const latest = (await configOf(ctx))!;
    const ordersChanged = await reconcileOrderTickets(await orderRuntime(ctx, latest, conn));
    // Pull first. A newly joined primary must not publish defaults over an existing group.
    const initializeMemory = latest.role === "primary" && !await ctx.repo.getAccountSetting(ctx.accountId, "cue:ws:v2_migrated");
    if (initializeMemory) {
      const { ensureCueWorkspaceMigrated } = await import("../cue/cue-workspace");
      await ensureCueWorkspaceMigrated(ctx.repo, ctx.accountId);
    }
    if (await answerCueQueries(ctx, latest) || ordersChanged || initializeMemory) await syncReplica(ctx, latest, conn);
    return success(ctx);
  } catch (error) {
    return recordCycleFailure(ctx, config, error);
  }
}

export async function runMediarySyncNow(accountId?: string, options?: { primaryOnly?: boolean }): Promise<SyncActionResult> {
  return action(accountId, ctx => cycle(ctx, options?.primaryOnly));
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
    if (!config?.enabled) return config?.evictionNotice?.quarantined ? { allowed: false, reason: "not_primary" } : { allowed: true };
    if (config.role === "primary" && platformKind() !== "mobile") {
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
        if (error instanceof SyncVaultResetError || isEvicted(error)) await recordCycleFailure(ctx, config, error);
        // Auth/protocol errors fail closed; only renew handles offline fallback.
      }
    }
    return { allowed: false, reason: "not_primary" };
  });
}

export async function isMediarySyncFollower(accountId = DEFAULT_ACCOUNT_ID, repo?: WorkflowRepository): Promise<boolean> {
  const config = await configOf(await context(accountId, repo));
  return !!config?.enabled && (config.role === "follower" || platformKind() === "mobile");
}

export async function isMediarySyncQuarantined(accountId?: string, repo?: WorkflowRepository): Promise<boolean> {
  const config = await configOf(await context(accountId, repo));
  return !config?.enabled && config?.evictionNotice?.quarantined === true;
}

export async function isMediarySyncEnabled(accountId: string, repo?: WorkflowRepository): Promise<boolean> {
  return !!(await configOf(await context(accountId, repo)))?.enabled;
}

/** Admit a reserved run, renewing its claim when the local deadline has expired. */
export function canStartMediarySyncWorkflowRun(accountId: string, workflowRunId: string): Promise<boolean> {
  return serial(accountId, () => canStartMediarySyncWorkflowRunUnderLock(accountId, workflowRunId));
}

/** Only for callers already holding this account's lock around queue admission. */
export async function canStartMediarySyncWorkflowRunUnderLock(accountId: string, workflowRunId: string): Promise<boolean> {
  const ctx = await context(accountId);
  const config = await configOf(ctx);
  if (!config?.enabled) return !config?.evictionNotice?.quarantined;
  const binding = Object.entries(config.heldTickets).find(([, held]) => held.workflowRunId === workflowRunId);
  const primary = config.role === "primary" && platformKind() !== "mobile";
  if (!binding) return primary;
  const [logicalKey, held] = binding;
  try {
    if (primary && held.localDeadlineMs > Date.now()) {
      const row = await ctx.repo.getSyncStateRecord?.({ accountId, coll: "lease", logicalKey });
      const ticket = localTicket(row ?? undefined);
      if (ticket?.state === "claimed" && ticket.holderDeviceId === config.deviceId && ticket.claimNonce === held.claimNonce) return true;
    }
    const runtime = await orderRuntime(ctx, config, await connection(config));
    if (primary && held.localDeadlineMs <= Date.now()) {
      const renewed = await renewHeldTicket(runtime, logicalKey, held);
      if (renewed) return renewed.localDeadlineMs > Date.now();
    }
    await runtime.forgetHeld(logicalKey, held.claimNonce);
  } catch (error) {
    await recordCycleFailure(ctx, config, error);
  }
  return false;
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
      const joined = await claimSlot({ ...updated, configGeneration: config.configGeneration + 1, incarnation: remote.incarnation ?? null,
        cursor: 0, hlc: null, leaseGrant: null, leaseValidUntilLocalMs: null, observedLease: null, lastSyncAt: null, lastSyncResult: null,
        presence: null, heldTickets: {} });
      await activate(ctx, joined, raw);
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
    } else {
      await release(config);
      const conn = await connection(config);
      try { await requeueHeldOrders(await orderRuntime(ctx, config, conn, false)); } catch { /* Best effort. */ }
      try { await conn.client.evictDevice(conn.slot); } catch { /* Best effort. */ }
    }
    const current = await readConfig(ctx); // Requeuing does not advance the cursor, but may update local state.
    if (current.raw !== raw) throw new SyncLocalRaceError();
    await activate(ctx, disabledConfig(config, null), raw);
    return success(ctx);
  });
}

export async function dismissMediarySyncNotice(accountId?: string): Promise<SyncActionResult> {
  return action(accountId, async ctx => {
    const { config, raw } = await readConfig(ctx);
    if (config?.evictionNotice) await compareAndSave(ctx, raw, { ...config, evictionNotice: null });
    return success(ctx);
  });
}

export async function evictMediarySyncDevice(input: { deviceId: string; accountId?: string }): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    const target = input.deviceId.trim();
    if (!target || target === config.deviceId) return failure("invalid_device", "请选择要移除的其他设备。");
    const conn = await connection(config);
    try {
      // Check the caller slot locally too, for legacy Workers.
      const presence = await conn.client.listDevices();
      if (presence.devices.some(d => d.slot === conn.slot && d.evictedAt != null)) throw new SyncDeviceEvictedError();
      const opaque = /^slot:([A-Za-z0-9_-]{43})$/.exec(target)?.[1];
      const targetSlot = opaque ?? await deriveDeviceSlot(conn.keys.kId, target);
      const slot = presence.devices.find(d => d.slot === targetSlot);
      const prior = deviceProfile((await syncRows(ctx)).find(row => row.coll === "device" && row.logicalKey === target));
      if (targetSlot === conn.slot || (!slot && !prior)) return failure("invalid_device", "未找到要移除的设备，请刷新设备列表。");
      const { serverTime } = await conn.client.evictDevice(targetSlot);
      // An unprofiled slot has no decryptable device ID yet. The worker's
      // tombstone still prevents it from ever authoring a profile or rejoining.
      if (!opaque) await writeDevice(ctx, config, { ...(prior ?? baseProfile({ deviceId: target,
        deviceLabel: "同步组设备", role: "follower", joinedAt: slot?.createdAt ?? serverTime })),
        evictedAt: slot?.evictedAt ?? serverTime, evictedBy: config.deviceId }, serverTime);
      return cycle(ctx);
    } catch (error) { return recordCycleFailure(ctx, config, error); }
  });
}

export async function cancelMediarySyncOrder(input: { key: string; accountId?: string }): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    if (!input.key.startsWith("acquire:")) return failure("invalid_order", "找不到该任务。");
    try {
      const runtime = await orderRuntime(ctx, config, await connection(config), false);
      if (!await cancelOrder(runtime, input.key)) return failure("order_not_queued", "只有尚未开始处理的任务可以取消。");
      return success(ctx);
    } catch (error) { return recordCycleFailure(ctx, config, error); }
  });
}

export async function reconcileMediarySyncOrdersNow(accountId?: string): Promise<SyncActionResult> {
  return action(accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    try {
      const conn = await connection(config);
      const active = await syncReplica(ctx, config, conn);
      if (await reconcileOrderTickets(await orderRuntime(ctx, active, conn))) await syncReplica(ctx, active, conn);
      return success(ctx);
    } catch (error) { return recordCycleFailure(ctx, config, error); }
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
    const joined = await claimSlot(config);
    await activate(ctx, joined, raw);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}
