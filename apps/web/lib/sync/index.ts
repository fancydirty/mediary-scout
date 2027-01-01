import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { isDemoMode } from "../demo-mode";
import type { SyncActionResult, SyncStatusSnapshot } from "../sync-types";
import { credentialEpoch, credentialMode, drivePolicy, DRIVE_MODES_KEY, hasUsableCredential, objectValue,
  portableDriveKey, type DriveModes } from "./drive-policy";
import { managedFor } from "./v2-access";
import { WRITE_TTL } from "./v2-host";
import { getCinemaRole } from "./access";
import { buildRoster } from "./roster";
import { CLIENT_UPGRADE_MESSAGE } from "./device-summary";
import { CONFIG_KEY } from "./projection";
import {
  localTicket, QUARANTINED_ACQUISITION_MESSAGE, ticketKeyFor, viewOrders, type AcquisitionOrder,
  type AcquisitionRefusal, type LocalAcquisitionResult, type RemoteAcquisitionReceipt,
} from "./acquisition-router";
import { ticketCoversOrder, titleLogicalKey, toMediaNamespace } from "@media-track/workflow/sync";

export const PATROL_LEASE_TTL_MS = WRITE_TTL;
const TICK_INTERVAL_MS = 15_000;
const IDLE_HOST_INTERVAL_MS = 30_000;
interface AccountContext { accountId: string; repo: WorkflowRepository }
const mutexes = new Map<string, Promise<unknown>>();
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

async function serviceFor(ctx: AccountContext) {
  const service = managedFor(ctx.repo);
  await service?.start();
  return service;
}

async function modesOf({ repo, accountId }: AccountContext) {
  return objectValue(await repo.getAccountSetting(accountId, DRIVE_MODES_KEY)) as DriveModes;
}

/** Internal Cue / acquisition facts only. The shell uses deviceSummary and
 * never reads the full ledger or issues an extra network observation. */
export async function getSyncStatusSnapshot(accountId?: string): Promise<SyncStatusSnapshot> {
  const ctx = await context(accountId);
  const { repo } = ctx;
  const service = await serviceFor(ctx);
  const state = await service?.summary();
  const enabled = !!state?.enabled && state.access.view !== "locked";
  const config = enabled ? objectValue(await repo.getAccountSetting(ctx.accountId, CONFIG_KEY)) : {};
  const deviceId = String(config.deviceId ?? "");
  const hostId = state?.devices?.find(d => d.role === "host")?.slot;
  const roster = enabled && state ? buildRoster(state) : null;
  const rows = enabled ? await repo.listSyncStateRecords?.(ctx.accountId) ?? [] : [];
  const modes = enabled ? await modesOf(ctx) : {};
  const at = state?.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : null;
  const role = state?.role ?? "standalone";
  const deadline = service?.writeDeadline;
  const evicted = state?.access.view === "locked" && state.access.cause === "removed";
  return {
    enabled, deviceId, deviceLabel: state?.localLabel ?? "", role: role === "host" ? "primary" : "follower",
    cinemaRole: state?.access.view === "locked" ? "quarantined" : role, vaultId: typeof config.vaultId === "string" ? config.vaultId : null,
    cursor: Number(config.cursor ?? 0), lastSyncAt: at, lastSyncResult: at ? { ...service?.lastCycle, at, ok: !!state?.online,
      ...(state?.upgradeRequired && { message: CLIENT_UPGRADE_MESSAGE }) } : null,
    patrolLease: { holderDeviceId: hostId ?? null, holderIsSelf: role === "host", expiresAtMs: deadline ?? null, active: !!deadline },
    drives: enabled ? (await repo.listConnectedStorages(ctx.accountId)).map(d => drivePolicy(d, modes)) : [],
    ...(hostId ? { cinema: { hostId, rev: state!.epoch!, standbyIds: [], times: [] } } : {}),
    ...(state?.serverNow !== undefined ? { serverNow: service?.estimatedServerNow() ?? state.serverNow } : {}),
    ...(roster ? { group: roster.group, orders: viewOrders(rows, roster.roster, state!.serverNow) } : {}),
    ...(evicted ? { notice: { kind: "evicted", byLabel: null, at: new Date(state.serverNow).toISOString(), quarantined: true } } : {}),
  };
}

export async function routeMediarySyncAcquisition<T extends LocalAcquisitionResult>(input: {
  accountId: string; repo?: WorkflowRepository; storageId?: string | null; prepare: () => AcquisitionOrder | null | Promise<AcquisitionOrder | null>;
  runLocal: () => Promise<T>;
}): Promise<T | RemoteAcquisitionReceipt | AcquisitionRefusal> {
  const ctx = await context(input.accountId, input.repo);
  return serial(ctx.accountId, async () => {
    const service = await serviceFor(ctx);
    if (!service?.attached) return await getCinemaRole(ctx.accountId, ctx.repo) === "standalone" ? input.runLocal()
      : { status: "unsupported", message: QUARANTINED_ACQUISITION_MESSAGE };
    if (await getCinemaRole(ctx.accountId, ctx.repo) === "quarantined") {
      return { status: "unsupported", message: QUARANTINED_ACQUISITION_MESSAGE };
    }
    try {
      const order = await input.prepare();
      if (!order) return { status: "unsupported", message: "无法识别要处理的影片。" };
      const explicitStorageId = input.storageId?.trim() || null;
      const defaultMode = explicitStorageId ? "explicit" : "auto";
      const targetMode = order.op === "replace" ? "explicit" : (order.targetMode ?? defaultMode);
      const storages = await ctx.repo.listConnectedStorages(ctx.accountId);
      const runtime = await import("../workflow-runtime");
      const workspace = await runtime.resolveQueueStorage(ctx.accountId, targetMode === "explicit" ? explicitStorageId : null, ctx.repo);
      if (workspace.unknown) {
        return { status: "unsupported", message: "暂时无法确认网盘状态，请稍后重试。" };
      }
      let drive = storages.find(d => d.id === workspace.id);
      if (targetMode === "auto") {
        const isHost = service.role === "host";
        const isEligibleCarrier = (d: (typeof storages)[number]) =>
          Boolean(portableDriveKey(d.provider, d.providerUid)) &&
          (isHost ? d.status === "active" && hasUsableCredential(d.provider, d.payload) : d.status !== "frozen");
        const orderTitleKey = titleLogicalKey(toMediaNamespace(order.target.mediaType), order.target.tmdbId);
        const occupiedDrives = new Set<string>();
        if (order.op !== "replace" && ctx.repo.listSyncStateRecords) {
          for (const row of await ctx.repo.listSyncStateRecords(ctx.accountId)) {
            const ticket = localTicket(row);
            if (!ticket || ticket.op === "replace" || ticket.titleKey !== orderTitleKey) continue;
            if (ticket.state !== "queued" && ticket.state !== "claimed") continue;
            if (!ticketCoversOrder(ticket, order)) occupiedDrives.add(ticket.driveKey);
          }
        }
        const currentKey = drive && portableDriveKey(drive.provider, drive.providerUid);
        const eligibleDrives = storages.filter(isEligibleCarrier);
        if (!drive || !isEligibleCarrier(drive) || (currentKey && occupiedDrives.has(currentKey))) {
          drive = eligibleDrives.find(d => {
            const key = portableDriveKey(d.provider, d.providerUid);
            return Boolean(key && !occupiedDrives.has(key));
          }) ?? eligibleDrives[0]
            ?? (!isHost ? storages.find(d => d.status !== "frozen" && Boolean(portableDriveKey(d.provider, d.providerUid))) : drive);
        }
      }
      const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
      if (!driveKey) return { status: "unsupported", code: "drive_not_on_primary", message: "找不到这项任务对应的网盘，请先连接网盘。" };
      return await service.route(driveKey, { ...order, targetMode }, input.runLocal);
    } catch {
      return { status: "unsupported", message: "请先联网确认影院主机和同步状态。" };
    }
  });
}

export async function isMediarySyncAcquisitionHeldByPeer(accountId: string, storageId: string | null, target: AcquisitionOrder["target"]): Promise<boolean> {
  const ctx = await context(accountId);
  const service = await serviceFor(ctx);
  if (!service?.attached) return await getCinemaRole(accountId, ctx.repo) !== "standalone";
  if (!await service.gate()) return true;
  const drive = (await ctx.repo.listConnectedStorages(accountId)).find(d => d.id === storageId);
  const driveKey = drive && portableDriveKey(drive.provider, drive.providerUid);
  if (!driveKey || target.tmdbId < 1) return false;
  const key = ticketKeyFor(driveKey, target);
  const ticket = localTicket(await ctx.repo.getSyncStateRecord?.({ accountId, coll: "lease", logicalKey: key }) ?? undefined);
  return ticket?.state === "claimed" || ticket?.state === "queued";
}

export async function runMediarySyncNow(accountId?: string, options?: { primaryOnly?: boolean; replicaOnly?: boolean }): Promise<SyncActionResult> {
  try {
    const ctx = await context(accountId);
    const service = await serviceFor(ctx);
    if (!service?.attached || isDemoMode() || (options?.primaryOnly && service.role !== "host")) {
      return { ok: false, code: "not_enabled", message: "此设备未启用这项同步操作。" };
    }
    const result = await service.action({ op: options?.replicaOnly ? "check" : "sync", useSession: true });
    if (result.upgradeRequired) return { ok: false, code: "client_upgrade_required", message: CLIENT_UPGRADE_MESSAGE };
    if (result.access.view !== "cinema" || !result.online) return { ok: false, code: "recheck", message: "请联网确认同步状态。" };
    return { ok: true, status: await getSyncStatusSnapshot(ctx.accountId) };
  } catch { return { ok: false, code: "sync_failed", message: "同步未完成，请稍后重试。" }; }
}

let keepaliveInFlight: Promise<unknown> | undefined;

export async function runMediarySyncTickIfDue(): Promise<void> {
  if (isDemoMode()) return;
  if (tickInFlight) return tickInFlight;
  const now = Date.now();
  const elapsed = now - tickCheckedAt;
  if (elapsed >= 0 && elapsed < TICK_INTERVAL_MS) return;
  const task = (async () => {
    const service = await serviceFor(await context(DEFAULT_ACCOUNT_ID));
    // Slow only a healthy host with no online peers. Explicit sync, playback
    // checkpoints and subtitle pokes bypass this background throttle.
    if (elapsed >= 0 && elapsed < IDLE_HOST_INTERVAL_MS && service?.idleHost) return;
    tickCheckedAt = now;
    if (service?.attached && service.role !== "standalone") {
      if (service.role === "host" && !keepaliveInFlight) {
        // Keep rotating-token probes off the critical sync path so slow/flaky
        // cloud APIs never delay regular progress/library synchronization.
        const keepaliveTask = import("../workflow-runtime")
          .then(({ keepaliveRotatingDriveTokens }) => keepaliveRotatingDriveTokens(DEFAULT_ACCOUNT_ID))
          .catch(() => undefined);
        keepaliveInFlight = keepaliveTask;
        void keepaliveTask.finally(() => {
          if (keepaliveInFlight === keepaliveTask) keepaliveInFlight = undefined;
        });
      }
      await service.action({ op: "sync", useSession: true });
    }
  })();
  tickInFlight = task;
  try { await task; } finally { if (tickInFlight === task) tickInFlight = undefined; }
}

export interface CinemaSchedule {
  vaultId: string;
  deviceId: string;
  generation: number;
  times: readonly string[];
  completed: { date: string; slots: readonly string[] } | null;
}

export async function getCinemaSchedule(): Promise<CinemaSchedule | null> {
  const ctx = await context(DEFAULT_ACCOUNT_ID);
  const service = await serviceFor(ctx);
  return service?.attached ? service.schedule(await (await import("../workflow-runtime")).getDailySweepTimes(ctx.repo)) : null;
}

export async function completeCinemaSchedule(schedule: CinemaSchedule, date: string, slots: string[]): Promise<boolean> {
  const service = await serviceFor(await context(DEFAULT_ACCOUNT_ID));
  return service?.attached ? service.completeSchedule({
    vaultId: schedule.vaultId,
    deviceId: schedule.deviceId,
    generation: schedule.generation,
  }, date, slots) : false;
}

type PatrolGate = { allowed: true; leaseDeadlineMs?: number } | { allowed: false; reason: "not_primary" };
export async function canCurrentDeviceRunScheduledPatrol(accountId = DEFAULT_ACCOUNT_ID): Promise<PatrolGate> {
  const ctx = await context(accountId);
  const service = await serviceFor(ctx);
  const allowed = service?.attached ? await service.gate() : await getCinemaRole(accountId, ctx.repo) === "standalone";
  if (!allowed) return { allowed: false, reason: "not_primary" };
  const deadline = service?.writeDeadline;
  // Offline access to the working library cannot turn a shared patrol into
  // an independent sweep while another host may be taking over.
  if (service?.attached && deadline === undefined && !(await service.summary()).hostExpired) {
    return { allowed: false, reason: "not_primary" };
  }
  return deadline ? { allowed: true, leaseDeadlineMs: deadline } : { allowed: true };
}

export async function isMediarySyncFollower(accountId = DEFAULT_ACCOUNT_ID, repo?: WorkflowRepository): Promise<boolean> {
  const ctx = await context(accountId, repo);
  const service = await serviceFor(ctx);
  return service?.attached ? !await service.maySchedule() : await getCinemaRole(accountId, ctx.repo) !== "standalone";
}

export async function isMediarySyncQuarantined(accountId?: string, repo?: WorkflowRepository): Promise<boolean> {
  const ctx = await context(accountId, repo);
  return await getCinemaRole(ctx.accountId, ctx.repo) === "quarantined";
}

export async function isMediarySyncEnabled(accountId: string, repo?: WorkflowRepository) {
  return !!(await serviceFor(await context(accountId, repo)))?.attached;
}

export function canStartMediarySyncWorkflowRun(accountId: string, workflowRunId: string): Promise<boolean> {
  return serial(accountId, () => canStartMediarySyncWorkflowRunUnderLock(accountId, workflowRunId));
}

export async function canStartMediarySyncWorkflowRunUnderLock(accountId: string, workflowRunId: string) {
  const ctx = await context(accountId);
  const service = await serviceFor(ctx);
  return service?.attached ? service.gate(workflowRunId) : await getCinemaRole(accountId, ctx.repo) === "standalone";
}

export async function tryRefreshDriveCredentialFromSyncBeforeFreeze(storageId: string, failedEpoch?: number, source?: AccountContext): Promise<boolean> {
  if (isDemoMode()) return false;
  try {
    const ctx = source ?? await context(DEFAULT_ACCOUNT_ID);
    const service = await serviceFor(ctx);
    if (!service?.attached) return false;
    const { repo, accountId } = ctx;
    const drive = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
    if (!drive || credentialMode(await modesOf(ctx), storageId, portableDriveKey(drive.provider, drive.providerUid)) !== "synced") return false;
    const epoch = failedEpoch ?? credentialEpoch(drive.payload);
    if (credentialEpoch(drive.payload) > epoch && hasUsableCredential(drive.provider, drive.payload)) return true;
    await service.action({ op: "sync" });
    const current = (await repo.listConnectedStorages(accountId)).find(row => row.id === storageId);
    return !!current && credentialEpoch(current.payload) > epoch && hasUsableCredential(current.provider, current.payload);
  } catch { return false; }
}
