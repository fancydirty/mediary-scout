import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import QRCode from "qrcode";
import {
  DEFAULT_ACCOUNT_ID, fetchWithPinnedAddress, hasOutboundHttpProxyEnv, resolveAndValidateEndpointUrl,
  validateEndpointUrlStatic, type ConnectedStorage, type WorkflowRepository,
} from "@media-track/workflow";
import {
  CINEMA_KEY, LINK_REQUEST_PREFIX, parseCinemaLink, readCinemaPolicy, casLeaseRecord, deriveEntityKey, openSyncRecord, classifyDevicePresence, type CinemaPolicy,
  advanceHlcLocal, base64UrlToBytes, bytesToBase64Url, canonicalJsonStringify, deriveDeviceSlot, deriveVaultKeys, deviceLogicalKey,
  CUE_QUERY_PREFIX, cueAnswerKey, cueQueryKey, parseCueQuery, readCueAnswer,
  formatMasterSyncKey, formatSyncPairingUri, generateMasterSyncKey, isTicketClaimLive, mergeSyncEnvelope,
  MediarySyncHttpClient, parseMasterSyncKeyOrUri, releaseLease, runSyncCycle, SyncDeviceEvictedError, SyncDeviceLimitError,
  SyncHttpError, SyncPaymentRequiredError, SyncVaultResetError, tryAcquireOrRenewLease, type DevicePayload, type DrivePayload, type LeaseGrant, type SyncEnvelope,
} from "@media-track/workflow/sync";
import { isDemoMode } from "../demo-mode";
import type {
  SyncActionResult, SyncDeviceRole, SyncDriveCredentialMode, SyncEvictionNotice, SyncLastCycleSummary, SyncPairingReveal, SyncStatusSnapshot,
} from "../sync-types";
import { DRIVE_MODES_KEY, credentialEpoch, credentialMode, drivePolicy, hasUsableCredential, isPortableDriveKey, objectValue, portableDriveKey, receiveDriveCredential, toDbProvider, type DriveModes } from "./drive-policy";
import { CONFIG_KEY, Projection } from "./projection";
import { cinemaRole, CINEMA_MANAGED_MESSAGE, type CinemaMembership } from "./access";
import { managedFor } from "./v2-access";
import { commitRuntimeRecord, RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";
import { baseProfile, buildRoster, deviceProfile, estimatedServerTime, localDeviceProfile, platformKind, type PresenceCache } from "./roster";
import {
  cancelOrder, localTicket, returnUnstartedOrder, QUARANTINED_ACQUISITION_MESSAGE, reconcileOrderTickets, renewHeldTicket, requeueHeldOrders,
  RetryUnstartedOrderError, routeOrder, ticketKeyFor, viewOrders,
  type AcquisitionOrder, type AcquisitionRefusal, type HeldTicket, type LocalAcquisitionResult, type OrderRuntime, type RemoteAcquisitionReceipt,
} from "./acquisition-router";

export const DEFAULT_MEDIARY_SYNC_URL = "https://sync.mediaryscout.app";
export const PATROL_LEASE_TTL_MS = 120_000;
const TICK_INTERVAL_MS = 15_000;
const LEASE_PURPOSE = "patrol";
const defaultUrl = () => process.env.MEDIARY_SYNC_URL?.trim() || DEFAULT_MEDIARY_SYNC_URL;
interface LocalConfig extends CinemaMembership {
  adoptSchedule?: boolean;
  lastLinks?: Record<string, string>;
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
const hostRequired = () => failure("host_required", CINEMA_MANAGED_MESSAGE);
const missingConsent = () => failure("drive_consent_required", "请刷新页面，为每个本机网盘确认登录方式。");
const changed = () => failure("cinema_changed", "影院设置有变化，请刷新后再操作。");
const isHost = (config: LocalConfig) => cinemaRole(config) === "host";
const isProcessor = (config: LocalConfig) => isHost(config) || cinemaRole(config) === "standby";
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
  const service = managedFor(repo);
  await service?.start();
  if (service?.managed) return { raw: null, config: null };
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

type SyncConnection = Awaited<ReturnType<typeof connection>>;
type Assignment = NonNullable<LocalConfig["cinema"]>;

// Encrypted like the existing per-title tickets. A CAS conflict is an
// observation, never permission to retry an operator's previous decision.
async function saveAssignment(ctx: AccountContext, config: LocalConfig, conn: SyncConnection, policy: CinemaPolicy) {
  if (!readCinemaPolicy({ logicalKey: CINEMA_KEY, deleted: false, payload: policy })) throw new SyncLocalRaceError();
  const expectedRev = config.cinema?.rev ?? 0;
  const previousHost = config.cinema?.hostId;
  const transferring = previousHost && previousHost !== policy.hostId;
  if (transferring && !config.incarnation) throw new SyncLocalRaceError();
  const reply = await casLeaseRecord({ ...conn, logicalKey: CINEMA_KEY, expectedRev, expectedIncarnation: config.incarnation,
    ...(transferring ? { handoff: { previousSlot: await deriveDeviceSlot(conn.keys.kId, previousHost),
      nextSlot: await deriveDeviceSlot(conn.keys.kId, policy.hostId), incarnation: config.incarnation! } } : {}),
    next: { payload: policy }, prevHlc: config.hlc,
    ...(config.presence ? { serverTimeHint: estimatedServerTime(config.presence) } : {}) });
  const current = reply.ok ? policy : readCinemaPolicy(reply.current?.envelope);
  if (!current) throw new SyncLocalRaceError();
  const rev = reply.ok ? reply.rev : reply.current!.rev;
  const next = await updateLiveConfig(ctx, config, latest => {
    if ((latest.cinema?.rev ?? 0) > rev) throw new SyncLocalRaceError();
    return { ...latest, cinema: { ...current, rev },
      ...(current.hostId === latest.deviceId && !isHost(latest) && latest.cinema
        ? { adoptSchedule: true, inheritedModelFrom: latest.cinema.hostId } : {}) };
  });
  return { accepted: reply.ok, config: next };
}

function assignmentPayload({ rev: _rev, ...policy }: Assignment): CinemaPolicy {
  return policy;
}

async function prepareCinema(ctx: AccountContext, config: LocalConfig, conn: SyncConnection) {
  if (!isHost(config)) return config;
  const runtime = await import("../workflow-runtime");
  const { cinema } = config;
  if (cinema && config.adoptSchedule) {
    await ctx.repo.setSetting(runtime.DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(cinema.times));
    return updateLiveConfig(ctx, config, latest => ({ ...latest, adoptSchedule: false }));
  }
  const times = await runtime.getDailySweepTimes(ctx.repo);
  if (cinema && cinema.times.join() === times.join()) return config;
  const policy: CinemaPolicy = cinema ? { ...assignmentPayload(cinema), times } : {
    v: 1, hostId: config.deviceId, standbyIds: [], times,
    completed: await runtime.initialCinemaSweepClaims(ctx.repo, times),
  };
  // Legacy groups may have several primary processors. Only the registered
  // vault owner can bootstrap administration, regardless of upgrade order.
  try {
    return (await saveAssignment(ctx, config, conn, policy)).config;
  } catch (error) {
    if (!cinema && error instanceof SyncHttpError && error.code === "not_vault_owner") {
      return updateLiveConfig(ctx, config, latest => ({ ...latest, role: "follower" }));
    }
    throw error;
  }
}

async function hostPresent(config: LocalConfig, conn: SyncConnection) {
  if (!config.cinema || !config.presence?.supported) return true;
  const slot = await deriveDeviceSlot(conn.keys.kId, config.cinema.hostId);
  const host = config.presence.devices.find(d => d.slot === slot);
  return !host || (host.evictedAt == null && classifyDevicePresence(host.lastSeenAt, estimatedServerTime(config.presence)) === "online");
}

async function executionProfile(ctx: AccountContext, config: LocalConfig, conn: SyncConnection) {
  const standby = cinemaRole(config) === "standby";
  return localDeviceProfile(ctx.repo, ctx.accountId, config, standby && !await hostPresent(config, conn));
}

async function canPatrol(ctx: AccountContext, config: LocalConfig, conn: SyncConnection) {
  if (isHost(config)) return true;
  if (cinemaRole(config) !== "standby" || await hostPresent(config, conn)) return false;
  const profile = await localDeviceProfile(ctx.repo, ctx.accountId, config, true);
  if (!profile.acquireTargets.length) return false;
  // A sweep covers the whole library. Do not consume a slot on behalf of
  // drives this standby cannot serve. Per-title orders can still run.
  const available = new Set(profile.acquireTargets.map(t => t.driveKey));
  const drives = await ctx.repo.listConnectedStorages(ctx.accountId);
  return drives.every(d => d.status !== "active" || available.has(portableDriveKey(d.provider, d.providerUid) ?? ""));
}

// Destructive controls must check for a transfer that happened while this
// device was asleep. Read the change log without publishing pending edits.
async function stillHost(config: LocalConfig) {
  if (!isHost(config)) return false;
  const latest = await pendingAssignment(config, await connection(config));
  return !latest || latest.hostId === config.deviceId;
}

async function pendingAssignment(config: LocalConfig, { client, keys }: SyncConnection): Promise<Assignment | null> {
  const ek = await deriveEntityKey(keys.kId, "lease", CINEMA_KEY);
  let cursor = config.cursor;
  for (;;) {
    const page = await client.changes(cursor);
    if (page.device === "evicted") throw new SyncDeviceEvictedError();
    if (config.incarnation && page.incarnation !== config.incarnation) throw new SyncVaultResetError(VAULT_RESET_MESSAGE);
    for (const row of page.changes) if (row.coll === "lease" && row.ek === ek) {
      const policy = readCinemaPolicy(await openSyncRecord(keys, row));
      if (!policy) throw new SyncLocalRaceError();
      if (row.rev > (config.cinema?.rev ?? 0)) return { ...policy, rev: row.rev };
    }
    if (!page.hasMore) return null;
    if (page.nextSeq <= cursor) throw new SyncLocalRaceError();
    cursor = page.nextSeq;
  }
}

async function reconcileChannels(ctx: AccountContext) {
  if (ctx.accountId === DEFAULT_ACCOUNT_ID && process.env.MEDIA_TRACK_REMOTE_ACCESS === "1") {
    try {
      await (await import("../remote-access")).remoteAccess()?.reconcile();
    } catch {
      // An unavailable optional tunnel must not block a handoff or recovery.
      console.warn("[remote-access] Could not reconcile the host's remote access");
    }
  }
  if (ctx.accountId === DEFAULT_ACCOUNT_ID && process.env.MEDIA_TRACK_TAILNET === "1") {
    try {
      await (await import("../tailnet-access")).tailnetAccess()?.reconcile();
    } catch {
      console.warn("[tailnet] Could not reconcile host role");
    }
  }
  const { reconcileCinemaChannels } = await import("../channel-supervisor");
  await reconcileCinemaChannels(ctx.accountId);
}

function needsRefresh(config: LocalConfig) {
  const age = Date.now() - Date.parse(config.lastSyncAt ?? "");
  return !config.lastSyncResult?.ok || !Number.isFinite(age) || age < 0 || age >= TICK_INTERVAL_MS;
}

async function syncReplica(ctx: AccountContext, config: LocalConfig, conn: SyncConnection) {
  const initialRole = cinemaRole(config);
  config = await prepareCinema(ctx, config, conn);
  await writeDevice(ctx, config, await executionProfile(ctx, config, conn), Date.now());
  const adapter = new RepositorySyncAdapter(ctx.repo, ctx.accountId, config.deviceId, {
    configGeneration: config.configGeneration, vaultId: config.vaultId,
    ...(isHost(config) ? { primaryMobileSettings: async (previousRuns: unknown, previousFeed?: unknown) => {
      const { loadPrimaryMobileSettings } = await import("./mobile-snapshots");
      return loadPrimaryMobileSettings(ctx.repo, ctx.accountId, previousRuns, Date.now(), previousFeed);
    } } : {}),
  });
  const result = await runSyncCycle({ ...conn, adapter }).catch(async (error: unknown) => {
    if (!(error instanceof SyncHttpError) || error.code !== "not_vault_owner") throw error;
    // A handoff overtook this upload. Pull the assignment once, then let
    // the adapter rebuild the batch with only the new role's edits.
    return runSyncCycle({ ...conn, adapter });
  });
  const at = new Date().toISOString();
  let updated = await updateLiveConfig(ctx, config, latest => ({ ...latest, lastSyncAt: at,
    presence: result.presence ? { supported: result.presence.supported, serverTime: result.presence.serverTime,
      fetchedAtMs: Date.now(), devices: [...result.presence.devices] } : latest.presence,
    lastSyncResult: { ok: true, pulled: result.pulled, pushed: result.pushed, skippedOversized: result.skippedOversized,
      remainingConflicts: result.remainingConflicts, at } }));
  if (updated.adoptSchedule) updated = await prepareCinema(ctx, updated, conn);
  if (isHost(updated) && updated.cinema?.standbyIds.length && updated.presence?.supported) {
    // The roster contains every live slot, including sleeping devices.
    // Only departures free an assignment. Never expire a standby by age.
    const members = new Set(updated.presence.devices.filter(d => d.evictedAt == null).map(d => d.slot));
    const slots = await Promise.all(updated.cinema.standbyIds.map(id => deriveDeviceSlot(conn.keys.kId, id)));
    const standbyIds = updated.cinema.standbyIds.filter((_, i) => members.has(slots[i]!));
    if (standbyIds.length !== slots.length) {
      updated = (await saveAssignment(ctx, updated, conn, { ...assignmentPayload(updated.cinema), standbyIds })).config;
    }
  }
  if (initialRole !== cinemaRole(updated)) {
    leaseChecks.delete(ctx.accountId);
    if (updated.leaseGrant && !isProcessor(updated)) {
      await release(updated);
      updated = await updateLiveConfig(ctx, updated, latest => ({ ...latest, leaseGrant: null,
        leaseValidUntilLocalMs: null, observedLease: null }));
    }
    await reconcileChannels(ctx);
  }
  return updated;
}

function disabledConfig(config: LocalConfig, notice: SyncEvictionNotice | null): LocalConfig {
  const { cinema: _assignment, adoptSchedule: _pending, inheritedModelFrom: _inherited, lastLinks: _links, ...rest } = config;
  return { ...rest, enabled: false, masterKeyBase64Url: "", vaultId: "", deviceId: "", configGeneration: config.configGeneration + 1,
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
  await reconcileChannels(ctx);
}

async function orderRuntime(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>, capabilities = true): Promise<OrderRuntime> {
  const roster = capabilities ? (await buildRoster({ keys: conn.keys, rows: await syncRows(ctx),
    self: await executionProfile(ctx, config, conn), presence: config.presence, patrolHolder: patrolHolder(config), selfOnline: true, cinema: config.cinema })).roster : [];
  if (roster.some(device => device.deviceId === config.deviceId && device.evictedAt != null)) throw new SyncDeviceEvictedError();
  return {
    ...ctx, deviceId: config.deviceId, deviceLabel: config.deviceLabel, roster, connection: conn,
    canFinishHeld: isProcessor(config),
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
    const managed = managedFor(ctx.repo);
    if (!config?.enabled && !managed?.attached) return config?.evictionNotice?.quarantined
      ? { status: "unsupported", message: QUARANTINED_ACQUISITION_MESSAGE } : input.runLocal();
    try {
      const order = await input.prepare();
      if (!order) return { status: "unsupported", message: "无法识别要处理的影片。" };
      const runtime = await import("../workflow-runtime");
      const workspace = await runtime.resolveQueueStorage(ctx.accountId, input.storageId, ctx.repo);
      const drive = (await ctx.repo.listConnectedStorages(ctx.accountId)).find(d => d.id === workspace.id);
      const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
      if (!driveKey) return { status: "unsupported", code: "drive_not_on_primary", message: "找不到这项任务对应的网盘，请在同步组中连接网盘后重试。" };
      if (managed?.attached) return await managed.route(driveKey, order, input.runLocal);
      if (!config) throw new SyncLocalRaceError();
      const conn = await connection(config);
      // Publish user_messages before offering a replacement to a remote worker.
      if ((order.op === "replace" && !order.automatic) ||
          (config.cinema && isProcessor(config) && needsRefresh(config))) config = await syncReplica(ctx, config, conn);
      return await routeOrder(await orderRuntime(ctx, config, conn), driveKey, order, input.runLocal);
    } catch (error) {
      if (!config || managed?.attached) return { status: "unsupported", message: "请先联网确认影院主机和通行证状态。" };
      const refused = await recordCycleFailure(ctx, config, error);
      return { status: "unsupported", message: isEvicted(error) ? QUARANTINED_ACQUISITION_MESSAGE : refused.message };
    }
  });
}

export async function isMediarySyncAcquisitionHeldByPeer(accountId: string, storageId: string | null, target: AcquisitionOrder["target"]): Promise<boolean> {
  const ctx = await context(accountId);
  const config = await configOf(ctx);
  const managed = managedFor(ctx.repo);
  if (managed?.attached) {
    if (!await managed.gate()) return true;
    const drive = (await ctx.repo.listConnectedStorages(accountId)).find(d => d.id === storageId);
    const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
    if (!driveKey || target.tmdbId < 1) return false;
    const key = ticketKeyFor(driveKey, target);
    const ticket = localTicket(await ctx.repo.getSyncStateRecord?.({ accountId, coll: "lease", logicalKey: key }) ?? undefined);
    return ticket?.state === "claimed" || ticket?.state === "queued";
  }
  if (!config?.enabled) return config?.evictionNotice?.quarantined === true;
  if (!isProcessor(config)) return true;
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
      acquireTargets: isProcessor(config) ? self.acquireTargets : [] },
      cinema: config.cinema, presence: config.presence, patrolHolder: patrolHolder(config) });
    group = view.group;
    orders = viewOrders(rows, view.roster, estimatedServerTime(config.presence));
  }
  const keyParts = enabled && config ? formatMasterSyncKey(base64UrlToBytes(config.masterKeyBase64Url)).split("-") : null;
  return { enabled, serverUrl: config?.serverUrl || defaultUrl(), defaultServerUrl: defaultUrl(), isCustomServerUrl: config?.customServerUrl ?? false,
    deviceId: config?.deviceId ?? "", deviceLabel: config?.deviceLabel ?? "", role: config?.enabled && !isHost(config) ? "follower" : "primary",
    cinemaRole: cinemaRole(config), ...(config?.enabled && config.cinema ? { cinema: {
      hostId: config.cinema.hostId, standbyIds: config.cinema.standbyIds, times: config.cinema.times, rev: config.cinema.rev,
    } } : {}),
    ...(!enabled && !managedFor(ctx.repo)?.managed ? { hasLocalLibrary: await hasLocalLibrary(ctx) } : {}),
    vaultId: enabled ? config?.vaultId ?? null : null,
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
  if (code === "assignment_changed") return changed();
  if (code === "not_vault_owner") return hostRequired();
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

async function action<T>(accountId: string | undefined, run: (ctx: AccountContext) => Promise<T>, allowManaged = false): Promise<T | Failure> {
  if (isDemoMode()) return failure("demo_mode", "演示模式不支持修改同步组。");
  try {
    const ctx = await context(accountId);
    return await serial(ctx.accountId, async () => {
      const service = managedFor(ctx.repo);
      await service?.start();
      if (service?.managed && !allowManaged) return failure("managed_cinema", "请使用影院账号管理设备。");
      return run(ctx);
    });
  } catch (error) { return reportError(error); }
}

function hasDriveConsent(drives: readonly ConnectedStorage[], modes?: DriveModes) {
  return drives.every(drive => {
    const key = portableDriveKey(drive.provider, drive.providerUid);
    if (!key) return true;
    const mode = modes && (Object.hasOwn(modes, drive.id) ? modes[drive.id] : modes[key]);
    return mode === "synced" || mode === "local_override";
  });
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
    const drives = await ctx.repo.listConnectedStorages(ctx.accountId);
    if (!hasDriveConsent(drives, driveModes)) throw new SyncLocalRaceError();
    for (const drive of drives) {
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

/** A device ID is generated for this attempt. If the local compare fails
 * after claiming it, return only that unused slot, never a previous one. */
async function joinCinema(ctx: AccountContext, config: LocalConfig, raw: string | null, driveModes: DriveModes = {}) {
  const joined = await claimSlot(config);
  try {
    await activate(ctx, joined, raw, driveModes);
  } catch (error) {
    if (error instanceof SyncLocalRaceError && joined.presence?.supported) {
      const conn = await connection(joined);
      await conn.client.evictDevice(conn.slot).catch(() => undefined);
    }
    throw error;
  }
}

export async function enableMediarySync(input?: {
  accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole; driveModes?: DriveModes;
}): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(input?.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (previous?.enabled) return alreadyEnabled();
    if (platformKind() === "mobile") return hostRequired();
    if (!hasDriveConsent(await ctx.repo.listConnectedStorages(ctx.accountId), input?.driveModes)) return missingConsent();
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: input?.serverUrl?.trim() || defaultUrl(),
      deviceLabel: input?.deviceLabel, role: "primary", previous });
    await validateServer(config.serverUrl);
    const reveal = await pairing(config);
    await joinCinema(ctx, config, raw, input?.driveModes);
    return { ok: true as const, status: await snapshot(ctx), reveal };
  });
}

async function hasLocalLibrary(ctx: AccountContext) {
  return (await ctx.repo.listTrackedSeasonStates({ accountId: ctx.accountId, connectedStorageId: null })).length > 0;
}

export async function pairMediarySync(input: {
  confirmMerge?: boolean;
  keyOrUri: string; accountId?: string; serverUrl?: string; deviceLabel?: string; role?: SyncDeviceRole; driveModes?: DriveModes;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const { raw, config: previous } = await readConfig(ctx);
    if (previous?.enabled) return alreadyEnabled();
    let key: ReturnType<typeof parseMasterSyncKeyOrUri>;
    try { key = parseMasterSyncKeyOrUri(input.keyOrUri); }
    catch { return failure("invalid_key", "无法识别这个邀请码或邀请链接，请重新复制或扫码。"); }
    const drives = await ctx.repo.listConnectedStorages(ctx.accountId);
    if ((drives.length || await hasLocalLibrary(ctx)) && !input.confirmMerge) {
      return failure("merge_required", "这台设备已有片库或网盘。请确认合并范围和每个网盘的登录方式。");
    }
    if (!hasDriveConsent(drives, input.driveModes)) return missingConsent();
    const config = await newConfig({ master: key.masterBytes, serverUrl: input.serverUrl?.trim() || key.serverUrl || defaultUrl(),
      deviceLabel: input.deviceLabel, role: "follower", previous });
    const { client } = await connection(config);
    const remote = await client.status();
    if (!remote.exists) return failure("vault_not_found", "未找到该邀请码对应的同步组，请确认创建它的设备已完成首次同步。");
    await joinCinema(ctx, { ...config, incarnation: remote.incarnation ?? null }, raw, input.driveModes);
    await reconcileChannels(ctx);
    return success(ctx);
  });
}

/** No group address or key is required to start. Collect only from the
 * installation's configured sync service, never a scanner-supplied URL. */
export const cinemaLinkServer = () => normalizeServer(defaultUrl());

export async function collectCinemaLink(id: string): Promise<string | null> {
  const response = await transport(cinemaLinkServer() + "/v1/links/collect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
  });
  if (!response.ok) throw new SyncNetworkError();
  const body = await response.json();
  return typeof body?.sealed === "string" ? body.sealed : null;
}

export async function revealMediarySyncPairing(accountId?: string): Promise<SyncActionResult<{ reveal: SyncPairingReveal }>> {
  return action(accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    if (!await stillHost(config)) return hostRequired();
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
  return config.enabled && isProcessor(config) && config.leaseGrant?.payload.holderDeviceId === config.deviceId &&
    deadline > Date.now() ? deadline : 0;
}

async function renew(ctx: AccountContext, config: LocalConfig, conn: Awaited<ReturnType<typeof connection>>): Promise<number> {
  const existingDeadline = patrolLeaseDeadline(config);
  if (!await canPatrol(ctx, config, conn)) return 0;
  if (existingDeadline - Date.now() > PATROL_LEASE_TTL_MS / 2) return existingDeadline;
  try {
    const client = new PatrolClient(config, conn.keys, conn.slot);
    const grant = await tryAcquireOrRenewLease({ ...conn, client, ttlMs: PATROL_LEASE_TTL_MS });
    const clock = client.leaseClock;
    // The former holder may commit a final slot between our preflight pull
    // and lease acquisition. Inspect the replica again after winning, before
    // exposing any new grant to the local scheduler.
    if (grant && !existingDeadline && grant.rev > 1 && config.cinema && await pendingAssignment(config, conn)) {
      const refreshed = await syncReplica(ctx, config, conn);
      if (!await canPatrol(ctx, refreshed, conn)) {
        await releaseLease(conn, grant);
        return 0;
      }
    }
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
  if (!isHost(config) || isDemoMode()) return false;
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
    let result: Awaited<ReturnType<typeof checkCueResources>> | null = null;
    if (query.driveKey !== undefined) {
      const matches = (await ctx.repo.listConnectedStorages(ctx.accountId)).filter(
        d => portableDriveKey(d.provider, d.providerUid) === query.driveKey,
      );
      const targetDrive = matches.find(d => d.status === "active") ?? matches[0];
      if (targetDrive) {
        result = await checkCueResources({
          ...ctx,
          target: query,
          storageId: targetDrive.id,
          allowProxyStreams: false,
          nativePlayback: true,
        });
      }
    } else {
      result = await checkCueResources({ ...ctx, target: query, allowProxyStreams: false, nativePlayback: true });
    }
    const { raw, config: live } = await readConfig(ctx);
    if (!raw || !sameGroup(live, config)) return changed;
    const matchedResult = result && "checkedAt" in result &&
      (query.driveKey === undefined ? result.driveKey === undefined : result.driveKey === query.driveKey)
      ? result
      : null;
    const wireReply = matchedResult
      ? {
          requestId: query.requestId,
          tmdbId: matchedResult.tmdbId,
          mediaType: matchedResult.mediaType,
          seasonNumber: matchedResult.seasonNumber,
          episodeNumber: matchedResult.episodeNumber,
          status: matchedResult.status,
          aired: matchedResult.aired,
          obtained: matchedResult.obtained,
          playable: matchedResult.playable,
          busy: matchedResult.busy,
          count: matchedResult.count,
          checkedAt: matchedResult.checkedAt,
          ...(query.driveKey !== undefined ? { driveKey: query.driveKey } : {}),
          ...(matchedResult.partial === true && matchedResult.status === "found" ? { partial: true as const } : {}),
        }
      : {
          requestId: query.requestId,
          tmdbId: query.tmdbId,
          mediaType: query.mediaType,
          seasonNumber: query.seasonNumber,
          ...(query.episodeNumber !== undefined ? { episodeNumber: query.episodeNumber } : {}),
          ...(query.driveKey !== undefined ? { driveKey: query.driveKey } : {}),
          error: result && !("checkedAt" in result) && result.status === "unknown_episode"
            ? "unknown_episode" as const
            : "unavailable" as const,
          checkedAt: Date.now(),
        };
    const clock = live.hlc && live.hlc > (prev?.hlc ?? "") ? live.hlc : prev?.hlc;
    await commitRuntimeRecord({ ...ctx, expectedConfig: raw, coll: "setting", prior, remoteRev: prior?.remoteRev ?? 0,
      acknowledged: false, envelope: { logicalKey, deviceId: config.deviceId, deleted: false,
        hlc: advanceHlcLocal(clock, Date.now(), config.deviceId), payload: { value: JSON.stringify(wireReply) } } });
    changed = true;
  }
  return changed;
}

/** A paired phone submits only the computer's public challenge. The host
 * issues the encrypted answer. Neither the phone nor relay sees a new key. */
async function answerLinkRequests(ctx: AccountContext, config: LocalConfig, conn: SyncConnection) {
  if (!isHost(config) || !config.incarnation || !config.presence?.supported) return;
  const rows = await syncRows(ctx);
  const active = config.presence.devices.filter(d => d.evictedAt == null);
  if (active.length >= 5) return;
  for (const row of rows) {
    if (row.coll !== "setting" || !row.logicalKey.startsWith(LINK_REQUEST_PREFIX)) continue;
    const { deviceId, deleted, payload } = JSON.parse(row.envelopeJson) as SyncEnvelope<{ hostId: string; qr: string }>;
    if (deleted || payload?.hostId !== config.deviceId || row.logicalKey !== LINK_REQUEST_PREFIX + deviceId ||
        config.lastLinks?.[deviceId] === row.localHash) continue;
    const phone = deviceProfile(rows.find(r => r.coll === "device" && r.logicalKey === deviceId));
    if (!phone || phone.platformKind !== "mobile" || phone.evictedAt != null) continue;
    const slot = await deriveDeviceSlot(conn.keys.kId, deviceId);
    if (!active.some(d => d.slot === slot && classifyDevicePresence(d.lastSeenAt, estimatedServerTime(config.presence)) === "online")) continue;
    const link = await parseCinemaLink(payload.qr, config.serverUrl, estimatedServerTime(config.presence));
    if (!link) continue;
    const { sealCinemaLink } = await import("./cinema-link");
    const secret = base64UrlToBytes(config.masterKeyBase64Url);
    try {
      const sealed = sealCinemaLink(link, secret);
      await conn.client.offerCinemaLink(link.id, sealed, link.expiresAt, config.incarnation);
    } catch (error) {
      if (isEvicted(error) || error instanceof SyncVaultResetError) throw error;
      // An old relay or an invalid public point must not delay ordinary sync.
      continue;
    } finally { secret.fill(0); }
    await updateLiveConfig(ctx, config, latest => ({ ...latest, lastLinks: { ...latest.lastLinks, [deviceId]: row.localHash } }));
  }
}

async function cycle(ctx: AccountContext, primaryOnly = false, replicaOnly = false): Promise<SyncActionResult> {
  const config = await configOf(ctx);
  if (!config?.enabled || (primaryOnly && !isHost(config))) return notEnabled();
  lastTick.set(ctx.accountId, Date.now());
  try {
    const conn = await connection(config);
    const active = await syncReplica(ctx, config, conn);
    if (replicaOnly) return success(ctx);
    if (isProcessor(active)) await renew(ctx, active, conn);
    const latest = (await configOf(ctx))!;
    await answerLinkRequests(ctx, latest, conn);
    const ordersChanged = await reconcileOrderTickets(await orderRuntime(ctx, latest, conn));
    // Pull first. A newly joined primary must not publish defaults over an existing group.
    const initializeMemory = isHost(latest) && !await ctx.repo.getAccountSetting(ctx.accountId, "cue:ws:v2_migrated");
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

export async function runMediarySyncNow(accountId?: string, options?: { primaryOnly?: boolean; replicaOnly?: boolean }): Promise<SyncActionResult> {
  return action(accountId, async ctx => {
    const managed = managedFor(ctx.repo);
    if (managed?.attached) {
      if (options?.primaryOnly && managed.role !== "host") return hostRequired();
      const result = await managed.action({ op: "sync" });
      if (result.access.view !== "cinema" || !result.online) return notEnabled();
      return success(ctx);
    }
    return cycle(ctx, options?.primaryOnly, options?.replicaOnly);
  }, true);
}

export async function runMediarySyncTickIfDue(): Promise<void> {
  if (isDemoMode()) return;
  if (tickInFlight) return tickInFlight;
  if (Date.now() - tickCheckedAt < TICK_INTERVAL_MS) return;
  tickCheckedAt = Date.now();
  const task = (async () => {
    const { repo } = await context(DEFAULT_ACCOUNT_ID);
    const service = managedFor(repo);
    await service?.start();
    if (service?.managed) {
      if (service.attached && service.role !== "standalone") await service.action({ op: "sync" });
      return;
    }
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

export interface CinemaSchedule {
  vaultId: string;
  deviceId: string;
  generation: number;
  times: readonly string[];
  completed: CinemaPolicy["completed"];
}

export async function getCinemaSchedule(): Promise<CinemaSchedule | null> {
  const ctx = await context(DEFAULT_ACCOUNT_ID);
  const managed = managedFor(ctx.repo);
  await managed?.start();
  if (managed?.attached) return managed.schedule(await (await import("../workflow-runtime")).getDailySweepTimes(ctx.repo));
  return serial(ctx.accountId, async () => {
    let config = await configOf(ctx);
    if (!config?.enabled || !patrolLeaseDeadline(config)) return null;
    const conn = await connection(config);
    config = await prepareCinema(ctx, config, conn);
    if (!config.cinema || !patrolLeaseDeadline(config)) return null;
    return { vaultId: config.vaultId, deviceId: config.deviceId, generation: config.configGeneration,
      times: config.cinema.times, completed: config.cinema.completed };
  });
}

export async function completeCinemaSchedule(schedule: CinemaSchedule, date: string, slots: string[]): Promise<boolean> {
  const ctx = await context(DEFAULT_ACCOUNT_ID);
  const managed = managedFor(ctx.repo);
  await managed?.start();
  if (managed?.attached) return managed.completeSchedule(schedule.generation, date, slots);
  return serial(ctx.accountId, async () => {
    let config = await configOf(ctx);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!config?.cinema || !patrolLeaseDeadline(config) || config.vaultId !== schedule.vaultId ||
          config.deviceId !== schedule.deviceId || config.configGeneration !== schedule.generation) return false;
      const prior = config.cinema.completed;
      if (prior && (prior.date > date || (prior.date === date && slots.every(t => prior.slots.includes(t))))) return true;
      const completed = { date, slots: [...new Set([...(prior?.date === date ? prior.slots : []), ...slots])].sort() };
      const saved = await saveAssignment(ctx, config, await connection(config), { ...assignmentPayload(config.cinema), completed });
      if (saved.accepted) return true;
      config = saved.config;
    }
    return false;
  });
}

type PatrolGate = { allowed: true; leaseDeadlineMs?: number } | { allowed: false; reason: "not_primary" };
export async function canCurrentDeviceRunScheduledPatrol(accountId = DEFAULT_ACCOUNT_ID): Promise<PatrolGate> {
  const ctx = await context(accountId);
  return serial(accountId, async () => {
    const config = await configOf(ctx);
    const managed = managedFor(ctx.repo);
    if (managed?.attached) {
      if (!await managed.gate()) return { allowed: false, reason: "not_primary" };
      const deadline = managed.writeDeadline;
      return deadline ? { allowed: true, leaseDeadlineMs: deadline } : { allowed: true };
    }
    if (!config?.enabled) return config?.evictionNotice?.quarantined ? { allowed: false, reason: "not_primary" } : { allowed: true };
    if (isProcessor(config)) {
      const recent = leaseChecks.get(accountId);
      const cachedDeadline = patrolLeaseDeadline(config);
      // Avoid hammering the lease endpoint on idle polls, but never cache
      // permission past the local deadline of the lease that authorized it.
      if (recent?.vaultId === config.vaultId && recent.configGeneration === config.configGeneration && Date.now() - recent.at < TICK_INTERVAL_MS) {
        if (recent.allowed && cachedDeadline) return { allowed: true, leaseDeadlineMs: cachedDeadline };
        if (!recent.allowed) return { allowed: false, reason: "not_primary" };
      }
      try {
        const conn = await connection(config);
        // The first tick after a sleep can be a manual request, before the
        // background pull. Never reacquire with an obsolete assignment.
        const active = config.cinema && !cachedDeadline && needsRefresh(config)
          ? await syncReplica(ctx, config, conn) : config;
        const leaseDeadlineMs = await renew(ctx, active, conn);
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
  const ctx = await context(accountId, repo);
  const config = await configOf(ctx);
  const service = managedFor(ctx.repo);
  if (service?.attached) return !await service.maySchedule();
  return !!config?.enabled && !isProcessor(config);
}

export async function isMediarySyncQuarantined(accountId?: string, repo?: WorkflowRepository): Promise<boolean> {
  const ctx = await context(accountId, repo);
  const config = await configOf(ctx);
  const service = managedFor(ctx.repo);
  if (service?.attached) return (await service.decision()).access.view === "locked";
  return !config?.enabled && config?.evictionNotice?.quarantined === true;
}

export async function isMediarySyncEnabled(accountId: string, repo?: WorkflowRepository): Promise<boolean> {
  const ctx = await context(accountId, repo);
  return !!(await configOf(ctx))?.enabled || managedFor(ctx.repo)?.attached === true;
}

/** Admit a reserved run, renewing its claim when the local deadline has expired. */
export function canStartMediarySyncWorkflowRun(accountId: string, workflowRunId: string): Promise<boolean> {
  return serial(accountId, () => canStartMediarySyncWorkflowRunUnderLock(accountId, workflowRunId));
}

/** Only for callers already holding this account's lock around queue admission. */
export async function canStartMediarySyncWorkflowRunUnderLock(accountId: string, workflowRunId: string): Promise<boolean> {
  const ctx = await context(accountId);
  let config = await configOf(ctx);
  const service = managedFor(ctx.repo);
  if (service?.attached) return service.gate(workflowRunId);
  if (!config?.enabled) return !config?.evictionNotice?.quarantined;
  try {
    const conn = await connection(config);
    if (config.cinema && needsRefresh(config)) config = await syncReplica(ctx, config, conn);
    const binding = Object.entries(config.heldTickets).find(([, held]) => held.workflowRunId === workflowRunId);
    if (!binding) return isHost(config);
    const [logicalKey, held] = binding;
    const eligible = isProcessor(config) && !held.retryAfterRefresh;
    if (eligible && held.localDeadlineMs > Date.now()) {
      const row = await ctx.repo.getSyncStateRecord?.({ accountId, coll: "lease", logicalKey });
      const ticket = localTicket(row ?? undefined);
      if (ticket?.state === "claimed" && ticket.holderDeviceId === config.deviceId && ticket.claimNonce === held.claimNonce) return true;
    }
    const runtime = await orderRuntime(ctx, config, conn);
    if (eligible && held.localDeadlineMs <= Date.now()) {
      const renewed = await renewHeldTicket(runtime, logicalKey, held);
      if (renewed && renewed.localDeadlineMs > Date.now()) return true;
    }
    await returnUnstartedOrder(runtime, logicalKey, held);
  } catch (error) {
    // Admission is called after the database changed queued to running. Its
    // caller retires the local run even on a network error. Keep a durable
    // return so the next sync can requeue the order instead of settling it.
    await updateLiveConfig(ctx, config, latest => {
      for (const held of Object.values(latest.heldTickets)) {
        if (held.workflowRunId === workflowRunId) held.retryAfterRefresh = true;
      }
      return latest;
    }).catch(() => undefined);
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

export type CinemaChange = { accountId?: string; revision: number } & (
  | { operation: "standby"; deviceId: string; enabled: boolean }
  | { operation: "transfer"; deviceId: string }
  | { operation: "recover"; keyOrUri: string }
);

export async function changeMediaryCinema(input: CinemaChange): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const initial = await configOf(ctx);
    if (!initial?.enabled) return notEnabled();
    if (platformKind() === "mobile" || (input.operation !== "recover" && !isHost(initial))) return hostRequired();
    if (!initial.cinema || initial.cinema.rev !== input.revision) return changed();
    const conn = await connection(initial);
    const config = await syncReplica(ctx, initial, conn);
    const policy = config.cinema;
    if (!policy || policy.rev !== input.revision) return changed();
    const next = assignmentPayload(policy);
    if (input.operation === "recover") {
      if (isHost(config) || await hostPresent(config, conn)) return failure("host_online", "主机仍在线，请在主机上移交影院。");
      let key: ReturnType<typeof parseMasterSyncKeyOrUri>;
      try { key = parseMasterSyncKeyOrUri(input.keyOrUri); }
      catch { return failure("invalid_key", "请输入创建影院时保存的恢复密钥。"); }
      if ((await deriveVaultKeys(key.masterBytes)).vaultId !== config.vaultId) return failure("invalid_key", "恢复密钥不匹配。");
      next.hostId = config.deviceId;
    } else {
      if (!isHost(config)) return hostRequired();
      const { group } = await snapshot(ctx);
      const target = group?.devices.find(d => !d.isSelf && d.deviceId === input.deviceId);
      const removing = input.operation === "standby" && !input.enabled;
      if (!removing && (!target?.registered || target.evicted || !target.supportsHandoff || target.platformKind === "mobile")) {
        return failure("invalid_device", "请选择已加入影院并更新到新版的电脑或容器。");
      }
      if (input.operation === "transfer") {
        if (target?.presence !== "online") return failure("device_offline", "请先打开要接手的设备。");
        const runtime = await import("../workflow-runtime");
        if ((await runtime.getPatrolStatus()).running || (await ctx.repo.listActiveWorkflowRuns(ctx.accountId)).length) {
          return failure("busy", "主机还在处理任务，请等任务结束再移交。");
        }
        next.hostId = input.deviceId;
      } else {
        const ids = policy.standbyIds.filter(id => id !== input.deviceId);
        next.standbyIds = input.enabled ? [...ids, input.deviceId] : ids;
      }
    }
    next.standbyIds = next.standbyIds.filter(id => id !== next.hostId);
    const saved = await saveAssignment(ctx, config, conn, next);
    if (!saved.accepted) return changed();
    if (next.hostId !== policy.hostId) {
      leaseChecks.delete(ctx.accountId);
      if (isHost(config)) {
        await release(config);
        await updateLiveConfig(ctx, saved.config, latest => ({ ...latest, leaseGrant: null,
          leaseValidUntilLocalMs: null, observedLease: null }));
      } else await prepareCinema(ctx, saved.config, conn);
      await reconcileChannels(ctx);
    }
    return success(ctx);
  });
}

export async function updateMediarySyncRole(input: {
  role?: SyncDeviceRole; deviceLabel?: string; serverUrl?: string; accountId?: string;
}): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const { config, raw } = await readConfig(ctx);
    if (!config?.enabled) return notEnabled();
    const serverUrl = input.serverUrl !== undefined ? normalizeServer(input.serverUrl.trim() || defaultUrl()) : config.serverUrl;
    const targetChanged = serverUrl !== config.serverUrl;
    if (input.role !== undefined && input.role !== (isHost(config) ? "primary" : "follower")) return hostRequired();
    if (targetChanged && !await stillHost(config)) return hostRequired();
    const deviceLabel = input.deviceLabel?.trim().slice(0, 80) || config.deviceLabel;
    if (targetChanged) {
      // Only identity and the user's label are portable. A new mailbox must
      // establish its own assignment, revision, cursor and execution grants.
      const updated = await newConfig({ master: base64UrlToBytes(config.masterKeyBase64Url), previous: config,
        role: "primary", deviceLabel, serverUrl });
      const { client } = await connection(updated);
      const remote = await client.status();
      const joined = await claimSlot({ ...updated, incarnation: remote.incarnation ?? null });
      await release(config);
      await activate(ctx, joined, raw);
    } else {
      await compareAndSave(ctx, raw, { ...config, deviceLabel });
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
    const { config, raw } = await readConfig(ctx);
    const prior = credentialMode(modes, drive.id, key);
    delete modes[drive.id]; // The portable key keeps the preference on local re-bind.
    const nextModes = JSON.stringify({ ...modes, [key]: input.credentialMode });
    if (config?.enabled && !isHost(config) && prior === "local_override" && input.credentialMode === "synced") {
      // A login used only on this device can have a higher local epoch. The
      // explicit return to shared login must consume the current group copy,
      // without waiting for a future rotation or exporting the local login.
      const expected = await ctx.repo.readSyncProjection?.(ctx.accountId);
      if (!expected) throw new SyncLocalRaceError();
      const projection = new Projection(ctx.accountId, expected);
      if (projection.settings.get(CONFIG_KEY) !== raw || projection.driveMode(key) !== "local_override") throw new SyncLocalRaceError();
      const stored = await ctx.repo.getSyncStateRecord?.({ accountId: ctx.accountId, coll: "drive", logicalKey: key });
      const record = stored?.remoteRev && stored.pushedHash === stored.localHash
        ? JSON.parse(stored.envelopeJson) as SyncEnvelope<DrivePayload> : null;
      const shared = record?.deleted === false && record.logicalKey === key ? record.payload : null;
      const login = shared && shared.providerUid === drive.providerUid && toDbProvider(shared.provider) === drive.provider
        ? receiveDriveCredential(toDbProvider(shared.provider)!, shared, undefined) : null;
      if (!login || !stored) return failure("login_unavailable", "主机还没有共享这个网盘的登录，已保留本机登录。");
      projection.settings.set(DRIVE_MODES_KEY, nextModes);
      const before = expected.connected_storages.find(d => d.id === drive.id);
      if (!before) throw new SyncLocalRaceError();
      const after = { ...before, payload: JSON.stringify(login.payload), status: "active", frozen_reason: null, frozen_at: null };
      if (!await ctx.repo.commitSyncProjection?.({ accountId: ctx.accountId, expected,
        changes: [...projection.changes(), { table: "connected_storages", before, after }],
        states: [{ ...stored, expectedLocalHash: stored.localHash }] })) throw new SyncLocalRaceError();
    } else {
      await ctx.repo.setAccountSetting(ctx.accountId, DRIVE_MODES_KEY, nextModes);
    }
    return success(ctx);
  });
}

export async function unlinkMediarySync(input?: { wipeRemoteVault?: boolean; accountId?: string }): Promise<SyncActionResult> {
  return action(input?.accountId, async ctx => {
    const { config, raw } = await readConfig(ctx);
    if (!config?.enabled) return notEnabled();
    if (input?.wipeRemoteVault) {
      if (!await stillHost(config)) return hostRequired();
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
    await reconcileChannels(ctx);
    return success(ctx);
  });
}

export async function dismissMediarySyncNotice(accountId?: string): Promise<SyncActionResult> {
  return action(accountId, async ctx => {
    const { config, raw } = await readConfig(ctx);
    if (config?.evictionNotice) {
      await compareAndSave(ctx, raw, { ...config, evictionNotice: null });
      await reconcileChannels(ctx);
    }
    return success(ctx);
  });
}

export async function evictMediarySyncDevice(input: { deviceId: string; accountId?: string }): Promise<SyncActionResult> {
  return action(input.accountId, async ctx => {
    const config = await configOf(ctx);
    if (!config?.enabled) return notEnabled();
    if (!await stillHost(config)) return hostRequired();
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
    if (!await stillHost(previous)) return hostRequired();
    const config = await newConfig({ master: generateMasterSyncKey(), serverUrl: previous.serverUrl, role: "primary", previous });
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
