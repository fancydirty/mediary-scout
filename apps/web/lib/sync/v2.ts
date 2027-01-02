import { resolveSettingsDriveId, settingsDriveId, settingsDriveLabel } from "../settings-drive";
import { CENTER_SETTING } from "../llm-vault";
import { publishSubtitlePreference } from "./subtitle-preference";
import { SubtitleActivity, verifySubtitlePoke } from "./subtitle-activity";
import { localHostEndpoints } from "./host-endpoints";
import { SubtitleSession } from "../subtitle-session";
import { askForSubtitles, confirmedImportReceipt, notifySubtitleActivity, SubtitleHostBroker, type SubtitleCommand } from "./subtitle-delegation";
import { hostname } from "node:os";
import { isIP } from "node:net";
import { statfs } from "node:fs/promises";
import { MediarySyncV2HostClient, readLocalSubtitleFile, resolveLocalSubtitlesRootDir, writeSyncedLocalSubtitleFile, type LocalSubtitle, type WorkflowRepository, type SyncProjection, type UpsertConnectedStorageInput } from "@media-track/workflow";
import {
  CopyCheckSender, type CopyCheckTarget, HOST_REMOTE_ENDPOINTS_SETTING_KEY, readHostEndpoints, type HostEndpoint, type HostEndpointKind, type HostEndpointSnapshot,
  type CinemaDataClient, type MediarySyncV2Client, SYNC_ERROR_CODES, SYNC_READ_PAGE_LIMIT, SyncCryptoError, SyncDeviceEvictedError, SyncHttpError, SyncPaymentRequiredError, SyncVaultResetError,
  base64UrlToBytes, canonicalJsonStringify, checkDeviceLease, classifyDevicePresence, deriveCinemaKeys, downloadSyncBlob, resolveSyncOrigin, runSyncCycle, sha256Hex,
  isClientUpgradeRequired as needsUpgrade,
  MAX_GROUP_DEVICES, type AccountDeletionIntent, type CinemaIntent, type CinemaAccount, type CinemaIdentity, type CinemaRoster, type CinemaSnapshot, type SubtitleResult, type SubtitleTarget, type Decision, type DeviceGrant,
  type LeaseClock, type LeasePublicKeys, type OtpChallenge, type Role, type VerifiedDeviceLease, type AcquireTicketPayload,
} from "@media-track/workflow/sync";
import { CINEMA_STARTED_KEY } from "../cinema-start";
import { CONFIG_KEY, Projection, wireHash } from "./projection";
import { consent, importLocal, originRow, preview, projectedTitleRows, sharedLoginWitnesses } from "./partition";
import { recoverLegacySubtitleFile, RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";
import { DRIVE_MODES_KEY, credentialMode, hasUsableCredential, isPortableDriveKey, objectValue, portableDriveKey, type DriveModes } from "./drive-policy";
import { CinemaError, decide, evidenceOf, permits, verifyEvidence, type AccessState, type Evidence } from "./v2-access";
import { passSnapshot, type AccountView, type ManagedAction, type ManagedReply, type ManagedSummary } from "./v2-actions";
import { erasePartition, openPartition, partitionDir } from "./v2-database";
import { createInstallationBox, installationProof, newKeyId, seal, unseal, type ProtectedKeys } from "./v2-protection";
import { changeMode, changeModes, pendingShareKeys, profileRepository, reconcileCloudDrives, reconcilePendingShares } from "./v2-profile";
import { acceptRequests, checkOrder, dispatchRequest, hostOrders, hostTicket, readHostTicket, WRITE_TTL, type HostTicket } from "./v2-host";
import { legacyBinding, retainLegacyLibrary } from "./legacy";
import { clearReceipt, keepReceipt, receiptStatus } from "./v2-deletion";
import { safeDeviceName } from "./device-summary";
import { readCinemaModel, viewerModelLabel } from "./access";
import { readModelStatus } from "../llm-providers";
import { buildRoster } from "./roster";
import { cancelOrder, viewOrders, routeOrder, type AcquisitionOrder, type LocalAcquisitionResult } from "./acquisition-router";

export const MOUNT_KEY = "sync:v2:mount";
type SubtitleFile = Pick<LocalSubtitle, "storageKey" | "sha256" | "sizeBytes">;
type Phase = "standalone" | "account" | "preview" | "preparing" | "mounted" | "purge_pending" | "removed";
// Only internal wakes and scheduled polls opt in. Explicit account actions
// still request a fresh assignment, including same-epoch standby changes.
type ServiceAction = ManagedAction | { op: "sync" | "check"; useSession: true };
type Member = CinemaIdentity & { role: DeviceGrant["role"]; ready: boolean; ownerSlot: string | null;
  vaultId: string; evidence: Evidence; secrets: string; ownerVerified?: boolean };
type Auth = {
  installation: ReturnType<typeof createInstallationBox>;
  preferredHostEndpoint?: HostEndpointKind;
  account?: CinemaAccount;
  observedAt?: number; localLibrary?: boolean; localDrives?: boolean; expiredAt?: number;
  awaitingDeletion?: boolean;
  otp?: { purpose: "login" | "switch_host" | "wipe_cinema" | "delete_account"; challenge: OtpChallenge };
  scope?: string; member?: Member; status?: AccessState["status"]; lastSuccessAt?: number;
  devices?: (CinemaRoster["devices"][number] & { displayName?: string })[];
  draining?: string; floor?: number; pendingHost?: CinemaSnapshot;
  pendingMerge?: { localHash: string; driveModes: DriveModes };
  pendingDriveModes?: DriveModes;
  hostPreview?: boolean;
};
interface Disk {
  phase: Phase; installId?: string; partition?: string; chunks?: number; revision?: string;
  remoteReleasePending?: boolean; removed?: boolean; hostRestorePending?: boolean;
}
interface Options {
  local: WorkflowRepository; profile: string; dataDir: string; connectionString?: string; keys: ProtectedKeys;
  surface: "desktop" | "nas"; audience: "sync" | "sync-test"; publicKeys: LeasePublicKeys;
  transport?: typeof fetch; clock: () => LeaseClock;
  afterDestroyKey?: () => void; invalidate?: () => void;
  invalidateCatalog?: (accountId: string) => void;
  onSubtitleChange?: () => void;
  execute?: (ticket: AcquireTicketPayload) => Promise<LocalAcquisitionResult>;
  onDecision?: (decision: Decision, partition: string, now: number) => void;
}

const expired = (err: unknown) => err instanceof SyncPaymentRequiredError || err instanceof SyncHttpError && err.status === 402;
const assignmentLost = (err: unknown) => err instanceof SyncHttpError &&
  (err.code === "assignment_changed" || err.code === "needs_host");
const vaultErased = (err: unknown) => err instanceof SyncVaultResetError ||
  err instanceof SyncHttpError && (err.code === "cinema_wiping" || err.code === "vault_reset");
const revoked = (err: unknown) => vaultErased(err) || err instanceof SyncDeviceEvictedError ||
  err instanceof SyncHttpError && err.code === "device_evicted";
class Offline extends Error { override name = "Offline"; }
const transient = (err: unknown) => err instanceof Offline ||
  err instanceof SyncHttpError && (err.status === 408 || err.status === 429 || err.status >= 500) ||
  err instanceof Error && ["AbortError", "TimeoutError"].includes(err.name);
const retryable = (err: unknown) =>
  err instanceof SyncLocalRaceError || (err instanceof CinemaError && err.code === "incomplete_snapshot");
const unavailable = () => new CinemaError("recheck", 403);
const changes = (phase: Phase) => phase === "mounted" || phase === "preparing" || phase === "purge_pending" || phase === "removed";
const DOCKER_CONTAINER_ID = /^[0-9a-f]{12}(?:[0-9a-f]{52})?$/i;
const PROGRESS_SYNC_COALESCE_MS = 100;
// A device session lasts up to 24h. Refresh hourly to keep the offline
// allowance near its full duration, and always recheck a lost/expired grant.
const DEVICE_REFRESH_INTERVAL_MS = 3_600_000;
const DEVICE_NAME_ENDPOINTS = new Set(["/v2/devices", "/v2/changes", "/v2/status"]);
const SYNC_BATCH_PATH = "/v2/records:batch";
const SYNC_DEFAULT_TIMEOUT_MS = 8_000;
const SYNC_DATA_TIMEOUT_MS = 25_000;
const SYNC_BLOB_TIMEOUT_MS = 60_000;

function requestPathname(target: RequestInfo | URL): string | null {
  try {
    const raw = typeof target === "string" || target instanceof URL ? target : target.url;
    return new URL(raw).pathname;
  } catch {
    return null;
  }
}

function syncRequestTimeoutMs(target: RequestInfo | URL): number {
  const pathname = requestPathname(target);
  if (!pathname) return SYNC_DEFAULT_TIMEOUT_MS;
  if (pathname.startsWith("/v2/blobs/") || pathname.startsWith("/v2/subtitle-inbox/")) return SYNC_BLOB_TIMEOUT_MS;
  if (
    pathname === "/v2/changes" ||
    pathname === SYNC_BATCH_PATH ||
    pathname.startsWith("/v2/records/") ||
    pathname === "/v2/requests" ||
    pathname === "/v2/push" ||
    pathname === "/v2/pull" ||
    pathname.startsWith("/v2/cinema/") ||
    pathname.startsWith("/v2/host/") ||
    pathname.startsWith("/v2/devices/")
  ) {
    return SYNC_DATA_TIMEOUT_MS;
  }
  return SYNC_DEFAULT_TIMEOUT_MS;
}

type PreparingTracker = {
  entered: boolean;
  onEntered: Promise<void>;
  markEntered: () => void;
};

function createPreparingTracker(): PreparingTracker {
  let resolveEntered!: () => void;
  const onEntered = new Promise<void>(resolve => { resolveEntered = resolve; });
  const tracker: PreparingTracker = {
    entered: false,
    onEntered,
    markEntered() {
      if (!tracker.entered) {
        tracker.entered = true;
        resolveEntered();
      }
    },
  };
  return tracker;
}

export function resolveLocalDeviceLabel(machine: string, surface: "desktop" | "nas"): string {
  const fallback = surface === "nas" ? "本机 NAS" : "这台电脑";
  const trimmed = machine.trim();
  if (!trimmed || isIP(trimmed) || trimmed.includes("@")) return fallback;
  const short = trimmed.split(".")[0]?.trim().slice(0, 48) ?? "";
  if (!short || short.toLowerCase() === "localhost") return fallback;
  if (surface === "nas" && (DOCKER_CONTAINER_ID.test(short) || DOCKER_CONTAINER_ID.test(trimmed))) return fallback;
  return short;
}

function preparingErrorCode(err: unknown): string {
  if (err instanceof CinemaError) return err.code;
  if (err instanceof SyncHttpError) {
    return SYNC_ERROR_CODES.find(code => code === err.code) ?? "sync_unavailable";
  }
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    if (err.name === "SyncHttpError") return SYNC_ERROR_CODES.find(code => code === err.code) ?? "sync_unavailable";
    if (err.name === "CinemaError" && /^[a-z_]{1,48}$/.test(err.code)) return err.code;
  }
  return "sync_unavailable";
}

function cinemaAssignmentKey(
  cinema: Pick<CinemaSnapshot, "accountId" | "incarnation" | "hostEpoch" | "ownerSlot" | "ready">,
) {
  return {
    accountId: cinema.accountId,
    incarnation: cinema.incarnation,
    hostEpoch: cinema.hostEpoch,
    ownerSlot: cinema.ownerSlot,
    ready: cinema.ready,
  };
}

/** A single local profile owns the active pointer. The SQL databases never
 * exchange accounts, sessions, run histories or raw chat tables. */
export class ManagedCinema {
  readonly repository: WorkflowRepository;
  private disk: Disk = { phase: "standalone" };
  private raw: string | null = null;
  private auth: Auth | undefined;
  private installKey: Buffer | undefined;
  private db: Awaited<ReturnType<typeof openPartition>> | undefined;
  private closing: Promise<void> | undefined;
  private lease: VerifiedDeviceLease | null = null;
  private online = false;
  private upgradeRequired = false;
  private ticket: HostTicket | null = null;
  private started: Promise<void> | undefined;
  private pending = Promise.resolve();
  private cycle: { task: Promise<ManagedReply>; tracker: PreparingTracker } | undefined;
  private currentTask: { task: Promise<ManagedReply>; tracker: PreparingTracker } | undefined;
  private activePreparing: { task: Promise<ManagedReply>; tracker: PreparingTracker } | undefined;
  private preparingActive = false;
  private preparingFailure: string | null = null;
  private cutoff: ReturnType<typeof setTimeout> | undefined;
  private progressWake: ReturnType<typeof setTimeout> | undefined;
  private readonly lifecycle = new AbortController();
  private bucket = new AbortController();
  private snapshotPublication = new AbortController();
  private activeWrites = 0;
  private activeCredentialRotations = 0;
  private pendingDriveCredentials = 0;
  private readonly activeWriteTasks = new Set<Promise<unknown>>();
  private destructiveInFlight = false;
  private syncProgress: ManagedSummary["syncProgress"];
  private joiningFrom: string | undefined;

  // The initial seat grant changes viewScope before the first page. Keep
  // the initiating view bound only for this serialized join, never a later one.
  async joinStatus(scope: string) {
    await this.start();
    if (scope === this.joiningFrom) return { syncProgress: this.syncProgress };
    return scope === this.viewScope() ? {} : null;
  }
  readonly subtitleSession = new SubtitleSession();
  private readonly subtitleBroker = new SubtitleHostBroker();
  private subtitleActive = false;
  private readonly subtitleWaiters: Array<{
    run: () => void;
    cancel: (err: unknown) => void;
    cleanup: () => void;
  }> = [];
  private pendingSubtitleServe = false;
  private observedSubtitleSeq = -1;
  private readonly subtitleActivity = new SubtitleActivity(() => this.estimatedServerNow(), direct => this.pullSubtitleRequests(direct));
  private supportsSubtitleDelegation = false;
  private readonly subtitleDownloads = new Map<string, Promise<Uint8Array>>();
  private readonly subtitlePathWrites = new Map<string, Promise<void>>();
  private readonly subtitleWrites = new Set<Promise<void>>();
  private readonly subtitleDrains = new Set<Promise<void>>();
  private counts: { pulled: number; pushed: number; remainingConflicts: number; skippedOversized: number } | undefined;
  get lastCycle() { return this.counts; }
  private lastView = "";
  private stopped = false;
  private revision = Date.now() * 1000;
  private playbackCache = new AbortController();
  get playbackCacheSignal() { return this.playbackCache.signal; }
  private accountChanges = 0;
  private subtitleRevision = 0;
  private hostEndpointRevision = 0;
  private intent: { proof: string; value: AccountDeletionIntent | CinemaIntent } | undefined;
  private legacy = false;
  private deletionPending = false;
  private clockSample: { serverTime: number; elapsed: number } | undefined;
  private controlTouched: { token: string; elapsed: number } | undefined;
  private controlTouchInFlight: Promise<void> | undefined;
  private readonly profile: string;
  private readonly copyChecks = new CopyCheckSender();
  private hostChecks?: import("./copy-checks").HostCopyChecks;
  private checkingCopies = false;

  constructor(private readonly options: Options) {
    this.profile = options.profile;
    this.repository = profileRepository(options.local, this);
  }

  private sampleServerTime(serverTime: number) {
    if (!Number.isSafeInteger(serverTime) || serverTime <= 0) return;
    const reading = this.options.clock();
    if (reading.trusted !== false && reading.includesSleep && Number.isSafeInteger(reading.elapsed)) {
      this.clockSample = { serverTime, elapsed: reading.elapsed };
    }
  }

  /** Unbiased server time estimate for request timestamps (separate from the
   * conservative lease-expiration floor in inspect().now, which intentionally
   * adds request RTT so offline leases expire earlier rather than later). */
  estimatedServerNow(): number {
    if (this.clockSample) {
      const reading = this.options.clock();
      if (reading.trusted !== false && reading.includesSleep && reading.elapsed >= this.clockSample.elapsed) {
        return this.clockSample.serverTime + (reading.elapsed - this.clockSample.elapsed);
      }
    }
    return this.inspect().now || this.options.clock().wall || Date.now();
  }

  get partitionId() { return this.disk.partition; }
  get directory() { return this.disk.partition && partitionDir(this.options, this.disk.partition); }
  get activeDirectory() { return this.disk.phase === "mounted" ? this.directory : undefined; }
  get signal() { return this.bucket.signal; }
  get playbackRevision() { return this.online ? this.revision : null; }
  get mediaScope() { return this.viewScope(); }
  get role(): Role { return changes(this.disk.phase) ? this.auth?.member?.role ?? "standalone" : "standalone"; }
  get epoch() { return this.auth?.member?.hostEpoch ?? 0; }
  /** The desktop server uses a new loopback port each launch. Retain just the
   * chosen type inside this installation's sealed session, never in Sync. */
  async rememberHostEndpoint(scope: string, kind: HostEndpointKind) {
    if (this.options.surface !== "desktop") return false;
    await this.start();
    return this.exclusive(async () => {
      const current = await this.hostEndpoints(scope);
      if (!current?.endpoints.some(e => e.kind === kind) || !this.auth) return false;
      if (this.auth.preferredHostEndpoint !== kind) {
        const prev = this.auth.preferredHostEndpoint;
        this.auth.preferredHostEndpoint = kind;
        try {
          await this.save();
        } catch (error) {
          if (prev === undefined) delete this.auth.preferredHostEndpoint;
          else this.auth.preferredHostEndpoint = prev;
          throw error;
        }
      }
      return true;
    });
  }

  /** Deliberately separate from summary, activity polling and account views. */
  async hostEndpoints(scope: string, requestLan?: string | null) {
    await this.start();
    const signal = this.signal, repo = this.db?.repo, member = this.auth?.member;
    const revision = this.hostEndpointRevision;
    const allowed = () => !signal.aborted && !this.stopped && !this.destructiveInFlight && !this.upgradeRequired && !this.auth?.draining &&
      scope === this.viewScope() && this.disk.phase === "mounted" && repo === this.db?.repo &&
      this.inspect().decision.access.view === "cinema" && this.auth?.status === "active" &&
      this.auth.devices?.some(d => d.role === "host" && d.slot === member?.ownerSlot);
    if (!repo || !member?.ready || !member.ownerSlot || !allowed()) return null;
    const self = member.role === "host";
    if (self !== (member.slot === member.ownerSlot)) return null;
    const row = !self && await repo.getSyncStateRecord?.({
      accountId: this.profile, coll: "setting", logicalKey: HOST_REMOTE_ENDPOINTS_SETTING_KEY,
    });
    let endpoints: HostEndpoint[];
    if (self) {
      endpoints = this.options.surface === "nas" ? await localHostEndpoints(requestLan) : [];
    } else {
      endpoints = readHostEndpoints(row && row.accountId === this.profile && row.logicalKey === HOST_REMOTE_ENDPOINTS_SETTING_KEY &&
        { ...row, envelope: objectValue(row.envelopeJson) }, member);
    }
    if (!allowed() || revision !== this.hostEndpointRevision) return null;
    const preferred = this.auth?.preferredHostEndpoint;
    return { endpoints, ...(preferred && { preferred }) };
  }

  hostEndpointsChanged() {
    if (this.role !== "host" || this.disk.phase !== "mounted" || this.auth?.draining) return;
    this.hostEndpointRevision++;
    this.cancelSnapshotPublication();
    this.wakeProgressSync(this.profile);
  }

  modelHost(accountId: string) {
    const member = this.auth?.member;
    if (this.stopped || this.disk.phase !== "mounted" || accountId !== this.profile || !member?.ready ||
        this.inspect().decision.access.view !== "cinema") return null;
    return { slot: member.ownerSlot, epoch: member.hostEpoch, device: member.slot };
  }
  get writeDeadline() {
    const { decision, now } = this.inspect();
    return this.ticket && decision.mayRunCinemaJobs ? Date.now() + this.ticket.expiresAt - now : undefined;
  }
  get publishedPatrolSchedule() {
    if (!this.ticket?.times || this.writeDeadline === undefined) return null;
    return { times: this.ticket.times, completed: this.ticket.completed };
  }
  get idleHost() {
    const member = this.auth?.member;
    if (!member || !this.auth?.devices || this.writeDeadline === undefined) return false;
    const now = this.estimatedServerNow();
    return !this.auth.devices.some(d => d.slot !== member.slot && classifyDevicePresence(d.lastSeenAt, now) === "online");
  }
  get attached() { return changes(this.disk.phase); }
  get managed() { return this.disk.phase !== "standalone"; }
  get preparingHost() { return this.disk.phase === "preparing" && this.role === "host" && this.auth?.status !== "needs-host"; }

  private bumpRevision() {
    this.playbackCache.abort();
    this.playbackCache = new AbortController();
    this.revision = Math.max(Date.now() * 1000, this.revision + 1);
  }

  private async runPreparing<T>(fn: () => Promise<T>): Promise<T> {
    this.preparingActive = true;
    this.preparingFailure = null;
    const owner = this.currentTask;
    if (owner) {
      this.activePreparing = owner;
      owner.tracker.markEntered();
    }
    this.bumpRevision();
    try {
      const result = await fn();
      this.preparingFailure = null;
      return result;
    } catch (err) {
      this.preparingFailure = preparingErrorCode(err);
      throw err;
    } finally {
      this.preparingActive = false;
      if (owner && this.activePreparing === owner) this.activePreparing = undefined;
      this.bumpRevision();
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.pending.then(fn);
    this.pending = task.then(() => {}, () => {});
    return task;
  }

  /** Coalesce a burst of checkpoints into the existing serial replica queue.
   * Once a check actually starts, a later save can schedule one trailing check. */
  wakeProgressSync(accountId: string) {
    const signal = this.signal;
    const current = () => !signal.aborted && !this.stopped && this.online && this.disk.phase === "mounted" &&
      !this.auth?.draining && this.inspect().decision.access.view === "cinema";
    if (accountId !== this.profile || this.progressWake || !current()) return;
    this.progressWake = setTimeout(() => {
      void this.exclusive(async () => {
        if (signal.aborted) return;
        this.progressWake = undefined;
        if (current()) await this.sync("check", true);
      }).catch(() => { /* The regular sync tick retries any pending revision. */ });
    }, PROGRESS_SYNC_COALESCE_MS);
    this.progressWake.unref?.();
  }

  async start() {
    if (this.stopped) throw unavailable();
    if (!this.started) {
      const task = this.restore();
      this.started = task;
      task.catch(() => {
        if (this.started === task) this.started = undefined;
      });
    }
    return this.started;
  }

  private async restore() {
    this.raw = await this.options.local.getAccountSetting(this.profile, MOUNT_KEY);
    this.deletionPending = !!await this.options.local.getAccountSetting(this.profile, "sync:v2:deletion");
    if (!this.raw) {
      this.legacy = !!await legacyBinding(this.options.local, this.profile);
      this.publish();
      return;
    }
    try { this.disk = JSON.parse(this.raw); }
    catch { throw unavailable(); }
    if (this.disk.phase === "purge_pending") { await this.finishPurge(); return; }
    if (this.disk.phase === "standalone" || this.disk.phase === "removed") {
      this.legacy = !!await legacyBinding(this.options.local, this.profile);
      this.publish();
      return;
    }
    const { installId, partition, phase, chunks } = this.disk;
    if (!installId || !chunks || !Number.isSafeInteger(chunks) || chunks > 32 ||
        !["account", "preview", "preparing", "mounted"].includes(phase)) throw unavailable();
    const box = (await Promise.all(Array.from({ length: chunks }, (_, i) =>
      this.options.local.getAccountSetting(this.profile, MOUNT_KEY + ":" + i)))).join("");
    if (wireHash(box) !== this.disk.revision) throw unavailable();
    const key = await this.options.keys("get", installId);
    this.auth = unseal(key, this.purpose(phase, partition), box);
    this.installKey = key;
    const m = this.auth!.member;
    if (m) {
      const claim = await verifyEvidence(m.evidence, this.options.publicKeys, this.options.audience);
      if (!claim || claim.device !== m.slot || claim.generation !== m.incarnation || claim.account !== m.accountId ||
          m.hostEpoch !== claim.epoch || m.role !== claim.role || (m.ownerSlot === m.slot) !== (m.role === "host")) {
        throw unavailable();
      }
      this.lease = claim;
      if (this.disk.hostRestorePending && this.role === "host" && this.disk.phase === "mounted") {
        await this.open();
        await this.keepHostWork(true, true);
        await this.purge();
        this.publish();
        return;
      }
      if (this.disk.phase === "mounted" && permits(this.inspect().decision)) await this.open();
    } else if (phase !== "account") throw unavailable();
    else if (partition) {
      // Interrupted between reserving a new namespace and recording the
      // first grant. Keep the installation proof for idempotent reentry.
      await this.options.keys("destroy", partition);
      await erasePartition(this.options, partition);
      await this.save({ phase: "account", installId });
    }
    this.publish();
  }

  private purpose(phase: Phase, partition?: string) {
    return JSON.stringify(["mediary-v2", this.profile, this.options.surface, this.options.audience, phase, partition]);
  }
  private async save(next: Disk = this.disk) {
    if (this.stopped) throw unavailable();
    const disk = { ...next };
    // account_settings(key,value) is a btree on both backends. Bound every
    // ciphertext entry and commit its pointer and all parts in a single CAS.
    let chunks: string[] = [];
    if (this.auth && this.installKey && !["standalone", "removed", "purge_pending"].includes(disk.phase)) {
      const box = seal(this.installKey, this.purpose(disk.phase, disk.partition), this.auth);
      chunks = box.match(/.{1,2000}/g)!;
      if (chunks.length > 32) throw new CinemaError("session_too_large");
      disk.chunks = chunks.length;
      disk.revision = wireHash(box);
    }
    const raw = JSON.stringify(disk);
    const entries = Array.from({ length: Math.max(chunks.length, this.disk.chunks ?? 0) },
      (_, i) => ({ key: MOUNT_KEY + ":" + i, value: chunks[i] ?? "" }));
    entries.push({ key: MOUNT_KEY, value: raw });
    if (disk.phase === "mounted" && this.disk.phase !== "mounted") entries.push({ key: CINEMA_STARTED_KEY, value: "1" });
    if (raw !== this.raw && !await this.options.local.compareAndSetAccountSettingsBatch?.(this.profile, MOUNT_KEY, this.raw, entries)) {
      this.invalidate();
      this.stopped = true;
      throw new CinemaError("local_changed");
    }
    this.disk = disk;
    this.raw = raw;
    if (!this.stopped) this.publish();
  }

  private async install() {
    if (this.auth) return;
    if (!Object.keys(this.options.publicKeys).length) throw new CinemaError("missing_lease_pins", 503);
    if (await legacyBinding(this.options.local, this.profile)) throw new CinemaError("legacy_library");
    const installId = newKeyId();
    const key = await this.options.keys("create", installId);
    try {
      this.auth = { installation: createInstallationBox(key) };
      this.installKey = key;
      await this.save({ phase: "account", installId });
    } catch (err) {
      if (this.disk.installId !== installId) {
        key.fill(0);
        this.auth = undefined;
        this.installKey = undefined;
        await this.options.keys("destroy", installId);
      }
      throw err;
    }
  }

  private async client(hostPreview = false, publication?: AbortSignal) {
    const { keys, clock, audience, publicKeys, transport, surface } = this.options;
    const lifecycle = this.lifecycle.signal;
    if (this.stopped || lifecycle.aborted || !this.auth || !this.disk.installId) throw unavailable();
    const key = await keys("get", this.disk.installId);
    try {
      if (!this.installKey?.equals(key)) throw unavailable();
      return new MediarySyncV2HostClient({
        surface, audience, publicKeys, clock, installation: await installationProof(key, this.auth.installation),
        timeFloor: () => Math.max(this.auth?.floor ?? 0, this.auth?.member?.evidence.anchor?.floor ?? 0),
        transport: async (target, init) => {
          if (this.stopped || lifecycle.aborted) throw new Offline();
          const timeout = AbortSignal.timeout(syncRequestTimeoutMs(target));
          let signal = init?.signal ? AbortSignal.any([init.signal, timeout, lifecycle]) : AbortSignal.any([timeout, lifecycle]);
          const headers = new Headers(init?.headers);
          const path = requestPathname(target);
          const batchWithPublication = Boolean(publication && path === SYNC_BATCH_PATH);
          if (batchWithPublication) signal = AbortSignal.any([signal, publication!]);
          if (init?.method === "POST" && path === "/v2/host/switch") headers.set("X-Mediary-Switch-Prepare", "1");
          if (init?.method === "GET" && path && DEVICE_NAME_ENDPOINTS.has(path)) {
            headers.set("X-Mediary-Device-Names", "1");
            if (hostPreview && path === "/v2/devices") headers.set("X-Mediary-Host-Preview", "1");
          }
          try {
            const call = (transport ?? fetch)(target, { ...init, headers, cache: "no-store", signal });
            return await new Promise<Response>((resolve, reject) => {
              if (lifecycle.aborted) {
                void call.catch(() => {});
                reject(new Offline());
                return;
              }
              const onClose = () => reject(new Offline());
              lifecycle.addEventListener("abort", onClose, { once: true });
              call.then(
                res => {
                  lifecycle.removeEventListener("abort", onClose);
                  resolve(res);
                },
                err => {
                  lifecycle.removeEventListener("abort", onClose);
                  reject(err);
                },
              );
            });
          }
          catch (err) {
            if (needsUpgrade(err)) throw err;
            if (batchWithPublication && publication?.aborted && !lifecycle.aborted) throw new SyncLocalRaceError();
            throw new Offline();
          }
        },
        ...(this.auth.scope ? { scope: this.auth.scope } : {}),
      });
    } finally { key.fill(0); }
  }
  private async open(create = false): Promise<WorkflowRepository> {
    if (this.closing) await this.closing;
    if (!this.db) {
      const id = this.partitionId;
      if (!id) throw unavailable();
      const key = await this.options.keys(create ? "create" : "get", id);
      try { this.db = await openPartition(this.options, id, key, create); }
      catch (err) { key.fill(0); throw err; }
    }
    return this.db.repo;
  }
  private async unmount() {
    const db = this.db;
    this.db = undefined;
    if (!db) return;
    const task = (this.closing ?? Promise.resolve()).then(() => db.close()).catch(() => {});
    this.closing = task;
    try { await task; }
    finally { if (this.closing === task) this.closing = undefined; }
  }
  private cancelSnapshotPublication() {
    this.snapshotPublication.abort();
    this.snapshotPublication = new AbortController();
  }
  private invalidate() {
    this.cancelSnapshotPublication();
    clearTimeout(this.progressWake);
    this.progressWake = undefined;
    this.bucket.abort();
    this.subtitleSession.clear();
    this.subtitleBroker.clear();
    this.subtitleActivity.clear();
    this.observedSubtitleSeq = -1;
    this.pendingSubtitleServe = false;
    while (this.subtitleWaiters.length) {
      const waiter = this.subtitleWaiters.shift()!;
      waiter.cleanup();
      waiter.cancel(new CinemaError("partition_changed", 403));
    }
    this.supportsSubtitleDelegation = false;
    this.subtitleDownloads.clear();
    this.subtitlePathWrites.clear();
    this.bucket = new AbortController();
    this.options.invalidate?.();
  }
  private inspect() {
    const auth = this.auth, member = auth?.member;
    const reading = this.options.clock();
    const active = this.disk.phase === "mounted";
    const control = auth?.account;
    const checking = member?.evidence;
    const preliminary = this.lease && checking?.anchor
      ? Math.max(checking.anchor.floor, this.lease.iat + reading.elapsed - checking.anchor.start) : 0;
    const holder = !!control?.sessionToken && (!control.sessionExpiresAt || control.sessionExpiresAt > (preliminary || reading.wall || Date.now()));
    const status = this.disk.phase === "removed" ? "removed" : this.disk.phase === "purge_pending" ? "wiping" :
      this.disk.phase === "preparing" ? "needs-host" : active ? auth?.status ?? "recheck" : "active";
    const hasTicket = this.ticket && member && this.ticket.expiresAt > preliminary &&
      this.ticket.holderDeviceId === member.slot && this.ticket.hostEpoch === member.hostEpoch;
    const input: AccessState = {
      surface: this.options.surface, account: holder, authority: holder ? "email" : member ? "device" : "none",
      role: this.role, status, online: this.online, epoch: member?.hostEpoch ?? 0, currentEpoch: this.lease?.epoch ?? 0,
      writeTicket: !!hasTicket && !auth?.draining && active,
    };
    const result = decide(input, this.lease, checking, reading);
    if (checking) {
      if (result.anchor) checking.anchor = result.anchor;
      else if (active && auth && auth.status === "active") {
        auth.floor = Math.max(auth.floor ?? 0, checking.anchor?.floor ?? 0);
        checking.anchor = null;
      }
    }
    return result;
  }

  private publish(): Decision {
    clearTimeout(this.cutoff);
    this.bumpRevision();
    const { decision, now } = this.inspect();
    if (this.stopped) return decision;
    const { access } = decision;
    const scope = this.attached ? this.partitionId ?? this.disk.phase : "local";
    const view = scope + "/" + (access.view === "locked" ? "locked" : this.role) + "/" + this.epoch;
    if (view !== this.lastView) {
      if (this.lastView) this.invalidate();
      this.lastView = view;
    }
    if (access.view === "cinema") {
      this.cutoff = setTimeout(() => this.publish(), Math.max(1, access.until - now));
      this.cutoff.unref?.();
    }
    if (access.view === "locked") {
      this.ticket = null;
      if (this.disk.phase === "mounted") void this.unmount().catch(() => {});
    }
    this.options.onDecision?.(decision, scope, now);
    return decision;
  }

  private async currentAccess() {
    await this.start();
    const result = this.inspect();
    if (result.decision.access.view === "locked" && this.db && this.disk.phase === "mounted") this.publish();
    return result;
  }
  async decision(): Promise<Decision> {
    return (await this.currentAccess()).decision;
  }
  async playbackPermit(online: boolean) {
    await this.start();
    if (online && this.disk.phase === "mounted") await this.exclusive(async () => {
      if (!this.online || this.inspect().decision.access.view !== "cinema") {
        await this.refresh();
        return;
      }
      try {
        const ctx = await this.context();
        const status = await ctx.client.status();
        if (!status.exists || status.incarnation !== ctx.grant.incarnation) throw new SyncVaultResetError();
      } catch (err) {
        await this.failure(err);
        if (this.auth?.member && !needsUpgrade(err) && !transient(err)) await this.refresh();
      }
    });
    const { decision, now } = this.inspect();
    return { decision, now, scope: this.attached ? this.partitionId ?? this.disk.phase : "local" };
  }
  async currentRepository() {
    const decision = await this.decision();
    if (!permits(decision)) throw unavailable();
    if (!this.attached || (decision.access.view === "solo" && decision.access.scope === "local")) return this.options.local;
    if (decision.access.view === "solo" && this.disk.phase === "mounted") return this.open();
    if (!this.db) throw unavailable();
    return this.db.repo;
  }
  private viewScope() {
    const member = this.auth?.member;
    return wireHash(JSON.stringify([this.profile, member || this.auth?.account ? this.disk.installId : null, this.disk.partition, member?.slot,
      member?.incarnation, member?.hostEpoch, this.auth?.account?.sessionToken])).slice(0, 32);
  }

  async summary(): Promise<ManagedSummary> {
    await this.start();
    const signal = this.signal;
    const scope = this.viewScope();
    const revision = this.revision;
    // Status, activity and sync replies share one read-only projection.
    // The optional label cannot block the shell or survive a role change.
    const cinema = (this.role === "viewer" || this.role === "standby") && this.modelHost(this.profile)
      ? await readModelStatus(readCinemaModel(this.profile, this.repository)) : null;
    const { decision, now: trustedNow, hostExpired } = await this.currentAccess();
    const { access } = decision;
    const auth = this.auth, m = auth?.member;
    const now = trustedNow || this.options.clock().wall || Date.now();
    const expired = hostExpired || access.view === "locked" && access.cause === "expired";
    const surface = this.options.surface;
    const localLabel = resolveLocalDeviceLabel(hostname(), surface);
    const holder = decision.mayRequestOwnDeletion && !!auth?.account?.rights.mayRequestOwnDeletion;
    const pass = passSnapshot(now, holder ? auth?.account : undefined, this.lease, expired ? auth?.expiredAt : undefined);
    const { passEnd, trialEndsAt } = pass;
    return { enabled: !!m && this.attached, role: this.role, phase: this.disk.phase, access,
      scope: this.viewScope(), revision: this.revision, surface, localLabel, legacy: this.legacy,
      ...(access.view === "cinema" ? { subtitleRevision: this.subtitleRevision, hostEndpointRevision: this.hostEndpointRevision } : {}),
      ...(cinema && !signal.aborted && revision === this.revision && scope === this.viewScope() && access.view === "cinema" &&
        { viewerModelLabel: viewerModelLabel(cinema) }),
      // The shell observes the lease clock on every tick. Only changes to
      // visible rows or their actions need a full settings read.
      detailsRevision: wireHash(JSON.stringify([this.accountChanges, this.disk.phase, holder, passEnd, trialEndsAt,
        auth?.devices?.map(d => [d.slot, d.kind, d.role, d.displayName, d.ownerVerified,
          classifyDevicePresence(d.lastSeenAt, now)])])).slice(0, 24),
      online: this.online, epoch: m?.hostEpoch ?? null, ...pass, hostExpired,
      ...(this.upgradeRequired && { upgradeRequired: true }),
      purgeAt: auth?.account?.purgeAt ?? (expired && passEnd && passEnd <= now ? passEnd + 180 * 86_400_000 : null),
      observedAt: auth?.observedAt ?? null, lastSuccessAt: auth?.lastSuccessAt ?? null,
      mayBill: decision.mayBill && !!auth?.account?.rights.mayBill, mayRequestOwnDeletion: holder,
      mayDispatch: decision.mayDispatch, mayRunCinemaJobs: decision.mayRunCinemaJobs,
      needsEmail: !holder && (!!auth?.account || !!m?.ownerVerified),
      hasCinema: !!m || !!auth?.account?.cinema, hasLocalLibrary: !!auth?.localLibrary, hasLocalDrives: !!auth?.localDrives,
      ...(this.syncProgress && { syncProgress: this.syncProgress }),
      draining: !!auth?.draining, deletionPending: this.deletionPending,
      ...(this.disk.phase === "preparing" && this.preparingActive ? { preparingActive: true } : {}),
      ...(this.disk.phase === "preparing" && !this.preparingActive && this.preparingFailure ? { preparingError: this.preparingFailure } : {}),
      ...(auth?.account && holder ? { accountState: expired ? "expired"
        : auth.account.accountState === "evicted" || auth.account.accountState === "wiping" ? auth.account.accountState
        : access.view === "cinema" ? "active" : auth.account.accountState } : {}),
      ...(this.disk.remoteReleasePending ? { remoteReleasePending: true } : {}),
      ...(auth?.devices && access.view !== "locked" ? { devices: auth.devices.map(d => {
        const displayName = safeDeviceName(d.displayName);
        return {
          slot: d.slot, kind: d.kind, role: d.role, self: d.slot === m?.slot, lastSeenAt: d.lastSeenAt,
          ...(holder && d.ownerVerified !== undefined ? { ownerVerified: d.ownerVerified } : {}),
          ...(displayName && { displayName }),
        };
      }) } : {}) };
  }

  private async projectDriveChoices(db: WorkflowRepository) {
    const [drives, saved, config] = await Promise.all([
      db.listConnectedStorages(this.profile),
      db.getAccountSetting(this.profile, DRIVE_MODES_KEY),
      db.getAccountSetting(this.profile, CONFIG_KEY),
    ]);
    const modes = objectValue(saved) as DriveModes;
    const pending = pendingShareKeys(config);
    return drives.map(d => {
      const key = portableDriveKey(d.provider, d.providerUid);
      return { storageId: settingsDriveId(d.id, d.providerUid), provider: d.provider, label: settingsDriveLabel(d.label, d.providerUid) || "",
        mode: credentialMode(modes, d.id, key), ...(key && pending.has(key) && { sharePending: true }) };
    });
  }

  private async touchControlSession() {
    if (this.controlTouchInFlight) return this.controlTouchInFlight;
    const auth = this.auth, control = auth?.account;
    if (!auth || !control?.sessionToken || !this.online || this.disk.phase === "purge_pending") return;
    const reading = this.options.clock();
    const now = this.inspect().now || reading.wall || Date.now();
    const expiresAt = control.sessionExpiresAt;
    if (!expiresAt || expiresAt <= now || expiresAt - now >= 29 * 86_400_000) return;
    if (this.controlTouched?.token === control.sessionToken &&
        reading.elapsed - this.controlTouched.elapsed < 12 * 3_600_000) return;
    const token = control.sessionToken;
    const task = (async () => {
      this.controlTouched = { token, elapsed: this.options.clock().elapsed };
      try {
        const refreshed = await (await this.client()).me(control);
        await this.exclusive(async () => {
          if (!this.stopped && this.disk.phase !== "purge_pending" &&
              this.auth === auth && auth.account?.sessionToken === token) {
            auth.account = refreshed;
            this.controlTouched = { token: refreshed.sessionToken || token, elapsed: this.options.clock().elapsed };
            await this.save();
            this.bumpRevision();
          }
        });
      } catch (err) {
        if (needsUpgrade(err)) {
          await this.exclusive(async () => {
            if (!this.stopped && this.disk.phase !== "purge_pending" &&
                this.auth === auth && auth.account?.sessionToken === token) {
              this.pauseForUpgrade();
            }
          });
          return;
        }
        if (err instanceof SyncHttpError && err.status === 401) {
          await this.exclusive(async () => {
            if (!this.stopped && this.disk.phase !== "purge_pending" &&
                this.auth === auth && auth.account?.sessionToken === token) {
              delete auth.account;
              await this.save();
              this.bumpRevision();
            }
          });
        }
      }
    })();
    this.controlTouchInFlight = task;
    try { await task; } finally { if (this.controlTouchInFlight === task) this.controlTouchInFlight = undefined; }
  }

  /** Account details are only projected for settings or an explicit action. */
  async accountView(reply?: ManagedReply): Promise<AccountView> {
    if (!reply) await this.touchControlSession();
    const { quick, ...state }: ManagedReply = reply ?? await this.summary();
    if (state.scope !== this.viewScope()) throw new CinemaError("partition_changed");
    const { account } = this.auth ?? {};
    const details: AccountView = { ...state, drives: [],
      ...(state.mayRequestOwnDeletion && account?.email ? { email: account.email } : {}) };
    const replaceHostPreview = !state.enabled && state.phase === "account" && !!state.hasCinema &&
      state.mayRequestOwnDeletion && (Boolean(reply?.hostPreview) || Boolean(this.auth?.hostPreview));
    if (state.surface === "desktop" && (state.phase === "account" || state.phase === "preview") &&
        state.hasCinema && state.accountState !== "needs_host" && !replaceHostPreview) {
      return details;
    }
    if (!state.enabled && state.hasCinema &&
        (state.surface === "nas" || state.accountState === "needs_host" || replaceHostPreview) &&
        this.options.local.readSyncLocalPresence) {
      const presence = await this.options.local.readSyncLocalPresence(this.profile);
      details.hasLocalLibrary = presence.localLibrary;
      details.hasLocalDrives = presence.localDrives;
      if (this.auth) {
        this.auth.localLibrary = presence.localLibrary;
        this.auth.localDrives = presence.localDrives;
      }
    }
    if (quick) {
      const { default: QRCode } = await import("qrcode");
      details.qr = { image: await QRCode.toDataURL(quick.ticket, { margin: 3, width: 256 }), expiresAt: quick.expiresAt };
    }
    if (state.phase === "preparing" && state.role === "host" && state.mayRequestOwnDeletion) {
      if (this.auth?.pendingMerge) details.mergePending = true;
      details.drives = await this.projectDriveChoices(this.options.local);
    } else if (replaceHostPreview) {
      details.drives = await this.projectDriveChoices(this.options.local);
    } else if (state.access.view !== "locked" && (state.enabled || state.mayRequestOwnDeletion || state.phase === "preview")) {
      const db = await this.currentRepository();
      details.drives = await this.projectDriveChoices(db);
      if (state.enabled && state.mayRequestOwnDeletion) {
        const rows = await db.listSyncStateRecords!(this.profile);
        details.orders = viewOrders(rows, buildRoster(state).roster, state.serverNow).map(o => ({ ...o, key: wireHash(o.key) }));
      }
    }
    if (state.scope !== this.viewScope()) throw new CinemaError("partition_changed");
    return details;
  }

  private async accept(grant: DeviceGrant, phase: Phase, ownerVerified?: boolean, initialDriveModes?: DriveModes) {
    // A lost switch and recovery response may leave a mounted viewer on
    // disk. Its next refresh must pass the same barrier as a direct switch.
    if (phase === "mounted" && grant.role === "host" && !grant.ready) phase = "preparing";
    const first = !this.partitionId;
    const previous = this.auth!.member;
    if (previous && (previous.accountId !== grant.accountId || previous.slot !== grant.slot ||
        previous.incarnation !== grant.incarnation || grant.hostEpoch < previous.hostEpoch)) throw unavailable();
    if (!first && !previous) throw unavailable();
    const verified = ownerVerified ?? previous?.ownerVerified ?? (grant.role === "host");
    const evidence = evidenceOf(grant, this.options.clock());
    const { accountId, slot, incarnation, hostEpoch, vaultId, ready, ownerSlot, role, masterKey, deviceSessionToken } = grant;
    const id = this.partitionId ?? newKeyId();
    if (first) {
      // Reserve the namespace before the first key/file creation. A crash
      // cannot strand a working copy outside the local recovery record.
      await this.save({ ...this.disk, phase: "account", partition: id });
    }
    let repo: WorkflowRepository;
    let secrets: string;
    try {
      repo = await this.open(first);
      const key = await this.options.keys("get", id);
      try { secrets = seal(key, JSON.stringify([accountId, incarnation, slot, hostEpoch]), { masterKey, deviceSessionToken }); }
      finally { key.fill(0); }
    } catch (err) {
      if (first) {
        await this.unmount().catch(() => {});
        await this.options.keys("destroy", id).catch(() => {});
        await erasePartition(this.options, id).catch(() => {});
        await this.save({ phase: "account", ...(this.disk.installId ? { installId: this.disk.installId } : {}) }).catch(() => {});
      }
      throw err;
    }
    this.lease = grant.verifiedLease;
    this.upgradeRequired = false;
    this.online = true;
    this.sampleServerTime(grant.serverTime);
    if (!previous || previous.hostEpoch !== hostEpoch || previous.role !== role) {
      this.ticket = null;
      delete this.auth!.preferredHostEndpoint;
      delete this.auth!.draining;
      if ((previous && previous.role !== role) || this.auth!.pendingHost) {
        // The switch CAS revokes both participants' control sessions.
        delete this.auth!.account;
        delete this.auth!.otp;
      }
    }
    this.auth!.member = { accountId, slot, incarnation, hostEpoch, vaultId, ready, ownerSlot, role, evidence, secrets, ownerVerified: verified };
    this.auth!.floor = Math.max(this.auth!.floor ?? 0, grant.serverTime);
    this.auth!.status = "active";
    delete this.auth!.expiredAt;
    delete this.auth!.pendingHost;
    delete this.auth!.hostPreview;
    const prior = objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY));
    if (prior.configGeneration !== hostEpoch) {
      // Keep a durable fence for local queue rows that could be recovered
      // after a second promotion of this same installation.
      for (const held of Object.values(objectValue(prior.heldTickets))) {
        const runId = objectValue(held).workflowRunId;
        if (typeof runId !== "string" || !runId) continue;
        await repo.upsertSyncStateRecord!({ accountId: this.profile, coll: "retired_run", logicalKey: runId,
          remoteRev: 0, localHash: runId, pushedHash: runId, envelopeJson: "{}", updatedAt: new Date(grant.serverTime).toISOString() });
      }
    }
    if (initialDriveModes) {
      await repo.setAccountSetting(this.profile, DRIVE_MODES_KEY, JSON.stringify(initialDriveModes));
      delete this.auth!.pendingDriveModes;
    }
    await repo.setAccountSetting(this.profile, CONFIG_KEY, JSON.stringify({ ...prior, enabled: true, managed: true,
      deviceId: slot, configGeneration: hostEpoch, role: role === "host" ? "primary" : "follower", vaultId, incarnation,
      cinema: { hostId: ownerSlot, standbyIds: [], rev: hostEpoch, times: [] },
      inheritedModelFrom: undefined,
      ...(prior.configGeneration !== hostEpoch ? { heldTickets: {} } : {}) }));
    await this.save({ ...this.disk, phase });
  }

  private async context(publication?: AbortSignal) {
    const m = this.auth?.member, verifiedLease = this.lease;
    const { decision } = this.inspect();
    if (!m || !verifiedLease || !this.db || !this.partitionId || !this.online || this.auth?.status !== "active" ||
        (this.disk.phase === "mounted" && decision.access.view !== "cinema")) throw unavailable();
    const key = await this.options.keys("get", this.partitionId);
    const aad = JSON.stringify([m.accountId, m.incarnation, m.slot, m.hostEpoch]);
    let secrets: { masterKey: string; deviceSessionToken: string };
    try { secrets = unseal(key, aad, m.secrets); } finally { key.fill(0); }
    const master = base64UrlToBytes(secrets.masterKey);
    const keys = await deriveCinemaKeys(master);
    master.fill(0);
    if (keys.vaultId !== m.vaultId || await sha256Hex(secrets.deviceSessionToken) !== verifiedLease.session) throw unavailable();
    const grant: DeviceGrant = { ...m, ...secrets, keys, verifiedLease, anchor: m.evidence.anchor,
      deviceId: m.slot, generation: m.incarnation, lease: m.evidence.signed, sessionEnd: verifiedLease.sessionEnd,
      ownerSlot: m.ownerSlot!, serverTime: verifiedLease.iat };
    const client = (await this.client(false, publication)).data(grant);
    return { grant, client, accountId: this.profile, repo: this.db.repo };
  }

  private async refresh() {
    const member = this.auth?.member;
    if (!member || !this.auth) throw unavailable();
    try {
      const result = await (await this.client()).refresh(member);
      if ("accountState" in result) {
        if (result.incarnation !== member.incarnation || result.hostEpoch < member.hostEpoch ||
            (result.role === "host") !== (result.ownerSlot === member.slot)) throw unavailable();
        this.upgradeRequired = false;
        this.online = true;
        this.ticket = null;
        this.sampleServerTime(result.serverTime);
        this.auth.floor = Math.max(this.auth.floor ?? 0, result.serverTime);
        if (result.role !== member.role || result.hostEpoch !== member.hostEpoch) {
          // An unsigned status can revoke a grant but can never promote us.
          this.auth.status = "needs-host";
          this.invalidate();
        } else if (this.auth.status !== "needs-host") {
          // Expiry alone would reopen a former host's working copy.
          this.auth.status = result.accountState === "expired" ? "expired" : "needs-host";
        }
        if (this.auth.status === "expired") {
          this.auth.expiredAt = result.passEnd ?? Math.min(this.lease?.passEnd ?? result.serverTime, result.serverTime);
          if (member.role === "host") await this.open();
        }
        await this.save();
        return false;
      }
      await this.accept(result, this.disk.phase);
      return true;
    } catch (err) {
      await this.failure(err);
      if (needsUpgrade(err)) return false;
      if (!transient(err) && !revoked(err) && !expired(err)) throw err;
      return false;
    }
  }

  // A protocol floor says nothing about membership. Keep the signed lease,
  // mount, cursor, pending writes and receipts intact. The normal tick retries
  // refresh, and the existing offline lease still bounds playback.
  private pauseForUpgrade() {
    if (this.upgradeRequired && !this.online) return;
    this.upgradeRequired = true;
    this.online = false;
    this.publish();
  }

  private async pauseForUpgradeIfCurrent(scope: string) {
    await this.exclusive(async () => {
      if (this.viewScope() === scope) this.pauseForUpgrade();
    });
  }

  private async failure(err: unknown, expectedScope?: string) {
    if (this.stopped || !this.auth?.member || this.disk.phase === "purge_pending" || this.disk.hostRestorePending || retryable(err)) return;
    if (expectedScope && this.viewScope() !== expectedScope) return;
    if (needsUpgrade(err)) return this.pauseForUpgrade();
    this.ticket = null;
    this.online = false;
    if (revoked(err)) {
      if (vaultErased(err) && this.role === "host" && this.disk.phase === "mounted") await this.keepHostWork(true);
      return this.purge(true);
    }
    // Only a fresh assignment can undo a confirmed loss of the current grant.
    if (assignmentLost(err)) this.auth.status = "needs-host";
    else if (this.auth.status !== "needs-host") {
      if (expired(err)) this.auth.status = "expired";
      else if (!transient(err) && this.auth.status !== "expired") this.auth.status = "recheck";
    }
    await this.save();
  }

  get acceptsSubtitleUploads() {
    return this.supportsSubtitleDelegation && this.inspect().decision.mayRunCinemaJobs;
  }

  get subtitleHost() {
    const m = this.auth?.member;
    return m?.ownerSlot && this.disk.phase === "mounted"
      ? { v: 1 as const, hostId: m.ownerSlot, hostEpoch: m.hostEpoch, incarnation: m.incarnation } : null;
  }

  async subtitleReceipt(requestId: string) {
    const signal = this.signal;
    return this.exclusive(async () => {
      if (this.stopped || !this.online || signal.aborted || this.disk.phase !== "mounted" ||
          (this.role !== "viewer" && this.role !== "standby") || this.inspect().decision.access.view !== "cinema") return null;
      const ctx = await this.context();
      const receipt = await confirmedImportReceipt(ctx, requestId);
      return !signal.aborted ? receipt : null;
    });
  }

  async openSubtitlePanel(accountId: string, target: SubtitleTarget) {
    const signal = this.signal;
    await this.exclusive(async () => {
      if (accountId !== this.profile || signal.aborted || !this.online || this.stopped || this.auth?.draining ||
          this.disk.phase !== "mounted" || this.inspect().decision.access.view !== "cinema") return;
      if (this.role === "host") {
        this.subtitleActivity.arm(this.estimatedServerNow());
        return;
      }
      await notifySubtitleActivity(await this.context(), target, this.estimatedServerNow(), signal,
        () => this.replica(true).then(() => undefined));
    });
  }

  requestSubtitle(accountId: string, command: SubtitleCommand, signal: AbortSignal): Promise<SubtitleResult> {
    const MAX_PENDING_SUBTITLE_WAITERS = 4;
    const origin = this.signal;
    const combined = AbortSignal.any([origin, signal]);
    if (combined.aborted) {
      return Promise.reject(combined.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    }
    if (this.subtitleActive && this.subtitleWaiters.length >= MAX_PENDING_SUBTITLE_WAITERS) {
      return Promise.reject(new CinemaError("busy", 503));
    }
    const scope = this.mediaScope;
    const current = () => !origin.aborted && !this.stopped && this.mediaScope === scope && accountId === this.profile &&
      this.disk.phase === "mounted" && (this.role === "viewer" || this.role === "standby") &&
      this.inspect().decision.access.view === "cinema";
    const startRequest = () => askForSubtitles({
      signal: combined, now: () => this.estimatedServerNow(),
      step: run => this.exclusive(async () => {
        if (!current()) throw new CinemaError("partition_changed", 403);
        if (!this.online) throw new CinemaError("offline", 503);
        try {
          const ctx = await this.context();
          const result = await run(ctx, async () => {
            await this.replica();
            if (!current()) throw new CinemaError("partition_changed", 403);
            const host = this.auth?.devices?.find(d => d.slot === ctx.grant.ownerSlot && d.role === "host");
            if (classifyDevicePresence(host?.lastSeenAt, this.estimatedServerNow()) !== "online") throw new CinemaError("offline", 503);
          });
          if (!current()) throw new CinemaError("partition_changed", 403);
          return result;
        } catch (error) {
          if (needsUpgrade(error)) {
            await this.failure(error, scope);
            throw error;
          }
          if (revoked(error) || expired(error) || error instanceof SyncHttpError &&
              (error.status === 401 || error.code === "assignment_changed" || error.code === "needs_host")) {
            await this.failure(error, scope);
            throw new CinemaError("partition_changed", 403);
          }
          if (error instanceof Offline || error instanceof SyncHttpError &&
              (error.status === 408 || error.status >= 500 && error.status !== 507)) {
            await this.failure(error, scope);
            throw new CinemaError("offline", 503);
          }
          throw error;
        }
      }),
    }, command);

    const runAndDrain = (resolve: (value: SubtitleResult) => void, reject: (reason?: unknown) => void) => {
      this.subtitleActive = true;
      startRequest().then(resolve, reject).finally(() => {
        const next = this.subtitleWaiters.shift();
        if (next) {
          next.cleanup();
          next.run();
        } else {
          this.subtitleActive = false;
        }
      });
    };

    if (!this.subtitleActive) {
      return new Promise<SubtitleResult>((resolve, reject) => runAndDrain(resolve, reject));
    }
    return new Promise<SubtitleResult>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.subtitleWaiters.indexOf(waiter);
        if (idx !== -1) this.subtitleWaiters.splice(idx, 1);
        cleanup();
        reject(combined.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };
      const cleanup = () => combined.removeEventListener("abort", onAbort);
      const waiter = {
        run: () => runAndDrain(resolve, reject),
        cancel: reject,
        cleanup,
      };
      this.subtitleWaiters.push(waiter);
      combined.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async renewHostAndServeSubtitles(ctx: Awaited<ReturnType<ManagedCinema["context"]>>, announceOnly = false) {
    // The immediately preceding /changes already checked the session and
    // epoch. Keep the current ticket until half spent. Renewal still obtains
    // live capabilities and server time and uses the original fenced CAS.
    const { decision, now } = this.inspect();
    const serverNow = Math.max(now, this.auth?.observedAt ?? 0);
    if (!decision.mayRunCinemaJobs || !this.ticket || this.ticket.expiresAt - serverNow <= WRITE_TTL / 2) {
      this.ticket = await hostTicket(ctx, undefined, status => {
        this.supportsSubtitleDelegation = status.subtitleVersion === 1;
      });
    }
    if (!this.ticket || !this.supportsSubtitleDelegation) return;
    const signal = this.signal;
    try {
      await this.subtitleBroker.serve({ ...ctx, profile: this.repository, signal,
        now: () => this.estimatedServerNow(),
        authorized: () => !signal.aborted && !this.stopped && !this.auth?.draining &&
          this.epoch === ctx.grant.hostEpoch && this.inspect().decision.mayRunCinemaJobs,
        peers: () => this.auth?.devices?.filter(d => d.role !== "host" && d.kind !== "tv").map(d => d.slot) ?? [],
        replicate: async () => { await this.replica(); },
      }, true);
    } catch (error) {
      // A superseded request cannot lock the entire cinema or poison patrol.
      if (error instanceof SyncHttpError && (error.code === "conflict" || error.code === "forbidden" ||
          error.status === 429 || error.status === 507) || error instanceof CinemaError && error.code === "subtitle_conflict") return;
      throw error;
    }
    if (!announceOnly) this.pendingSubtitleServe = true;
  }

  private subtitleViewers() {
    return this.auth?.devices?.filter(d => d.role !== "host" && d.kind !== "tv").map(d => d.slot) ?? [];
  }

  async receiveSubtitlePoke(proof: unknown) {
    const signal = this.signal, host = this.subtitleHost;
    if (!host || !this.ticket?.subtitlePokeOrigins || !this.inspect().decision.mayRunCinemaJobs ||
        this.stopped || this.auth?.draining || this.role !== "host") return false;
    const { grant } = await this.context();
    const id = await verifySubtitlePoke(grant.keys, host, this.subtitleViewers(), proof, this.estimatedServerNow());
    if (!id || signal.aborted || this.stopped || this.epoch !== host.hostEpoch || !this.inspect().decision.mayRunCinemaJobs) return false;
    this.subtitleActivity.poke(id);
    return true;
  }

  // Do not run patrol, renew credentials or rebuild snapshots on a fast
  // tick. Pull only when needed and leave slow provider I/O outside the lock.
  private async pullSubtitleRequests(direct: boolean) {
    const signal = this.signal;
    const result = await this.exclusive(async () => {
      if (this.stopped || signal.aborted || this.auth?.draining || !this.supportsSubtitleDelegation ||
          !this.ticket || !this.inspect().decision.mayRunCinemaJobs) return null;
      const scope = this.mediaScope;
      try {
        let nextSeq: number | undefined;
        if (!direct) {
          const { repo, accountId, client, grant } = await this.context();
          const status = await client.status();
          if (status.incarnation !== grant.incarnation) throw unavailable();
          const cursor = Number(objectValue(await repo.getAccountSetting(accountId, CONFIG_KEY)).cursor ?? 0);
          // A regular check (e.g. a playback checkpoint) may have already
          // advanced this cursor without running the subtitle broker.
          if (status.nextSeq <= cursor) {
            if (status.nextSeq === this.observedSubtitleSeq) return null;
            nextSeq = status.nextSeq;
            return { nextSeq };
          }
        }
        await this.replica(true);
        return !signal.aborted && this.mediaScope === scope ? { nextSeq } : null;
      } catch (error) {
        if (!transient(error)) await this.failure(error, scope);
        return null;
      }
    });
    if (result) {
      void this.drainHostSubtitles()
        .then(() => {
          if (result.nextSeq !== undefined && result.nextSeq > this.observedSubtitleSeq) {
            this.observedSubtitleSeq = result.nextSeq;
          }
        })
        .catch(() => { /* Keep observedSubtitleSeq unchanged so the next 1.5s tick retries. */ });
    }
  }

  private async drainHostSubtitles(): Promise<void> {
    const task = this.runDrainHostSubtitles();
    this.subtitleDrains.add(task);
    try {
      await task;
    } finally {
      this.subtitleDrains.delete(task);
    }
  }

  private async runDrainHostSubtitles(): Promise<void> {
    const signal = this.signal;
    if (signal.aborted || this.stopped || this.disk.phase !== "mounted" || this.auth?.draining) return;
    const hostEpoch = this.epoch;
    if (hostEpoch === null || !this.supportsSubtitleDelegation || !this.ticket) return;
    const buildRuntime = async () => {
      const ctx = await this.context();
      return {
        ...ctx,
        profile: this.repository,
        signal,
        now: () => this.estimatedServerNow(),
        authorized: () => !signal.aborted && !this.stopped && !this.auth?.draining &&
          this.epoch === hostEpoch && this.inspect().decision.mayRunCinemaJobs,
        ticketValid: () => this.ticket !== null && this.supportsSubtitleDelegation,
        peers: () => this.subtitleViewers(),
        activate: (openedAt: number) => this.subtitleActivity.arm(openedAt),
        replicate: async (pullOnly = false) => { await this.replica(pullOnly); },
      };
    };
    const initial = await this.exclusive(async () => {
      if (signal.aborted || this.stopped || this.disk.phase !== "mounted" || this.auth?.draining ||
          this.epoch !== hostEpoch || !this.supportsSubtitleDelegation || !this.ticket ||
          !this.inspect().decision.mayRunCinemaJobs) return null;
      return buildRuntime();
    });
    if (!initial) return;
    try {
      await this.subtitleBroker.serve({
        ...initial,
        withLock: fn => this.exclusive(async () => {
          if (signal.aborted || this.stopped || this.disk.phase !== "mounted" || this.auth?.draining ||
              this.epoch !== hostEpoch || !this.supportsSubtitleDelegation || !this.ticket ||
              !this.inspect().decision.mayRunCinemaJobs) throw new CinemaError("partition_changed", 403);
          const fresh = await buildRuntime();
          return fn(fresh);
        }),
      }, false);
    } catch (error) {
      if (error instanceof SyncHttpError && (error.code === "conflict" || error.code === "forbidden" ||
          error.status === 429 || error.status === 507) ||
          error instanceof CinemaError && (error.code === "subtitle_conflict" || error.code === "partition_changed")) return;
      throw error;
    }
  }

  async preferSubtitle(file: LocalSubtitle, enabled: boolean, signal: AbortSignal) {
    const current = this.signal;
    if (this.role !== "host") {
      const { mediaType, tmdbId, seasonNumber, episodeCode, sha256 } = file;
      const reply = await this.requestSubtitle(file.accountId, { op: "prefer", mediaType, tmdbId,
        seasonNumber, episodeCode, sha256, enabled }, signal);
      if (reply.status === "error") throw new CinemaError(reply.code);
      return reply.status === "published" && reply.hashes[0] === sha256;
    }
    return this.exclusive(async () => {
      const allowed = () => !signal.aborted && !current.aborted && this.profile === file.accountId &&
        this.online && !this.auth?.draining && this.inspect().decision.mayRunCinemaJobs;
      if (!allowed()) throw new CinemaError("unavailable");
      await this.replica();
      if (!allowed()) throw new CinemaError("partition_changed", 403);
      const ok = await publishSubtitlePreference(await this.context(), file, file.sha256, enabled, this.estimatedServerNow(), allowed);
      if (ok) await this.replica(true);
      return ok && allowed();
    });
  }

  async ensureLocalSubtitleFile(file: SubtitleFile): Promise<Uint8Array | null> {
    if (!this.activeDirectory || !permits(this.inspect().decision)) return null;
    try {
      return await this.materializeSubtitle(file);
    } catch (err) {
      if ((err instanceof SyncHttpError && err.status === 404) || err instanceof SyncCryptoError) return null;
      throw err;
    }
  }

  private async materializeSubtitle({ storageKey, sha256, sizeBytes }: SubtitleFile,
    host?: Awaited<ReturnType<ManagedCinema["context"]>>) {
    const { partitionId, signal, directory } = this;
    const expectedScope = this.viewScope();
    const current = () => !signal.aborted && !this.stopped && this.partitionId === partitionId &&
      (host ? this.preparingHost && this.db?.repo === host.repo : !!this.activeDirectory && permits(this.inspect().decision));
    if (!directory || !current()) return null;
    const rootDir = resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: directory });
    const writePartitionFile = async (bytes: Uint8Array) => {
      const writeKey = `${partitionId}:${storageKey}:${sha256}`;
      let write = this.subtitlePathWrites.get(writeKey);
      if (!write) {
        const task = writeSyncedLocalSubtitleFile({ rootDir, storageKey, sha256, bytes });
        this.subtitleWrites.add(task);
        write = task.finally(() => {
          this.subtitleWrites.delete(task);
          if (this.subtitlePathWrites.get(writeKey) === write) this.subtitlePathWrites.delete(writeKey);
        });
        this.subtitlePathWrites.set(writeKey, write);
      }
      await write;
    };
    const local = await readLocalSubtitleFile({ rootDir, storageKey });
    if (local && await sha256Hex(local) === sha256) return local.length === sizeBytes && current() ? local : null;
    const recovered = await recoverLegacySubtitleFile({
      rootDir, storageKey, sha256, sizeBytes, isCurrent: current, write: writePartitionFile,
    });
    if (recovered) return current() ? recovered : null;
    if (!current() || (!host && this.inspect().decision.access.view !== "cinema")) return null;
    // Identical content may belong to several different per-title paths.
    const key = partitionId + ":" + sha256;
    let download = this.subtitleDownloads.get(key);
    if (!download) {
      download = (async () => {
        const ctx = host ?? await this.context();
        if (!current()) throw unavailable();
        try {
          return await downloadSyncBlob({ client: ctx.client, keys: ctx.grant.keys, sha256 });
        } catch (err) {
          if (!host && !signal.aborted && !this.stopped && this.partitionId === partitionId &&
              (needsUpgrade(err) || revoked(err) || expired(err) || (err instanceof SyncHttpError && err.code === "needs_host"))) {
            await this.exclusive(() => this.failure(err, expectedScope)).catch(() => {});
          }
          throw err;
        }
      })();
      this.subtitleDownloads.set(key, download);
    }
    try {
      const bytes = await download;
      if (bytes.byteLength !== sizeBytes || !current() || (!host && this.inspect().decision.access.view !== "cinema")) return null;
      await writePartitionFile(bytes);
      return current() ? bytes : null;
    } finally {
      if (this.subtitleDownloads.get(key) === download) this.subtitleDownloads.delete(key);
    }
  }

  private async replica(pullOnly = false, changes?: CinemaDataClient["changes"]) {
    try { return await this.runReplica(pullOnly, changes); }
    finally {
      this.syncProgress = undefined;
      this.bumpRevision();
    }
  }

  private async runReplica(pullOnly: boolean, changes?: CinemaDataClient["changes"]) {
    const publication = this.snapshotPublication.signal;
    const { grant, client, repo, accountId } = await this.context(publication);
    const scope = this.viewScope();
    // Inventory is partition-local. Model credentials are profile-local even
    // before currentRepository() becomes available. Never re-enter exclusive.
    const guardSnapshots = () => {
      const member = this.auth?.member;
      if (publication.aborted || this.stopped || !this.online || !member || this.auth?.status !== "active" ||
          this.db?.repo !== repo || this.viewScope() !== scope || accountId !== this.profile ||
          member.accountId !== grant.accountId || member.slot !== grant.slot || member.ownerSlot !== member.slot ||
          member.role !== "host" || member.hostEpoch !== grant.hostEpoch || member.incarnation !== grant.incarnation ||
          this.lease !== grant.verifiedLease || checkDeviceLease(this.lease, member.evidence.anchor, this.options.clock()).status !== "allow" ||
          !(this.preparingHost || this.disk.phase === "mounted" && this.inspect().decision.access.view === "cinema")) {
        throw new SyncLocalRaceError();
      }
    };
    let publishedIndex: string | null | undefined;
    const confirmed = await reconcilePendingShares(repo, accountId, { grant, client, guard: () => {
      if (this.stopped || this.viewScope() !== scope || this.db?.repo !== repo || !this.online ||
          (this.disk.phase === "mounted" && this.inspect().decision.access.view !== "cinema")) throw unavailable();
    } });
    if (confirmed.size) this.accountChanges++;
    const result = await runSyncCycle({ keys: grant.keys, deviceId: grant.slot, pageSize: SYNC_READ_PAGE_LIMIT,
      client: { ...client, changes: changes ?? client.changes, pushBatch: async (items, incarnation) => {
        // Pulling pages and uploading subtitle blobs can take minutes. The
        // credential grant must still be current at the actual write.
        if (grant.role === "host" && items.some(item => item.coll === "setting")) {
          if (publishedIndex !== undefined && publishedIndex !== await this.options.local.getAccountSetting(accountId, CENTER_SETTING)) throw new SyncLocalRaceError();
          guardSnapshots();
        }
        return client.pushBatch(items, incarnation);
      } },
      onProgress: ({ pulled, hasMore }) => {
        this.syncProgress = { pulled, hasMore };
        this.bumpRevision();
      },
      adapter: new RepositorySyncAdapter(repo, accountId, grant.slot, {
        onAccountChange: () => { this.accountChanges++; },
        onHostEndpointChange: () => { this.hostEndpointRevision++; },
        onSubtitleChange: () => {
          this.subtitleRevision++;
          this.options.onSubtitleChange?.();
        },
        rootDir: resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: this.directory! }), vaultId: grant.vaultId, configGeneration: grant.hostEpoch,
        ...(grant.role === "host" && !pullOnly ? {
          primaryMobileSettings: async (runs: unknown, feed?: unknown) => {
            const { loadPrimaryMobileSettings, buildMobileLlm, mobileSharingOff } = await import("./mobile-snapshots");
            const library = this.disk.phase === "mounted" ? this.repository : repo;
            const settings = await loadPrimaryMobileSettings(library, accountId, runs, Math.max(grant.serverTime, this.inspect().now), feed, async () => {
              guardSnapshots();
              if (this.auth?.draining) return mobileSharingOff("主机正在移交");
              const profile = this.options.local;
              const before = await profile.getAccountSetting(accountId, CENTER_SETTING);
              const snapshot = await buildMobileLlm(profile, accountId);
              guardSnapshots();
              // A LAN replacement revokes the previous credential. Fence it
              // against route changes just like a public credential grant.
              if (before !== await profile.getAccountSetting(accountId, CENTER_SETTING)) throw new SyncLocalRaceError();
              guardSnapshots();
              publishedIndex = before;
              if (snapshot.mode === "kilo_free") return { ...snapshot, hostEpoch: grant.hostEpoch };
              if (!before) throw new SyncLocalRaceError();
              return { ...snapshot, hostEpoch: grant.hostEpoch, authorized: true };
            });
            // A drained host still owns the last allowed publication. A
            // desktop successor only listens on loopback, so also withdraw.
            const endpoints = !this.auth?.draining && this.options.surface === "nas" ? await localHostEndpoints() : [];
            guardSnapshots();
            const entrances: HostEndpointSnapshot = { v: 1, hostSlot: grant.slot, hostEpoch: grant.hostEpoch, endpoints };
            settings.set(HOST_REMOTE_ENDPOINTS_SETTING_KEY, canonicalJsonStringify(entrances));
            return settings;
          },
        } : {}),
        managed: {
          role: grant.role,
          pullOnly,
          ownerVerified: this.auth?.member?.ownerVerified === true,
          surface: this.options.surface,
          now: () => this.estimatedServerNow(),
        },
      }),
    });
    const { pulled, pushed, remainingConflicts, skippedOversized } = result;
    if (pulled) this.options.invalidateCatalog?.(accountId);
    this.counts = { pulled, pushed, remainingConflicts, skippedOversized };
    if (result.remainingConflicts || result.skippedOversized) throw new CinemaError("incomplete_snapshot");
    if (result.presence) {
      this.sampleServerTime(result.presence.serverTime);
      const live = result.presence.devices.filter(d => d.evictedAt === null);
      const previous = this.auth!.devices;
      if (!previous || live.some(d => !previous.some(p => p.slot === d.slot))) {
        const roster = await (await this.client()).devices(grant);
        if (roster.hostEpoch !== grant.hostEpoch || roster.ownerSlot !== grant.ownerSlot) throw unavailable();
        this.auth!.devices = roster.devices;
      } else this.auth!.devices = live.map(d => {
        const { displayName: cached, ...prior } = previous.find(p => p.slot === d.slot)!;
        const displayName = safeDeviceName("displayName" in d ? d.displayName : cached);
        return { ...prior, ...(displayName && { displayName }), lastSeenAt: d.lastSeenAt, role: d.slot === grant.ownerSlot ? "host"
          : d.slot === grant.slot ? grant.role : prior.role === "standby" ? "standby" : "viewer" };
      });
    }
    this.auth!.observedAt = result.presence?.serverTime ?? this.inspect().now;
    this.auth!.lastSuccessAt = this.inspect().now;
    await this.save();
    return result;
  }

  private async savedPortableOptOuts(): Promise<DriveModes> {
    const saved = objectValue(await this.options.local.getAccountSetting(this.profile, DRIVE_MODES_KEY));
    return Object.fromEntries(Object.entries(saved).filter(([key, choice]) =>
      isPortableDriveKey(key) && choice === "local_override")) as DriveModes;
  }

  private async activateHost() {
    if (!this.preparingHost) throw unavailable();
    const merge = this.auth?.pendingMerge;
    if (merge) {
      // Check the durable import marker before re-reading or revalidating the
      // standalone snapshot, so a crash after importLocal commits can recover.
      const repo = await this.open();
      if (!objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY)).imported) {
        const local = await this.original();
        if (wireHash(canonicalJsonStringify(local)) !== merge.localHash) throw new CinemaError("local_changed");
        const existing = objectValue(await repo.getAccountSetting(this.profile, DRIVE_MODES_KEY));
        const prior = Object.fromEntries(Object.entries(existing).filter(([key, choice]) =>
          isPortableDriveKey(key) && choice === "local_override")) as DriveModes;
        const saved = await this.savedPortableOptOuts();
        await repo.setAccountSetting(this.profile, DRIVE_MODES_KEY, JSON.stringify({
          ...saved,
          ...prior,
          ...consent(local, merge.driveModes),
        }));
        await this.replica(true);
        await this.import(local, merge.driveModes, false, merge.localHash);
      }
      delete this.auth!.pendingMerge;
      await this.save();
    }
    const result = await this.replica();
    const ctx = await this.context();
    if (!ctx.grant.ready && result.pushed) await this.replica();
    // The viewer cursor can already be past every subtitle record. Hydrate
    // those files before advertising readiness or accepting any host work.
    const subtitles = await ctx.repo.listAllLocalSubtitles!(this.profile);
    for (let i = 0; i < subtitles.length; i += 4) {
      const group = await Promise.allSettled(subtitles.slice(i, i + 4).map(file => this.materializeSubtitle(file, ctx)));
      for (const item of group) {
        if (item.status === "rejected") throw item.reason;
        if (!item.value) throw new CinemaError("missing_subtitle");
      }
    }
    if (ctx.grant.hostEpoch > 1) {
      const { ticket } = await readHostTicket(ctx.repo, this.profile);
      if (Array.isArray(ticket?.times) && ticket.hostEpoch < ctx.grant.hostEpoch) {
        // Adopt the cinema schedule inside its own partition. The previous
        // local-only schedule is still there after an exit.
        await ctx.repo.setSetting("daily_sweep_times", JSON.stringify(ticket.times));
      }
    }
    if (!ctx.grant.ready) {
      await (await this.client()).ready(ctx.grant);
      ctx.grant.ready = this.auth!.member!.ready = true;
    }
    await this.save({ ...this.disk, phase: "mounted" });
    if (!this.auth?.draining) await this.renewHostAndServeSubtitles(ctx, true);
    this.publish();
  }

  private async verifyLocalSubtitles(local: SyncProjection) {
    const projected = new Projection(this.profile, local).collect();
    const rootDir = resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: this.options.dataDir });
    for (const item of projected.values()) if (item.coll === "subtitle" && item.row) {
      const bytes = await readLocalSubtitleFile({ rootDir, storageKey: String(item.row.storage_key) });
      if (!bytes) throw new CinemaError("missing_subtitle");
    }
  }

  private async initialize(modes: DriveModes) {
    const local = await this.original();
    consent(local, modes);
    if (this.disk.phase === "preparing" && this.auth?.member?.role === "host" && !this.auth.member.ready) {
      if (this.auth.pendingMerge) throw new CinemaError("local_changed");
      await this.verifyLocalSubtitles(local);
      await this.runPreparing(async () => {
        if (!await this.refresh()) throw unavailable();
        await this.open();
        if (!this.auth!.member!.ready) await this.import(local, modes, true, wireHash(JSON.stringify(local)));
        await this.activateHost();
      });
      return;
    }
    await this.verifyLocalSubtitles(local);
    const client = await this.client();
    const control = this.owner();
    const grant = await client.start(control, { sharingVersion: 1, library: "local" });
    if ("existing" in grant) throw new CinemaError("already_exists");
    if (grant.role !== "host") throw unavailable();
    await this.accept(grant, "preparing", true);
    await this.runPreparing(async () => {
      if (!grant.ready) await this.import(local, modes, true, wireHash(JSON.stringify(local)));
      await this.activateHost();
    });
  }

  private async original() {
    const repo = this.options.local;
    if (!repo.readSyncProjection || !repo.commitSyncProjection) throw new CinemaError("durable_repository_required");
    if ((await repo.listActiveWorkflowRuns(this.profile)).length) throw new CinemaError("busy");
    const snapshot = await repo.readSyncProjection(this.profile);
    if (this.auth) {
      this.auth.localLibrary = !!(snapshot.media_titles.length || snapshot.playback_progress.length);
      this.auth.localDrives = !!snapshot.connected_storages.length;
    }
    return snapshot;
  }
  private async import(local: SyncProjection, modes: DriveModes, start: boolean, revision: string) {
    await importLocal({ local, modes, now: this.inspect().now, revision, start, accountId: this.profile,
      device: this.auth!.member!.slot, repo: this.db!.repo, dataDir: this.options.dataDir, directory: this.directory! });
  }
  private owner() {
    if (!this.auth?.account?.sessionToken) throw new CinemaError("email_required", 401);
    return this.auth.account;
  }

  private verifiedHolder() {
    const account = this.owner();
    if (account.surface !== this.options.surface || !account.rights.mayRequestOwnDeletion ||
        !this.inspect().decision.mayRequestOwnDeletion) throw new CinemaError("email_required", 401);
    return account;
  }

  private async restoreDriveSharing(storageId: string) {
    const scope = this.viewScope();
    const holder = this.verifiedHolder();
    if (!await this.refresh()) throw this.upgradeRequired
      ? new CinemaError("client_upgrade_required", 426) : new CinemaError("sync_unavailable", 503);
    const guard = () => {
      if (this.viewScope() !== scope || this.auth?.draining || this.disk.phase !== "mounted" ||
          this.inspect().decision.access.view !== "cinema") throw new CinemaError("partition_changed");
      this.verifiedHolder();
    };
    guard();
    const { repo, grant, client } = await this.context();
    // A rejected control session must not revoke the independent device lease.
    const verified = await (await this.client()).me(holder).catch(err => {
      if (transient(err)) throw new CinemaError("sync_unavailable", 503);
      throw err;
    });
    if (verified.surface !== this.options.surface || !verified.rights.mayRequestOwnDeletion) throw new CinemaError("email_required", 401);
    const cinema = verified.cinema;
    if (!cinema?.ready || cinema.accountId !== grant.accountId || cinema.incarnation !== grant.incarnation ||
        cinema.hostEpoch !== grant.hostEpoch || cinema.ownerSlot !== grant.ownerSlot) throw new CinemaError("assignment_changed");
    guard();
    const session = { grant, client, guard };
    try {
      const prior = await reconcilePendingShares(repo, this.profile, session);
      if (prior.has(storageId)) {
        if (prior.get(storageId)) return;
        throw new CinemaError("drive_not_shared");
      }
      try {
        await changeMode(repo, this.profile, grant.slot, storageId, "synced", session);
      } catch (error) {
        // The remote transaction may already be visible to another device,
        // even if the HTTP receipt or the following local CAS was lost.
        if ((await reconcilePendingShares(repo, this.profile, session)).get(storageId)) return;
        throw error;
      }
    } catch (err) {
      const pending = pendingShareKeys(await repo.getAccountSetting(this.profile, CONFIG_KEY));
      if (pending.size) {
        this.accountChanges++;
        this.bumpRevision();
      }
      if (!(err instanceof CinemaError)) await this.failure(err, scope);
      if (pending.size && !revoked(err) && !expired(err) && !needsUpgrade(err) &&
          !(err instanceof SyncHttpError && [401, 403].includes(err.status))) throw new CinemaError("share_pending", 503);
      if (transient(err)) throw new CinemaError("sync_unavailable", 503);
      throw err;
    }
  }

  private rememberLogin(account: CinemaAccount) {
    const auth = this.auth!;
    auth.account = account;
    if (account.sessionToken) this.controlTouched = { token: account.sessionToken, elapsed: this.options.clock().elapsed };
    delete auth.otp;
    delete auth.hostPreview;
    if (!auth.member) delete auth.devices;
  }

  private async previewHost(local: SyncProjection, cinema: CinemaSnapshot) {
    // NAS cannot join as a viewer, even temporarily. A signed holder request
    // negotiates counts, without opening the private catalog or taking a seat.
    const roster = await (await this.client(true)).devices(this.owner());
    if (roster.hostEpoch !== cinema.hostEpoch || roster.ownerSlot !== cinema.ownerSlot) throw new CinemaError("assignment_changed");
    const info = "libraryPreview" in roster && objectValue(roster.libraryPreview);
    if (!info || typeof info.titles !== "number" || !Number.isSafeInteger(info.titles) || info.titles < 0 ||
        typeof info.revision !== "number" || !Number.isSafeInteger(info.revision) || info.revision < 0) {
      throw new CinemaError("host_preview_unavailable");
    }
    const localHash = wireHash(canonicalJsonStringify(local));
    const revision = wireHash(canonicalJsonStringify([this.viewScope(), cinemaAssignmentKey(cinema), localHash, info.revision]));
    return { localHash, expectedLibraryRevision: info.revision,
      hostPreview: { local: projectedTitleRows(local).length, remote: info.titles, drives: local.connected_storages.length, revision } };
  }

  private async prepare(modes?: DriveModes, replaceHost = false) {
    if (this.disk.phase === "preparing" && this.auth?.member?.role === "host" && this.auth.pendingMerge) {
      this.verifiedHolder();
      if (!await this.refresh()) throw unavailable();
      const repo = await this.open();
      if (objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY)).imported) return {};
      const local = await this.original();
      if (modes) consent(local, modes);
      const snapshot = await this.replica(true);
      const remote = await repo.readSyncProjection!(this.profile);
      const localHash = wireHash(canonicalJsonStringify(local));
      const revision = wireHash(canonicalJsonStringify([this.viewScope(), cinemaAssignmentKey(this.auth.member), localHash, snapshot.cursor]));
      return { hostPreview: { local: projectedTitleRows(local).length, remote: projectedTitleRows(remote).length,
        drives: local.connected_storages.length, revision } };
    }
    const control = this.owner();
    if (!this.auth!.member && (this.options.surface === "nas" || control.accountState === "needs_host" || replaceHost)) {
      if (replaceHost) this.verifiedHolder();
      const local = await this.original();
      if (!control.cinema?.ready && !(replaceHost && control.cinema?.ownerSlot)) {
        throw new CinemaError("cinema_not_ready");
      }
      if (modes) consent(local, modes);
      const { hostPreview } = await this.previewHost(local, control.cinema);
      if (replaceHost) this.auth!.hostPreview = true;
      return { hostPreview };
    }
    delete this.auth!.hostPreview;
    const client = await this.client();
    if (!this.auth!.member) {
      const prior = await this.savedPortableOptOuts();
      // Install opt-outs before the first decrypted drive page, including
      // cloud-only joins. A cancelled preview never writes the local policy.
      const selection = modes ? consent(await this.original(), modes) : {};
      const grant = await client.join(this.owner(), {
        sharingVersion: 1, library: "cloud-only", ...(this.owner().cinema ? { expectedIncarnation: this.owner().cinema!.incarnation } : {}),
      });
      if (grant.role === "host") throw new CinemaError("use_host_recovery");
      await this.accept(grant, "preview", true, { ...prior, ...selection });
    } else if (this.disk.phase !== "preview" || !await this.refresh()) throw unavailable();
    const snapshot = await this.replica(true);
    const local = await this.original();
    const remote = await this.db!.repo.readSyncProjection!(this.profile);
    const p = preview(this.profile, local, remote, snapshot.cursor);
    if (p.local === 0 && !local.connected_storages.length && !local.playback_progress.length) {
      await this.save({ ...this.disk, phase: "mounted" });
      return {};
    }
    await this.save();
    return { preview: p };
  }

  private async redeemViewer(ticket: string): Promise<Partial<ManagedReply>> {
    const auth = this.auth!, { local, surface } = this.options;
    if (auth.member || auth.account || surface !== "desktop") throw new CinemaError("already_joined");
    if (this.activeWrites) throw new CinemaError("busy");
    if ((await local.listActiveWorkflowRuns(this.profile)).length) throw new CinemaError("busy");
    if (!local.readSyncLocalPresence) throw new CinemaError("durable_repository_required");
    const presence = await local.readSyncLocalPresence(this.profile);
    const grant = await (await this.client()).redeem(ticket);
    if (grant.role === "host") throw new CinemaError("use_host_recovery");
    if (grant.account) this.rememberLogin(grant.account);
    auth.localLibrary = presence.localLibrary;
    auth.localDrives = presence.localDrives;
    await this.accept(grant, "preview", !!grant.account, {});
    try { await this.replica(true); }
    catch (error) { await this.failure(error); throw error; }
    await this.save({ ...this.disk, phase: "mounted" });
    return {};
  }

  private async joinViewer() {
    const auth = this.auth!, { local, surface } = this.options;
    if (surface !== "desktop") throw new CinemaError("forbidden", 403);
    if (auth.member && this.disk.phase !== "preview") throw new CinemaError("already_joined");
    if (this.activeWrites) throw new CinemaError("busy");
    if ((await local.listActiveWorkflowRuns(this.profile)).length) throw new CinemaError("busy");
    const owner = this.owner(), cinema = owner.cinema;
    if (!cinema?.ownerSlot) throw new CinemaError("needs_host");
    if (!cinema.ready) throw new CinemaError("cinema_not_ready");
    if (!local.readSyncLocalPresence) throw new CinemaError("durable_repository_required");
    const presence = await local.readSyncLocalPresence(this.profile);
    if (this.disk.phase === "preview") {
      // A previous build may have previewed with standalone opt-outs. Re-read
      // shared credentials, but never mount a partially imported merge as clean.
      const repo = await this.open();
      const prior = objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY));
      if (prior.imported) throw new CinemaError("local_changed");
      const priorModes = objectValue(await repo.getAccountSetting(this.profile, DRIVE_MODES_KEY));
      if (Object.keys(priorModes).length > 0) {
        await repo.setAccountSetting(this.profile, CONFIG_KEY, JSON.stringify({ ...prior, cursor: 0 }));
      }
    }
    const grant = await (await this.client()).join(owner, {
      sharingVersion: 1, library: "cloud-only", expectedIncarnation: cinema.incarnation,
    });
    if (grant.role === "host") throw new CinemaError("use_host_recovery");
    delete auth.hostPreview;
    auth.localLibrary = presence.localLibrary;
    auth.localDrives = presence.localDrives;
    await this.accept(grant, "preview", true, {});
    try { await this.replica(true); }
    catch (error) { await this.failure(error); throw error; }
    await this.save({ ...this.disk, phase: "mounted" });
  }

  private async resolveMerge(action: Extract<ManagedAction, { op: "resolve-merge" }>) {
    if (this.disk.phase !== "preparing" || this.auth?.member?.role !== "host") {
      throw unavailable();
    }
    this.verifiedHolder();
    if (!this.auth.pendingMerge) throw unavailable();
    if (!await this.refresh()) throw unavailable();
    const repo = await this.open();
    if (objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY)).imported) {
      delete this.auth.pendingMerge;
      await this.save();
      await this.runPreparing(() => this.activateHost());
      return;
    }
    const local = await this.original();
    const ctx = await this.context();
    const head = await ctx.client.status();
    const localHash = wireHash(canonicalJsonStringify(local));
    const expectedRevision = wireHash(canonicalJsonStringify([
      this.viewScope(), cinemaAssignmentKey(this.auth.member), localHash, head.nextSeq,
    ]));
    if (head.incarnation !== ctx.grant.incarnation || action.revision !== expectedRevision) {
      throw new CinemaError("preview_changed");
    }
    const priorOptOuts = await this.savedPortableOptOuts();
    if (action.choice === "merge") {
      consent(local, action.driveModes);
      await this.verifyLocalSubtitles(local);
      this.auth.pendingMerge = { localHash, driveModes: action.driveModes };
      delete this.auth.pendingDriveModes;
    } else {
      const before = await repo.readSyncProjection!(this.profile);
      const currentModes = objectValue(before.account_settings.find(r => r.key === DRIVE_MODES_KEY)?.value) as DriveModes;
      const toOptOut: string[] = [];
      const toSync: string[] = [];
      for (const row of before.connected_storages) {
        const storageId = String(row.id);
        const key = portableDriveKey(String(row.provider), String(row.provider_uid));
        if (!key) continue;
        const wasOverride = credentialMode(currentModes, storageId, key) === "local_override";
        const wantOverride = credentialMode(priorOptOuts, storageId, key) === "local_override";
        if (!wasOverride && wantOverride) toOptOut.push(storageId);
        else if ((wasOverride && !wantOverride) || (!wantOverride && !hasUsableCredential(String(row.provider), row.payload))) {
          toSync.push(storageId);
        }
      }
      if (toOptOut.length) await changeModes(repo, this.profile, ctx.grant.slot, toOptOut, "local_override");
      if (toSync.length) {
        const scope = this.viewScope();
        await reconcileCloudDrives(repo, this.profile, {
          grant: ctx.grant,
          client: ctx.client,
          guard: () => {
            if (this.viewScope() !== scope || this.disk.phase !== "preparing" || this.auth?.member?.role !== "host") {
              throw new CinemaError("partition_changed");
            }
            this.verifiedHolder();
          },
        }, toSync);
      }
      const after = await repo.readSyncProjection!(this.profile);
      const afterModes = objectValue(after.account_settings.find(r => r.key === DRIVE_MODES_KEY)?.value) as DriveModes;
      const mergedModes: DriveModes = { ...priorOptOuts };
      for (const row of after.connected_storages) {
        const storageId = String(row.id);
        const key = portableDriveKey(String(row.provider), String(row.provider_uid));
        if (!key) continue;
        if (credentialMode(afterModes, storageId, key) === "local_override") mergedModes[key] = "local_override";
        else delete mergedModes[key];
      }
      await repo.setAccountSetting(this.profile, DRIVE_MODES_KEY, JSON.stringify(mergedModes));
      delete this.auth.pendingMerge;
      delete this.auth.pendingDriveModes;
    }
    await this.save();
    await this.runPreparing(() => this.activateHost());
  }

  private async join(action: Extract<ManagedAction, { op: "join" }>) {
    if (this.disk.phase !== "preview" || !this.auth?.member) throw unavailable();
    const local = await this.original();
    const ctx = await this.context();
    const head = await ctx.client.status();
    const remote = await ctx.repo.readSyncProjection!(this.profile);
    const p = preview(this.profile, local, remote, head.nextSeq);
    if (p.revision !== action.revision || head.incarnation !== ctx.grant.incarnation) throw new CinemaError("preview_changed");
    if (action.choice === "merge") {
      this.owner();
      consent(local, action.driveModes);
      const grant = await (await this.client()).join(this.owner(), { sharingVersion: 1, library: "merge",
        expectedIncarnation: ctx.grant.incarnation });
      await this.accept(grant, "preview", true);
      await this.import(local, action.driveModes, false, p.revision);
    }
    await this.save({ ...this.disk, phase: "mounted" });
  }

  private async verifyHostAssignment(client: Awaited<ReturnType<ManagedCinema["client"]>>, owner: CinemaAccount) {
    const m = this.auth?.member;
    if (this.role !== "host" || !m || this.disk.phase !== "mounted" || !this.db || !this.directory) return;
    const current = (await client.me(owner)).cinema;
    if (current?.ownerSlot !== m.slot || current.hostEpoch !== m.hostEpoch || current.incarnation !== m.incarnation) {
      throw new CinemaError("assignment_changed");
    }
  }

  private async snapshotHostWorkIfMounted(): Promise<SyncProjection | undefined> {
    const m = this.auth?.member;
    if (this.role !== "host" || !m || this.disk.phase !== "mounted" || this.auth?.status === "needs-host") return undefined;
    if (!this.directory) throw unavailable();
    const repo = await this.open(false);
    if (!repo.readSyncProjection) throw new CinemaError("durable_repository_required");
    return repo.readSyncProjection(this.profile);
  }

  /** Preserve the current host's working library before a verified erase.
   * Independent logins already live in the original profile. Neither a remote
   * credential nor a cinema session is an admissible standalone login. */
  private async keepHostWork(skipRemoteCheck = false, required = false, preSnapshot?: SyncProjection) {
    const m = this.auth?.member;
    if (this.stopped || this.role !== "host" || !m || this.disk.phase !== "mounted" || this.auth?.status === "needs-host") return;
    if (!this.directory) {
      if (required) throw unavailable();
      return;
    }
    const repo = preSnapshot ? undefined : (this.db?.repo ?? await this.open(false));
    if (!skipRemoteCheck) await this.verifyHostAssignment(await this.client(), this.owner());
    const work = preSnapshot ?? await repo!.readSyncProjection!(this.profile);
    const drives = work.connected_storages.map(row => ({ ...row, payload: "{}", status: "frozen",
      frozen_reason: "请在本机重新登录网盘。", frozen_at: new Date().toISOString() }));
    await importLocal({ repo: this.options.local, accountId: this.profile, device: m.slot, start: false,
      preserveHost: true, local: { ...work, connected_storages: drives }, now: this.inspect().now || Date.now(),
      modes: Object.fromEntries(work.connected_storages.map(d => [String(d.id), "synced"])), revision: m.incarnation,
      dataDir: this.directory, directory: this.options.dataDir });
  }

  private async purge(removed = false, remoteReleasePending = false) {
    if (this.stopped) throw unavailable();
    const { installId, partition } = this.disk;
    this.online = false;
    this.ticket = null;
    this.lease = null;
    await this.save({ phase: "purge_pending", ...(partition ? { partition } : {}), ...(installId ? { installId } : {}),
      ...(removed ? { removed } : {}), ...(remoteReleasePending ? { remoteReleasePending } : {}) });
    await this.finishPurge();
  }

  private async finishPurge() {
    this.upgradeRequired = false;
    const { partition, installId, removed, remoteReleasePending } = this.disk;
    this.installKey?.fill(0);
    this.installKey = undefined;
    this.auth = undefined;
    this.intent = undefined;
    this.counts = undefined;
    this.clockSample = undefined;
    this.preparingActive = false;
    this.preparingFailure = null;
    await this.unmount();
    if (partition) await this.options.keys("destroy", partition);
    if (installId) await this.options.keys("destroy", installId);
    this.options.afterDestroyKey?.();
    // Includes the SQLite WAL/SHM, thumbnails, subtitle chunks and any
    // unacknowledged edits. Never call deleteRecord/deleteBlob on this path.
    // A rename already in progress must settle before removing its directory.
    await Promise.allSettled(this.subtitleWrites);
    if (partition) await erasePartition(this.options, partition);
    await this.save({ phase: removed ? "removed" : "standalone", ...(remoteReleasePending ? { remoteReleasePending } : {}) });
  }

  private async leave() {
    const member = this.auth?.member;
    // A disconnected host uses the same partition, but only confirmed expiry
    // lets the last host keep that work after voluntarily releasing its seat.
    if (member?.role === "host" && this.disk.phase === "mounted" && this.inspect().hostExpired) {
      await this.keepHostWork(true);
    }
    const identity = member && { accountId: member.accountId, incarnation: member.incarnation,
      slot: member.slot, hostEpoch: member.hostEpoch };
    const account = this.auth?.account;
    const client = this.auth && (member || account) ? await this.client().catch(() => null) : null;
    // Do not wait for DNS, logout or a seat release before disconnecting
    // local access. Only the installation proof is needed to release a slot.
    await this.purge(false, !!member);
    if (!client) return;
    try {
      if (identity && member.role !== "host") await client.remove(identity, identity.slot);
      else if (account) await client.logout(account);
      else return;
    } catch (err) { if (!revoked(err)) return; }
    if (member?.role !== "host") await this.save({ phase: "standalone" });
  }

  private async switchHost(action: Extract<ManagedAction, { op: "switch" }>) {
    const control = this.owner(), client = await this.client(), member = this.auth!.member;
    const otp = this.auth!.otp;
    if (otp?.purpose !== "switch_host") throw new CinemaError("challenge_required");
    const current = (await client.me(control)).cinema;
    const canReplaceStalled = action.mode === "replace" && Boolean(current?.ownerSlot);
    const epochMismatch = current && member && (canReplaceStalled && !current.ready
      ? current.hostEpoch < member.hostEpoch
      : current.hostEpoch !== member.hostEpoch);
    if (!current || (!current.ready && !canReplaceStalled) || (member && (member.role === "host" || current.incarnation !== member.incarnation ||
        epochMismatch || current.accountId !== member.accountId))) throw new CinemaError("assignment_changed");
    let expectedLibraryRevision: number | undefined;
    let merge: Auth["pendingMerge"];
    let pendingDriveModes: DriveModes | undefined;
    if (member) {
      if (action.hostImport || this.disk.phase !== "mounted") throw unavailable();
      if (!await this.refresh() && this.auth?.status !== "needs-host") throw unavailable();
      if (current.ownerSlot && current.ready) {
        await this.replica();
        const { ticket } = await readHostTicket(this.db!.repo, this.profile);
        if (action.mode === "handoff" && (ticket?.drainedTo !== member.slot || ticket.hostEpoch !== current.hostEpoch ||
            ticket.holderDeviceId !== current.ownerSlot)) throw new CinemaError("drain_required");
      }
      const space = await statfs(this.directory!);
      if (space.bavail * space.bsize < 1024 * 1024) throw new CinemaError("insufficient_space");
    } else {
      const local = await this.original();
      const priorOptOuts = await this.savedPortableOptOuts();
      if (action.mode === "handoff") throw new CinemaError("preview_required");
      if (action.hostImport) {
        const { choice, driveModes, revision } = action.hostImport;
        const reviewed = await this.previewHost(local, current);
        if (reviewed.hostPreview.revision !== revision) throw new CinemaError("preview_changed");
        expectedLibraryRevision = reviewed.expectedLibraryRevision;
        if (choice === "merge") {
          const explicitModes = consent(local, driveModes);
          await this.verifyLocalSubtitles(local);
          merge = { localHash: reviewed.localHash, driveModes };
          pendingDriveModes = { ...priorOptOuts, ...explicitModes };
        } else {
          pendingDriveModes = priorOptOuts;
        }
      } else if (local.media_titles.length || local.connected_storages.length || local.playback_progress.length) {
        throw new CinemaError("preview_required");
      } else {
        pendingDriveModes = priorOptOuts;
      }
    }
    const intent = await client.verifyOtp("switch_host", otp.challenge, action.code, control);
    this.auth!.pendingHost = current;
    if (merge) this.auth!.pendingMerge = merge;
    else delete this.auth!.pendingMerge;
    if (pendingDriveModes) this.auth!.pendingDriveModes = pendingDriveModes;
    else delete this.auth!.pendingDriveModes;
    delete this.auth!.otp;
    await this.save();
    let grant: DeviceGrant;
    try {
      const confirmation = { prepared: true as const, ...(action.mode === "replace" && { replaceHost: true }),
        ...(expectedLibraryRevision !== undefined && { expectedLibraryRevision }) };
      grant = await client.switchHost(control, intent, current, confirmation);
    } catch (err) {
      if (!transient(err)) {
        delete this.auth!.pendingHost;
        delete this.auth!.pendingMerge;
        delete this.auth!.pendingDriveModes;
        await this.save();
        throw err;
      }
      const recovered = await client.recoverHost(current);
      if (!("verifiedLease" in recovered)) throw unavailable();
      grant = recovered;
    }
    await this.accept(grant, "preparing", true, pendingDriveModes);
    await this.runPreparing(() => this.activateHost());
  }

  private async upgradeOwnerVerification(client: MediarySyncV2Client, account: CinemaAccount) {
    const member = this.auth?.member;
    if (!member || this.disk.phase !== "mounted" || this.options.surface !== "desktop" || member.ownerVerified === true) return;
    if (account.cinema?.accountId !== member.accountId || account.cinema.incarnation !== member.incarnation) return;
    try {
      const grant = await client.join(account, {
        sharingVersion: 1,
        library: "cloud-only",
        expectedIncarnation: member.incarnation,
      });
      await this.accept(grant, "mounted", true);
    } catch (err) {
      if (err instanceof SyncHttpError && [401, 402, 403, 409].includes(err.status)) return;
      if (transient(err)) return;
      throw err;
    }
  }

  // loadCheckpoint may author pending edits and advance the durable clock.
  // Validate a reused grant first, using the cycle's own first page. If the
  // adapter resets its cursor for mirror recovery, fetch that page normally.
  private async firstPull({ repo, accountId, client }: Awaited<ReturnType<ManagedCinema["context"]>>): Promise<CinemaDataClient["changes"]> {
    const cursor = Number(objectValue(await repo.getAccountSetting(accountId, CONFIG_KEY)).cursor ?? 0);
    const page = await client.changes(cursor, SYNC_READ_PAGE_LIMIT);
    let first = true;
    return async (since, limit) => {
      const match = first && since === cursor && limit === SYNC_READ_PAGE_LIMIT;
      first = false;
      return match ? page : client.changes(since, limit);
    };
  }

  private async sync(mode: "sync" | "check", useSession = false, alreadyRefreshed = false): Promise<void> {
    if (!this.auth) throw unavailable();
    if (!this.auth.member) {
      if (this.auth.pendingHost) {
        const grant = await (await this.client()).recoverHost(this.auth.pendingHost);
        if (!("verifiedLease" in grant)) throw unavailable();
        const initialDriveModes = this.auth.pendingDriveModes ?? await this.savedPortableOptOuts();
        await this.accept(grant, "preparing", true, initialDriveModes);
        await this.runPreparing(() => this.activateHost());
      } else {
        this.auth.account = await (await this.client()).me(this.owner());
        this.upgradeRequired = false;
        this.online = true;
        await this.save();
      }
      return;
    }
    const { decision, now } = this.inspect();
    const reuse = useSession && !alreadyRefreshed && this.disk.phase === "mounted" && this.online &&
      this.auth.member.ready && this.auth.status === "active" && decision.access.view === "cinema" &&
      this.lease && now - this.lease.iat < DEVICE_REFRESH_INTERVAL_MS;
    if (!reuse && !alreadyRefreshed && !await this.refresh()) return;
    try {
      if (this.disk.phase === "preparing") {
        const repo = await this.open();
        const config = objectValue(await repo.getAccountSetting(this.profile, CONFIG_KEY));
        if (this.auth.pendingMerge && !config.imported) {
          const local = await this.original();
          if (wireHash(canonicalJsonStringify(local)) !== this.auth.pendingMerge.localHash) {
            this.preparingFailure = "local_changed";
            this.bumpRevision();
            throw new CinemaError("local_changed");
          }
        } else if (this.auth.member.hostEpoch === 1 && !this.auth.member.ready && !config.imported) {
          this.preparingFailure = "incomplete_snapshot";
          this.bumpRevision();
          throw new CinemaError("incomplete_snapshot");
        }
        await this.runPreparing(() => this.activateHost());
        return;
      }
      if (this.disk.phase !== "mounted") return;
      if (this.auth.account && !this.auth.member.ownerVerified) {
        await this.upgradeOwnerVerification(await this.client(), this.auth.account);
      }
      const context = await this.context();
      if (mode === "check" && !useSession) {
        const roster = await (await this.client()).devices(context.grant);
        if (roster.hostEpoch !== context.grant.hostEpoch || roster.ownerSlot !== context.grant.ownerSlot) throw unavailable();
        this.auth.devices = roster.devices;
      }
      let changes: CinemaDataClient["changes"] | undefined;
      if (reuse) {
        try {
          changes = await this.firstPull(context);
        } catch (err) {
          // Only the first read can trigger a retry. Never replay mutations.
          if (expired(err) || (err instanceof SyncHttpError && err.code === "needs_host")) {
            // Persist authoritative expiry or lost-host denials even before refresh().
            await this.failure(err);
            return this.sync(mode);
          }
          if (err instanceof SyncHttpError && err.code === "assignment_changed") {
            // Online host handoffs return assignment_changed to still-valid viewers.
            // Refresh directly so active reads do not unmount/recheck mid-handoff;
            // if refresh() cannot confirm online, persist needs-host durably.
            this.ticket = null;
            let refreshed = false;
            try {
              refreshed = await this.refresh();
            } catch (refreshErr) {
              await this.failure(err);
              throw refreshErr;
            }
            if (!refreshed) {
              if (!this.online) await this.failure(err);
              return;
            }
            return this.sync(mode, false, true);
          }
          if (err instanceof SyncHttpError && (err.status === 401 || err.code === "cinema_not_ready")) {
            this.ticket = null;
            return this.sync(mode);
          }
          if (revoked(err) || transient(err)) return this.failure(err);
          throw err;
        }
      }
      await this.replica(this.auth.draining !== undefined, changes);
      if (context.grant.role === "host" && !this.auth.draining) {
        await this.renewHostAndServeSubtitles(context, mode !== "sync");
        if (this.ticket && mode === "sync") {
          const changed = await acceptRequests(await hostOrders(context, t => this.execute(t)), rows => {
            if (this.checkingCopies || this.ticket?.copyRepairVersion !== 1) return;
            const { slot: hostId, hostEpoch } = context.grant;
            const signal = this.signal;
            const peers = new Set(this.auth?.devices?.filter(d => d.kind === "desktop" || d.kind === "mobile").map(d => d.slot));
            this.checkingCopies = true;
            // Never hold the sync mutex across cloud I/O. gate() rechecks the
            // current host ticket before probing and again before committing.
            void import("./copy-checks").then(async ({ HostCopyChecks }) => {
              this.hostChecks ??= new HostCopyChecks();
              await this.hostChecks.review({ repo: this.repository, accountId: this.profile, hostId, hostEpoch, signal,
                peers, now: () => this.estimatedServerNow(), canWrite: async () => !signal.aborted &&
                  this.epoch === hostEpoch && await this.gate() && this.inspect().decision.mayRunCinemaJobs }, rows);
            }).catch(() => {}).finally(() => { this.checkingCopies = false; });
          });
          const { answerCueQueries } = await import("./viewer-answer");
          if (await answerCueQueries({ repo: this.repository, accountId: this.profile }, { deviceId: context.grant.slot,
            hostEpoch: context.grant.hostEpoch, peers: this.auth.devices?.map(d => d.slot) ?? [], signal: this.signal,
            now: () => this.estimatedServerNow() }) || changed) await this.replica();
        }
      }
      this.publish();
    } catch (err) {
      if (!retryable(err)) await this.failure(err);
      throw err;
    }
  }

  async sendCopyCheck(target: CopyCheckTarget, signal: AbortSignal) {
    if (signal.aborted || signal !== this.signal || this.options.surface !== "desktop" || !this.attached ||
        (this.role !== "viewer" && this.role !== "standby")) return false;
    const { grant, repo, accountId, client } = await this.context();
    const { ticket } = await readHostTicket(repo, accountId);
    if (ticket?.copyRepairVersion !== 1 || ticket.holderDeviceId !== grant.ownerSlot || ticket.hostEpoch !== grant.hostEpoch ||
        !(ticket.expiresAt > this.estimatedServerNow())) return false;
    return this.copyChecks.send(grant, client, target, this.estimatedServerNow(), () => {
      signal.throwIfAborted();
      if (this.inspect().decision.access.view !== "cinema" || this.epoch !== grant.hostEpoch) throw unavailable();
    });
  }

  private async execute(ticket: AcquireTicketPayload) {
    if (!await this.maySchedule()) throw unavailable();
    if (this.options.execute) return this.options.execute(ticket);
    const runtime = await import("../workflow-runtime");
    return runtime.executeMediarySyncAcquisition(this.repository, this.profile, ticket, async () => { await this.replica(); });
  }

  private async dispatchAction(
    request: ServiceAction,
    expectedScope?: string,
  ): Promise<{ task: Promise<ManagedReply>; tracker: PreparingTracker }> {
    if (this.stopped) throw unavailable();
    try {
      await this.start();
    } catch (err) {
      if ((request.op !== "leave" && request.op !== "cancel") || this.disk.phase === "standalone") throw err;
    }
    if (this.stopped) throw unavailable();
    if (expectedScope && expectedScope !== this.viewScope()) throw new CinemaError("partition_changed");
    if (["leave", "switch", "drain", "wipe", "delete-account", "verify"].includes(request.op)) this.cancelSnapshotPublication();
    if (this.activePreparing && this.preparingHost) {
      if (request.op === "start") throw new CinemaError("busy");
      if (request.op === "sync" || request.op === "check") return this.activePreparing;
    }
    if (request.op === "sync" && this.cycle) return this.cycle;
    const tracker = createPreparingTracker();
    let entry!: { task: Promise<ManagedReply>; tracker: PreparingTracker };
    const task = this.exclusive(async () => {
      if (this.stopped) throw unavailable();
      if (expectedScope && expectedScope !== this.viewScope()) throw new CinemaError("partition_changed");
      this.currentTask = entry;
      if (["join-viewer", "preview", "join", "redeem"].includes(request.op)) this.joiningFrom = this.viewScope();
      try {
        const extra = await this.perform(request).catch((err: unknown) => {
          if (needsUpgrade(err)) {
            this.pauseForUpgrade();
            if (request.op === "sync" || request.op === "check") return {};
          }
          throw err;
        });
        const serveSubtitles = this.pendingSubtitleServe;
        if (serveSubtitles) this.pendingSubtitleServe = false;
        const scope = this.viewScope();
        return { reply: { ...await this.summary(), ...extra }, extra, serveSubtitles, scope };
      } finally {
        this.joiningFrom = undefined;
        if (this.currentTask === entry) this.currentTask = undefined;
      }
    }).then(async ({ reply, extra, serveSubtitles, scope }) => {
      if (serveSubtitles && !this.stopped && !this.signal.aborted) {
        try {
          await this.drainHostSubtitles();
        } catch (err) {
          if (needsUpgrade(err)) {
            await this.pauseForUpgradeIfCurrent(scope);
            if (request.op === "sync" || request.op === "check") {
              return { ...await this.summary(), ...extra };
            }
          }
          throw err;
        }
        return { ...await this.summary(), ...extra };
      }
      return reply;
    });
    entry = { task, tracker };
    if (request.op === "sync") {
      this.cycle = entry;
      void task.finally(() => {
        if (this.cycle === entry) this.cycle = undefined;
      }).catch(() => {});
    }
    return entry;
  }

  action(request: ManagedAction, expectedScope?: string): Promise<ManagedReply>;
  action(request: ServiceAction, expectedScope?: string): Promise<ManagedReply>;
  async action(request: ServiceAction, expectedScope?: string): Promise<ManagedReply> {
    return (await this.dispatchAction(request, expectedScope)).task;
  }

  /** Wait briefly for initial host upload/activation so small libraries finish
   * in a single round-trip while large libraries return 202 before reverse
   * proxies or OpenTunnel time out the HTTP request. */
  async actionWithPreparingWait(
    request: ManagedAction,
    expectedScope?: string,
    waitMs = 15_000,
  ): Promise<{ reply: ManagedReply; accepted: boolean }> {
    const { task, tracker } = await this.dispatchAction(request, expectedScope);
    const canReturnPreparing = request.op === "start" || request.op === "switch" ||
      request.op === "resolve-merge" || request.op === "sync" || request.op === "check";
    if (!canReturnPreparing || waitMs <= 0) {
      return { reply: await task, accepted: false };
    }
    const ACCEPTED = Symbol("preparing_accepted");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race<ManagedReply | typeof ACCEPTED>([
        task,
        Promise.all([deadline, tracker.onEntered]).then(() => ACCEPTED),
      ]);
      if (outcome !== ACCEPTED) return { reply: outcome, accepted: false };
      const summary = await this.summary();
      if (summary.phase !== "preparing") return { reply: await task, accepted: false };
      void task.catch(() => {});
      return { reply: summary, accepted: true };
    } finally {
      clearTimeout(timer);
    }
  }

  private async perform(a: ServiceAction): Promise<Partial<ManagedReply>> {
    if (a.op === "retain-local") {
      if (this.managed || !this.legacy) throw new CinemaError("local_changed");
      await retainLegacyLibrary(this.options.local, this.profile);
      this.legacy = false;
      this.publish();
      return {};
    }
    if (a.op === "deletion-status") {
      let deletion: "queued" | "sweeping" | "done";
      try {
        deletion = await receiptStatus(this.options, false);
      } catch (err) {
        if (needsUpgrade(err)) throw err;
        if (err instanceof SyncHttpError && err.status === 401) {
          await clearReceipt(this.options);
          this.deletionPending = false;
          if (this.auth?.awaitingDeletion) {
            delete this.auth.awaitingDeletion;
            await this.save();
          } else {
            this.publish();
          }
          throw new CinemaError("receipt_unavailable", 404);
        }
        throw err;
      }
      this.upgradeRequired = false;
      if (this.auth?.awaitingDeletion) {
        await this.keepHostWork(true, true);
        await this.purge();
      }
      if (deletion === "done") await clearReceipt(this.options);
      this.deletionPending = deletion !== "done";
      this.publish();
      return { deletion };
    }
    if (a.op === "leave" || a.op === "cancel") {
      if (a.op === "cancel" && this.attached) throw new CinemaError("already_joined");
      if (this.activeWrites) throw new CinemaError("busy");
      this.destructiveInFlight = true;
      try { await this.leave(); }
      finally { this.destructiveInFlight = false; }
      return {};
    }
    if (this.disk.phase === "purge_pending") throw unavailable();
    if (a.op === "send" || a.op === "redeem") await this.install();
    const auth = this.auth;
    if (!auth) throw new CinemaError(a.op === "quick" ? "email_required" : "login_required", 401);
    switch (a.op) {
      case "send": {
        this.intent = undefined;
        if (auth.account?.email && auth.account.email.toLowerCase() !== a.email.toLowerCase()) {
          throw new CinemaError("leave_before_switch");
        }
        const challenge = await (await this.client()).sendOtp("login", a.email);
        auth.otp = { purpose: "login", challenge };
        if (challenge.scope) auth.scope = challenge.scope;
        else delete auth.scope;
        await this.save();
        return { resendAt: challenge.resendAt };
      }
      case "verify": {
        if (auth.otp?.purpose !== "login") throw new CinemaError("challenge_required");
        const client = await this.client();
        const account = await client.verifyOtp("login", auth.otp.challenge, a.code);
        if (auth.member && (account.cinema?.accountId !== auth.member.accountId ||
            account.cinema.incarnation !== auth.member.incarnation)) {
          await client.logout(account).catch(() => {});
          throw new CinemaError("leave_before_switch");
        }
        this.rememberLogin(account);
        this.upgradeRequired = false;
        this.online = true;
        await this.upgradeOwnerVerification(client, account);
        await this.save();
        return {};
      }
      case "start":
        if (this.disk.phase === "preparing" && auth.member?.role === "host" && auth.pendingMerge) {
          throw new CinemaError("local_changed");
        }
        if (auth.member && !(this.disk.phase === "preparing" && auth.member.role === "host" &&
            auth.member.hostEpoch === 1 && !auth.member.ready)) {
          throw new CinemaError("already_joined");
        }
        await this.initialize(a.driveModes);
        break;
      case "preview": return this.prepare(a.driveModes, a.replaceHost);
      case "join-viewer": await this.joinViewer(); break;
      case "redeem": return this.redeemViewer(a.ticket);
      case "join": await this.join(a); break;
      case "resolve-merge": await this.resolveMerge(a); break;
      case "check": case "sync": await this.sync(a.op, "useSession" in a && a.useSession); break;
      case "drive": {
        if (!auth.member || !this.attached || !this.db) throw unavailable();
        const { decision, hostExpired } = await this.currentAccess();
        const target = await resolveSettingsDriveId(this.db.repo, this.profile, a.storageId);
        if (!target) throw new CinemaError("drive_not_found");
        if (a.mode === "synced") {
          // A disconnected host may retry, but cannot commit until a fresh
          // lease and holder check both authorize the same partition.
          if (decision.access.view !== "cinema" &&
              !(decision.access.view === "solo" && decision.access.scope === "current-host")) throw unavailable();
          await this.restoreDriveSharing(target);
        } else {
          if (decision.access.view !== "cinema" && !hostExpired) throw unavailable();
          this.verifiedHolder();
          await changeMode(this.db.repo, this.profile, auth.member.slot, target, a.mode);
        }
        this.accountChanges++;
        this.invalidate();
        this.bumpRevision();
        break;
      }
      case "roster": {
        const roster = await (await this.client()).devices(this.owner());
        if (auth.member && (roster.hostEpoch !== auth.member.hostEpoch || roster.ownerSlot !== auth.member.ownerSlot)) {
          throw new CinemaError("assignment_changed");
        }
        auth.devices = roster.devices;
        auth.observedAt = roster.serverTime;
        await this.save();
        break;
      }
      case "checkout": {
        const client = await this.client();
        const session = await client.me(this.owner());
        if (!session.rights.mayBill || session.surface !== this.options.surface || session.accountState === "wiping") {
          throw new CinemaError("forbidden", 403);
        }
        auth.account = session;
        await this.save();
        const url = new URL("/checkout", resolveSyncOrigin(this.options.audience));
        url.searchParams.set("plan", a.plan ?? "year");
        // An older relay or a transient issue must not block a normal email checkout.
        const handoff = await client.handoff(session).catch(() => null);
        if (handoff) url.hash = "t=" + handoff.ticket;
        return { checkout: url.href, checkoutPassEnd: session.passEnd };
      }
      case "cancel-order": {
        this.owner();
        if (this.role !== "host" || !await this.checkGate()) throw unavailable();
        const ctx = await this.context();
        const row = (await ctx.repo.listSyncStateRecords!(this.profile)).find(r => r.coll === "lease" &&
          r.logicalKey.startsWith("acquire:") && wireHash(r.logicalKey) === a.key);
        if (!row || !await cancelOrder(await hostOrders(ctx, t => this.execute(t)), row.logicalKey)) {
          throw new CinemaError("order_not_queued");
        }
        this.accountChanges++;
        break;
      }
      case "tv-preview": case "tv-decide": {
        const { decision: authorization } = this.inspect();
        if (this.disk.phase !== "mounted" || auth.draining || !auth.member?.ready ||
            this.role !== "host" || authorization.access.view !== "cinema") throw unavailable();
        const account = this.owner();
        if (account.surface !== this.options.surface || !authorization.mayRequestOwnDeletion) {
          throw new CinemaError("email_required", 401);
        }
        const client = await this.client();
        if (a.op === "tv-preview") {
          const tvPreview = await client.previewTvPairing(account, { userCode: a.userCode });
          const previewAt = this.options.clock().elapsed;
          tvPreview.deviceName = safeDeviceName(tvPreview.deviceName) ?? "电视";
          if (!tvPreview.devices.some(d => d.role === "host" && d.slot === auth.member?.slot && !d.replaceable)) {
            throw new CinemaError("assignment_changed");
          }
          if (!tvPreview.existingSlot && tvPreview.devices.length === tvPreview.maxDevices) {
            // The portable pairing client intentionally strips extensions.
            // Join names by live slot only, never by the review array index.
            const roster = await client.devices(account);
            if (roster.ownerSlot !== auth.member.slot || roster.hostEpoch !== auth.member.hostEpoch ||
              roster.devices.length !== tvPreview.devices.length) throw new CinemaError("assignment_changed");
            const devices = tvPreview.devices.map(d => {
              const row = roster.devices.find(p => p.slot === d.slot && p.kind === d.kind && p.role === d.role);
              if (!row) throw new CinemaError("assignment_changed");
              const displayName = "displayName" in row && safeDeviceName(row.displayName);
              return displayName ? { ...d, displayName } : d;
            });
            const elapsed = Math.max(0, Math.ceil(this.options.clock().elapsed - previewAt));
            const serverTime = Math.max(tvPreview.serverTime + elapsed, roster.serverTime);
            return { tvPreview: { ...tvPreview, devices, serverTime } };
          }
          return { tvPreview };
        }
        const { pairId, reviewTag, decision, replaceSlot } = a;
        const reply = await client.decideTvPairing(account, { pairId, reviewTag, decision, replaceSlot });
        return { tvDecision: reply.state };
      }
      case "quick": case "revoke-quick": {
        if (a.op === "quick") this.verifiedHolder();
        if (this.role !== "host" || !auth.member?.ready || !await this.refresh()) throw unavailable();
        const client = await this.client();
        const { grant } = await this.context();
        if (a.op === "quick") {
          if (auth.draining || grant.role !== "host" || this.disk.phase !== "mounted") throw unavailable();
          // Authorize the existing capacity check with the control session.
          // The device lease alone remains sufficient to revoke a ticket.
          const roster = await client.devices(this.verifiedHolder());
          if (roster.ownerSlot !== grant.slot || roster.hostEpoch !== grant.hostEpoch) throw unavailable();
          auth.devices = roster.devices;
          auth.observedAt = roster.serverTime;
          await this.save();
          if (roster.devices.length >= MAX_GROUP_DEVICES) throw new CinemaError("device_limit_reached");
          this.verifiedHolder();
          return { quick: await client.quickLogin(grant) };
        }
        await client.revokeQuickLogin(grant);
        break;
      }
      case "remove": {
        if (a.slot === auth.member?.slot) throw new CinemaError("use_leave");
        await (await this.client()).remove(this.owner(), a.slot);
        if (auth.member) await this.sync("check");
        else await this.perform({ op: "roster" });
        break;
      }
      case "drain": {
        if (this.role !== "host" || !await this.refresh() || this.role !== "host") throw unavailable();
        const ctx = await this.context();
        const roster = await (await this.client()).devices(this.owner());
        if (!roster.devices.some(d => d.slot === a.target && d.kind === "desktop" && d.role !== "host" && d.ownerVerified &&
          d.lastSeenAt >= roster.serverTime - 180_000)) throw new CinemaError("invalid_target");
        if ((await ctx.repo.listActiveWorkflowRuns(this.profile)).length || this.activeWrites > this.activeCredentialRotations || this.pendingDriveCredentials) throw new CinemaError("busy");
        auth.draining = a.target;
        this.ticket = null;
        await this.save();
        if ((await ctx.repo.listActiveWorkflowRuns(this.profile)).length || this.activeWrites > this.activeCredentialRotations || this.pendingDriveCredentials) throw new CinemaError("busy");
        await this.replica();
        if (!await hostTicket(ctx, { drainedTo: a.target })) throw new CinemaError("drain_conflict");
        break;
      }
      case "resume":
        if (!auth.draining || !await this.refresh() || this.role !== "host") throw unavailable();
        delete auth.draining;
        await this.save();
        await this.sync("sync");
        break;
      case "challenge": {
        this.intent = undefined;
        const challenge = await (await this.client()).sendOtp(a.purpose, this.owner());
        auth.otp = { purpose: a.purpose, challenge };
        await this.save();
        return { resendAt: challenge.resendAt };
      }
      case "switch": await this.switchHost(a); break;
      case "verify-intent": {
        if (auth.otp?.purpose !== a.purpose) throw new CinemaError("challenge_required");
        if (a.purpose === "wipe_cinema" && this.role !== "host") throw new CinemaError("host_required", 403);
        const client = await this.client(), owner = this.owner(), { challenge } = auth.otp;
        const value = await client.verifyOtp(a.purpose, challenge, a.code, owner);
        delete auth.otp;
        await this.save();
        const proof = newKeyId();
        this.intent = { proof, value };
        return { proof };
      }
      case "discard-intent": {
        if (this.intent?.proof === a.proof) this.intent = undefined;
        break;
      }
      case "wipe": case "delete-account": {
        if (this.activeWrites) throw new CinemaError("busy");
        if (!this.intent || this.intent.proof !== a.proof || !a.confirm) throw new CinemaError("challenge_required");
        this.destructiveInFlight = true;
        try {
          if (this.activeWrites) throw new CinemaError("busy");
          const { value } = this.intent;
          this.intent = undefined;
          const client = await this.client(), owner = this.owner();
          if (a.op === "wipe") {
            if (!("cinemaIntent" in value) || value.purpose !== "wipe_cinema" || !auth.member || this.role !== "host") throw unavailable();
            await this.verifyHostAssignment(client, owner);
            const snapshot = await this.snapshotHostWorkIfMounted();
            await client.wipe(owner, value, auth.member.incarnation, true);
            if (snapshot) await this.save({ ...this.disk, hostRestorePending: true });
            await this.keepHostWork(true, true, snapshot);
            await this.purge();
            break;
          }
          if (!("deletionIntent" in value)) throw new CinemaError("challenge_required");
          await this.verifyHostAssignment(client, owner);
          const snapshot = await this.snapshotHostWorkIfMounted();
          await keepReceipt(this.options, value.receipt, auth.scope);
          this.deletionPending = auth.awaitingDeletion = true;
          await this.save();
          try { await client.deleteAccount(owner, value); }
          catch (error) {
            if (needsUpgrade(error)) throw error;
            if (!transient(error)) {
              await clearReceipt(this.options);
              this.deletionPending = false;
              delete auth.awaitingDeletion;
              await this.save();
              throw error;
            }
            // A lost response is not proof of receipt. Recover only by the
            // independent receipt, never repeat a destructive call.
            try {
              await receiptStatus(this.options, false);
            } catch (receiptError) {
              if (needsUpgrade(receiptError)) throw receiptError;
              if (receiptError instanceof SyncHttpError && receiptError.status === 401) {
                await clearReceipt(this.options);
                this.deletionPending = false;
                delete auth.awaitingDeletion;
                await this.save();
                throw new CinemaError("receipt_unavailable", 404);
              }
              throw receiptError;
            }
          }
          if (snapshot) await this.save({ ...this.disk, hostRestorePending: true });
          await this.keepHostWork(true, true, snapshot);
          await this.purge();
          return { deletion: "queued" };
        } finally {
          this.destructiveInFlight = false;
        }
      }
    }
    return {};
  }

  async maySchedule() {
    const { access, mayRunCinemaJobs } = await this.decision();
    if (!this.attached) return !this.legacy;
    return !this.auth?.draining && (mayRunCinemaJobs || (access.view === "solo" && access.scope === "current-host"));
  }

  async gate(runId?: string) {
    await this.start();
    const origin = {
      partition: this.partitionId,
      scope: this.auth ? this.viewScope() : undefined,
      signal: this.bucket.signal,
    };
    // Refresh rotates the data bearer. A concurrent patrol admission must
    // not revoke that fresh grant by checking an obsolete token and retrying.
    return this.exclusive(() => this.checkGate(runId, origin));
  }

  private async checkGate(runId?: string, origin?: { partition: string | undefined; scope: string | undefined; signal: AbortSignal }) {
    const captured = origin ?? {
      partition: this.partitionId,
      scope: this.auth ? this.viewScope() : undefined,
      signal: this.bucket.signal,
    };
    const stale = () => captured.signal.aborted || this.partitionId !== captured.partition ||
      (this.auth ? this.viewScope() : undefined) !== captured.scope;
    if (stale()) return false;
    if (!this.attached) return !this.legacy;
    if (this.role !== "host" || this.auth?.draining || this.disk.phase !== "mounted") return false;
    try {
      if (runId && this.db && await this.db.repo.getSyncStateRecord!({
        accountId: this.profile, coll: "retired_run", logicalKey: runId,
      })) return false;
      const { decision, now } = this.inspect();
      if (decision.access.view === "solo" && decision.access.scope === "current-host") {
        // A previously queued cinema order must not become a local run
        // when its host loses the connection or its pass expires.
        if (runId && this.db) {
          const config = objectValue(await this.db.repo.getAccountSetting(this.profile, CONFIG_KEY));
          if (Object.values(objectValue(config.heldTickets)).some(item => objectValue(item).workflowRunId === runId)) return false;
        }
        return !stale();
      }
      if (!decision.mayRunCinemaJobs) return false;
      const ctx = await this.context();
      if (runId && !await checkOrder(await hostOrders(ctx, t => this.execute(t)), runId, now)) return false;
      // The worker awaits the sweep, so a quiet acquisition may see no regular
      // replica tick. Renew only a still-authorized host's half-spent ticket.
      if (!runId && this.ticket && this.ticket.expiresAt - now <= WRITE_TTL / 2) {
        this.ticket = await hostTicket(ctx);
        return !stale() && !!this.ticket && await this.maySchedule();
      }
      const status = await ctx.client.status();
      if (stale()) return false;
      return status.incarnation === ctx.grant.incarnation && status.serverTime < (this.ticket?.expiresAt ?? 0) &&
        this.epoch === ctx.grant.hostEpoch && await this.maySchedule();
    } catch (err) {
      if (!stale() && !this.auth?.draining && !retryable(err)) {
        await this.failure(err, captured.scope);
        // failure() itself invalidates bucket.signal when transitioning to locked
        // (e.g. needs-host / expired). Keep refreshing for the same partition/scope
        // so an online role change (such as host takeover) immediately fetches the
        // new signed grant instead of remaining stuck on the old role.
        const sameMember = !this.stopped && this.partitionId === captured.partition &&
          (this.auth ? this.viewScope() : undefined) === captured.scope;
        if (sameMember && !needsUpgrade(err) && !transient(err) && this.auth?.member) {
          await this.refresh().catch(() => false);
        }
      }
      return false;
    }
  }

  /** A failed token write may still be retried on this host. Do not hand
   * the next host a spent grant. Leaving or revocation still aborts it. */
  holdCredentialHandoff() {
    if (this.stopped || this.auth?.draining || this.destructiveInFlight) throw new CinemaError("busy");
    this.pendingDriveCredentials++;
    return () => { this.pendingDriveCredentials--; };
  }

  // Explicit handoff, leave and deletion already wait for active drive
  // writes. A single-use grant remains in flight through its durable write.
  async duringCredentialRotation<T>(invoke: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.stopped || signal.aborted || this.destructiveInFlight || this.auth?.draining) throw new CinemaError("busy");
    ++this.activeWrites;
    ++this.activeCredentialRotations;
    const task = invoke();
    this.activeWriteTasks.add(task);
    try { return await task; }
    finally {
      this.activeWriteTasks.delete(task);
      --this.activeCredentialRotations;
      --this.activeWrites;
    }
  }

  async write<T>(invoke: () => Promise<T>, signal: AbortSignal, runId?: string): Promise<T> {
    if (this.stopped || this.destructiveInFlight || signal.aborted || !await this.gate(runId) ||
        this.stopped || signal.aborted || this.destructiveInFlight) {
      throw new CinemaError("write_ticket_required", 403);
    }
    ++this.activeWrites;
    const task = invoke();
    this.activeWriteTasks.add(task);
    try { return await task; }
    finally {
      this.activeWriteTasks.delete(task);
      --this.activeWrites;
    }
  }

  async route<T extends LocalAcquisitionResult>(driveKey: string, order: AcquisitionOrder, run: () => Promise<T>) {
    const { decision, now } = this.inspect();
    if (decision.access.view === "solo" && decision.access.scope === "current-host" && !this.auth?.draining) return run();
    if (!decision.mayDispatch) throw unavailable();
    if (this.role !== "host") {
      const scope = this.viewScope();
      const ctx = await this.context();
      try {
        const host = this.auth?.devices?.find(d => d.slot === ctx.grant.ownerSlot && d.role === "host");
        return await dispatchRequest(ctx, driveKey, order, now, host);
      } catch (err) {
        if (needsUpgrade(err)) {
          await this.pauseForUpgradeIfCurrent(scope);
        }
        throw err;
      }
    }
    if (!await this.gate()) throw unavailable();
    const ctx = await this.context();
    return routeOrder(await hostOrders(ctx, t => this.execute(t)), driveKey, order, run);
  }

  async registerLogin(row: UpsertConnectedStorageInput) {
    const { decision, hostExpired } = await this.currentAccess();
    if (!this.attached) {
      if (!permits(decision)) throw unavailable();
      return this.options.local.upsertConnectedStorage(row);
    }
    if (!this.db || (decision.access.view !== "cinema" && !hostExpired)) {
      throw unavailable();
    }
    const db = this.db.repo;
    const key = portableDriveKey(row.provider, row.providerUid);
    if (!key || !this.auth?.member || row.accountId !== this.profile || !hasUsableCredential(row.provider, row.payload)) throw unavailable();
    const modes = objectValue(await db.getAccountSetting(this.profile, DRIVE_MODES_KEY)) as DriveModes;
    for (const tag of sharedLoginWitnesses(this.profile, key, row.payload)) {
      if (await db.getSyncStateRecord!(tag)) throw new CinemaError("independent_login_required", 403);
    }
    if (!Object.hasOwn(modes, key) && !Object.hasOwn(modes, row.id)) {
      const existing = await db.findConnectedStorageByUid(row.provider, row.providerUid);
      if (!existing) {
        modes[key] = "local_override";
        await db.setAccountSetting(this.profile, DRIVE_MODES_KEY, JSON.stringify(modes));
      }
    }
    const mode = credentialMode(modes, row.id, key);
    if (mode !== "local_override" && this.role !== "host") throw unavailable();
    const previous = await this.options.local.findConnectedStorageByUid(row.provider, row.providerUid);
    if (previous && previous.accountId !== row.accountId) throw unavailable();
    const device = this.auth.member.slot;
    const now = this.inspect().now || Date.now();
    const credentialRef = wireHash(JSON.stringify(["local", device, key]));
    const local = { ...row, ...(previous ? { id: previous.id, rootCid: previous.rootCid, moviesCid: previous.moviesCid,
      tvCid: previous.tvCid, animeCid: previous.animeCid, createdAt: previous.createdAt } :
      { id: "cs_" + newKeyId().slice(0, 16), rootCid: null, tvCid: null, moviesCid: null, animeCid: null }) };
    await this.options.local.upsertConnectedStorage(local);
    this.auth.localDrives = true;
    await db.upsertConnectedStorage(row);
    await db.upsertSyncStateRecord!(originRow(this.profile, { key, coll: "drive", sourceDevice: device, mode,
      sourceRevision: String(now), credentialRef, origin: "local" }, now));
  }

  async schedule(times: readonly string[]) {
    await this.start();
    const signal = this.signal;
    return this.exclusive(async () => {
      if (signal.aborted || !await this.checkGate() || !this.ticket) return null;
      if (JSON.stringify(this.ticket.times) !== JSON.stringify(times)) {
        this.ticket = await hostTicket(await this.context(), { times });
      }
      const member = this.auth?.member;
      if (!member || !this.ticket) return null;
      return { vaultId: member.vaultId, deviceId: member.slot, generation: member.hostEpoch,
        times, completed: this.ticket.completed ?? null };
    });
  }
  async completeSchedule(expected: { vaultId: string; deviceId: string; generation: number }, date: string, slots: string[]) {
    await this.start();
    return this.exclusive(async () => {
      const member = this.auth?.member;
      if (!member || member.vaultId !== expected.vaultId || member.slot !== expected.deviceId ||
          member.hostEpoch !== expected.generation || !await this.checkGate() || !this.ticket) return false;
      if (this.ticket.completed && this.ticket.completed.date > date) return true;
      this.ticket = await hostTicket(await this.context(), { completed: { date, slots } });
      return !!this.ticket;
    });
  }
  async close() {
    this.stopped = true;
    clearTimeout(this.cutoff);
    this.invalidate();
    this.lifecycle.abort();
    await Promise.allSettled([
      this.started,
      this.pending,
      this.controlTouchInFlight,
      ...this.activeWriteTasks,
      ...this.subtitleDrains,
      ...this.subtitleWrites,
    ]);
    await Promise.allSettled([
      this.pending,
      ...this.activeWriteTasks,
      ...this.subtitleDrains,
      ...this.subtitleWrites,
    ]);
    this.installKey?.fill(0);
    await this.unmount();
  }
}
