import {
  ACQUIRE_TICKET_RENEW_AT_MS, ACQUIRE_TICKET_TTL_MS, DISPATCH_GRACE_MS,
  acquireTicketLogicalKey, casLeaseRecord, generateClaimNonce, isHlc, isTicketClaimLive, parseAcquireTicket,
  planOrder, rankExecutors, ticketCoversOrder, titleLogicalKey, toMediaNamespace,
  type AcquireOp, type AcquireTicketPayload, type AcquireTicketTarget, type CasLeaseOutcome,
  type RosterDevice, type SyncEnvelope, type SyncVaultStatus, type TicketOutcomeCode,
} from "@media-track/workflow/sync";
import type { SyncStateRow, WorkflowRepository } from "@media-track/workflow";
import type { SyncOrderView } from "../sync-types";
import { portableDriveKey } from "./drive-policy";

export type AcquisitionUnavailableCode =
  | "no_primary"
  | "no_connector_in_group"
  | "drive_not_on_primary"
  | "host_upgrade_required";
type Peer = { deviceId: string; label: string };
export type RemoteAcquisitionReceipt =
  | { status: "dispatched_to_peer"; peer: Peer; ticketKey: string }
  | { status: "queued_waiting_for_peer"; waitingFor: { label: string; lastSeenAt: number | null }[]; ticketKey: string }
  | { status: "already_running_on_peer"; peer: Peer; since: number }
  | { status: "already_queued"; ticketKey: string };
export type AcquisitionRefusal = { status: "unsupported"; message: string; code?: AcquisitionUnavailableCode };
export type LocalAcquisitionResult =
  | { status: "queued" | "already_running" | "already_completed" | "already_tracked" | "not_tracked" | "retried" | "not_retriable"; workflowRunId: string | null }
  | { status: "unsupported"; message: string; code?: string };

export function isRemoteAcquisitionReceipt(result: { status: string }): result is RemoteAcquisitionReceipt {
  return result.status === "dispatched_to_peer" || result.status === "queued_waiting_for_peer" ||
    result.status === "already_running_on_peer" || result.status === "already_queued";
}

export function describeAcquisitionReceipt(receipt: RemoteAcquisitionReceipt): string {
  switch (receipt.status) {
    case "dispatched_to_peer": return `已交给主处理设备「${receipt.peer.label}」处理。`;
    case "queued_waiting_for_peer": return "主处理设备当前离线，已排入同步组队列，上线后自动接手。";
    case "already_running_on_peer": return `设备「${receipt.peer.label}」正在处理中，无需重复提交。`;
    case "already_queued": return "这项任务已在同步组队列中，无需重复提交。";
  }
}

export const QUARANTINED_ACQUISITION_MESSAGE = "这台设备已被移出同步组，请先在「设置 → 多端同步」中恢复为本机独立使用或重新加入同步组。";
export const HOST_UPGRADE_REQUIRED_MESSAGE = "主机需要更新后才能自动选盘，或先指定目标网盘。";
const unavailable: Record<AcquisitionUnavailableCode, string> = {
  no_primary: "同步组里还没有主处理设备，请先将常开的那台电脑或主路由设为「主处理设备」。",
  no_connector_in_group: "同步组的主处理设备尚未配置可用的资源连接器。",
  drive_not_on_primary: "主处理设备尚未连接该网盘或缺少对应搜索渠道。",
  host_upgrade_required: HOST_UPGRADE_REQUIRED_MESSAGE,
};

export interface AcquisitionOrder {
  op: AcquireOp;
  target: AcquireTicketTarget;
  targetMode?: "auto" | "explicit";
  note?: string;
  /** An idle scan can continue work that was interrupted, but must not retry a terminal order. */
  automatic?: boolean;
}

export interface HeldTicket {
  rev: number; hlc: string; claimNonce: string; workflowRunId: string | null; localDeadlineMs: number;
  retryAfterRefresh?: true;
}

/** A replace claim failed to refresh its message before making any local writes. */
export class RetryUnstartedOrderError extends Error {}

interface LeaseRow { row?: SyncStateRow | undefined; ticket: AcquireTicketPayload | null }
type CasSuccess = Extract<CasLeaseOutcome, { ok: true }>;
export interface OrderRuntime {
  repo: WorkflowRepository;
  accountId: string;
  deviceId: string;
  deviceLabel: string;
  roster: readonly RosterDevice[];
  canFinishHeld?: boolean;
  hostEpoch?: number;
  request?: { id: string; by: string };
  connection: Pick<Parameters<typeof casLeaseRecord>[0], "client" | "keys" | "deviceId">;
  status: () => Promise<SyncVaultStatus>;
  held: () => Promise<Record<string, HeldTicket>>;
  saveHeld: (key: string, held: HeldTicket) => Promise<void>;
  forgetHeld: (key: string, claimNonce: string) => Promise<void>;
  remember: (key: string, envelope: SyncEnvelope, rev: number, held?: HeldTicket) => Promise<void>;
  execute: (ticket: AcquireTicketPayload) => Promise<LocalAcquisitionResult>;
}

export function ticketKeyFor(driveKey: string, target: Pick<AcquireTicketTarget, "mediaType" | "tmdbId">) {
  return acquireTicketLogicalKey(driveKey, titleLogicalKey(toMediaNamespace(target.mediaType), target.tmdbId));
}

function localLeaseEnvelope(row?: SyncStateRow): SyncEnvelope | null {
  if (row?.coll !== "lease" || !row.logicalKey.startsWith("acquire:")) return null;
  try { return JSON.parse(row.envelopeJson) as SyncEnvelope | null; }
  catch { return null; }
}

export function localTicket(row?: SyncStateRow): AcquireTicketPayload | null {
  const envelope = localLeaseEnvelope(row);
  const ticket = envelope && parseAcquireTicket(envelope);
  if (!ticket) return null;
  try { return row?.logicalKey === ticketKeyFor(ticket.driveKey, ticket.target) ? ticket : null; }
  catch { return null; }
}

async function records(runtime: Pick<OrderRuntime, "repo" | "accountId">) {
  return await runtime.repo.listSyncStateRecords?.(runtime.accountId) ?? [];
}

/** All contenders, including idle replacement scans, use this one revision CAS.
 * A conflict returns the authoritative encrypted row; never retry a stale decision. */
async function changeTicket<T>(runtime: OrderRuntime, key: string, decide: (context: {
  ticket: AcquireTicketPayload | null; now: number;
}) => { result: T } | { write: AcquireTicketPayload; hold?: boolean }, initial?: { row: SyncStateRow; ticket: AcquireTicketPayload }):
Promise<{ result: T } | { updated: AcquireTicketPayload; receipt: CasSuccess }> {
  const row = initial?.row ?? (await records(runtime)).find(r => r.coll === "lease" && r.logicalKey === key);
  const seed: LeaseRow = { row, ticket: initial?.ticket ?? localTicket(row) };
  let expectedRev = seed.row?.remoteRev ?? 0;
  const previousClock = localLeaseEnvelope(seed.row)?.hlc;
  let hlc = isHlc(previousClock) ? previousClock : null;
  let ticket = seed.ticket;
  const status = await runtime.status();
  let now = status.serverTime, incarnation = status.incarnation ?? null;
  for (let round = 0; round < 5; round++) {
    const decision = decide({ ticket, now });
    if ("result" in decision) return decision;
    const next = runtime.hostEpoch === undefined ? decision.write :
      { ...decision.write, hostEpoch: runtime.hostEpoch, orderId: decision.write.requestId };
    const receipt = await casLeaseRecord({ ...runtime.connection, logicalKey: key, expectedRev, next: { payload: next },
      prevHlc: hlc, serverTimeHint: now, expectedIncarnation: incarnation });
    if (receipt.ok) {
      const held = decision.hold ? {
        rev: receipt.rev, hlc: receipt.hlc, claimNonce: decision.write.claimNonce!, workflowRunId: null,
        localDeadlineMs: receipt.requestStartedAt + Math.max(0, decision.write.expiresAt! - receipt.serverTime),
      } : undefined;
      await runtime.remember(key, { logicalKey: key, hlc: receipt.hlc, deviceId: runtime.deviceId, deleted: false, payload: next }, receipt.rev, held);
      return { updated: next, receipt };
    }
    now = receipt.serverTime;
    incarnation = receipt.incarnation;
    expectedRev = receipt.current?.rev ?? 0;
    hlc = receipt.current?.envelope.hlc ?? hlc;
    ticket = receipt.current ? parseAcquireTicket(receipt.current.envelope) : null;
    if (receipt.current) await runtime.remember(key, receipt.current.envelope, receipt.current.rev);
  }
  throw new Error("Acquisition order revision kept changing");
}

function claim(ticket: AcquireTicketPayload, deviceId: string, now: number): AcquireTicketPayload {
  return { ...ticket, state: "claimed", holderDeviceId: deviceId, claimNonce: generateClaimNonce(),
    expiresAt: now + ACQUIRE_TICKET_TTL_MS, attempt: ticket.attempt + 1 };
}

function queued(ticket: AcquireTicketPayload): AcquireTicketPayload {
  return { ...ticket, state: "queued", targetDeviceId: null, holderDeviceId: null, claimNonce: null, expiresAt: null };
}

function terminal(ticket: AcquireTicketPayload, state: "done" | "failed" | "cancelled", outcome?: AcquireTicketPayload["outcome"]): AcquireTicketPayload {
  return { ...ticket, state, holderDeviceId: null, claimNonce: null, expiresAt: null, ...(outcome ? { outcome } : {}) };
}

const matches = (ticket: AcquireTicketPayload | null, runtime: OrderRuntime, nonce: string): ticket is AcquireTicketPayload =>
  !!ticket && sameOrderEpoch(runtime, ticket) && ticket.state === "claimed" && ticket.holderDeviceId === runtime.deviceId && ticket.claimNonce === nonce;

function sameOrderEpoch(runtime: OrderRuntime, ticket: AcquireTicketPayload) {
  const bound = ticket as AcquireTicketPayload & { hostEpoch?: number; orderId?: string };
  return runtime.hostEpoch === undefined || (bound.hostEpoch === runtime.hostEpoch && bound.orderId === ticket.requestId);
}

async function settle(runtime: OrderRuntime, key: string, nonce: string, state: "done" | "failed", code: TicketOutcomeCode,
  message: string, workflowRunId?: string | null, actualDriveKey?: string) {
  const result = await changeTicket(runtime, key, ({ ticket, now }) => matches(ticket, runtime, nonce)
    ? { write: terminal(ticket, state, { code, message, at: now, ...(workflowRunId !== undefined ? { workflowRunId } : {}),
        ...(actualDriveKey ? { actualDriveKey } : {}) }) }
    : { result: false });
  await runtime.forgetHeld(key, nonce);
  return "updated" in result;
}

async function requeueHeldOrder(runtime: OrderRuntime, key: string, held: HeldTicket): Promise<void> {
  await changeTicket(runtime, key, ({ ticket }) => matches(ticket, runtime, held.claimNonce)
    ? { write: queued(ticket) } : { result: false });
}

/** A rejected local queue entry is not a failed group order. Remember the
 * return before the network call so an interrupted response is retryable. */
export async function returnUnstartedOrder(runtime: OrderRuntime, key: string, held: HeldTicket) {
  if (!held.retryAfterRefresh) await runtime.saveHeld(key, { ...held, retryAfterRefresh: true });
  await requeueHeldOrder(runtime, key, held);
  if (held.workflowRunId) {
    const snap = await runtime.repo.getWorkflowRunSnapshot(held.workflowRunId, runtime.accountId);
    if (snap?.workflowRun.status === "queued") {
      await runtime.repo.saveWorkflowRunSnapshot({ ...snap, keepCurrentEpisodes: true,
        workflowRun: { ...snap.workflowRun, status: "failed", finishedAt: new Date().toISOString(),
          auditEvents: [...snap.workflowRun.auditEvents, { type: "sync_order_reassigned", message: "任务已退回影院队列。" }] },
      });
    }
  }
  await runtime.forgetHeld(key, held.claimNonce);
}

async function executeClaim<T extends LocalAcquisitionResult>(runtime: OrderRuntime, key: string, ticket: AcquireTicketPayload,
  run: () => Promise<T>): Promise<T> {
  const held = (await runtime.held())[key];
  if (!held || held.claimNonce !== ticket.claimNonce || held.localDeadlineMs <= Date.now()) throw new Error("Acquisition claim expired before execution");
  let result: T;
  try { result = await run(); }
  catch (error) {
    if (error instanceof RetryUnstartedOrderError) {
      // The vault may still be unreachable; record the retry locally before
      // trying to give back the claim on the next successful replica cycle.
      await runtime.saveHeld(key, { ...held, retryAfterRefresh: true });
      throw error.cause;
    }
    await settle(runtime, key, held.claimNonce, "failed", "failed", "未能启动获取任务");
    throw error;
  }
  if ((result.status === "queued" || result.status === "retried" || result.status === "already_running") && result.workflowRunId) {
    await runtime.saveHeld(key, { ...held, workflowRunId: result.workflowRunId });
  } else if (result.status === "already_tracked") {
    await settle(runtime, key, held.claimNonce, "done", "already_tracked", "已在片库中");
  } else if (result.status === "already_completed") {
    // A replicated completion may refer to a run that only exists on its executor.
    await settle(runtime, key, held.claimNonce, "done", "completed", ticket.op === "repair" ? "可播版本已恢复，未重复获取" : "换源已处理", result.workflowRunId ?? undefined);
  } else {
    await settle(runtime, key, held.claimNonce, "failed", "unsupported", result.status === "unsupported" ? result.message : "未能启动获取任务");
  }
  return result;
}

const peerOf = (device: Peer): Peer => ({ deviceId: device.deviceId, label: device.label });

export async function routeOrder<T extends LocalAcquisitionResult>(runtime: OrderRuntime, driveKey: string,
  order: AcquisitionOrder, runLocal: () => Promise<T>): Promise<T | RemoteAcquisitionReceipt | AcquisitionRefusal> {
  const key = ticketKeyFor(driveKey, order.target);
  const titleKey = titleLogicalKey(toMediaNamespace(order.target.mediaType), order.target.tmdbId);
  if (order.op !== "replace" && order.targetMode === "auto") {
    let statusNow: number | undefined;
    for (const row of await records(runtime)) {
      if (row.logicalKey === key) continue;
      const other = localTicket(row);
      if (!other || other.titleKey !== titleKey || other.op === "replace") continue;
      if (other.state !== "queued" && other.state !== "claimed") continue;
      if (!ticketCoversOrder(other, order)) continue;
      if (!sameOrderEpoch(runtime, other)) {
        return { status: "unsupported", message: "上一台主机的任务结果尚未确认，已暂停重复获取。" };
      }
      if (other.state === "claimed") {
        statusNow ??= (await runtime.status()).serverTime;
        if (!isTicketClaimLive(other, statusNow) && !runtime.roster.some(d => d.deviceId === other.holderDeviceId && d.online && d.role === "primary")) {
          return { status: "already_queued", ticketKey: row.logicalKey };
        }
        const holder = runtime.roster.find(d => d.deviceId === other.holderDeviceId);
        return { status: "already_running_on_peer", since: other.requestedAt,
          peer: holder ? peerOf(holder) : { deviceId: other.holderDeviceId!, label: "同步组设备" } };
      }
      return { status: "already_queued", ticketKey: row.logicalKey };
    }
  }
  const plan = planOrder(runtime.deviceId, driveKey, runtime.roster);
  const requestId = runtime.request?.id ?? globalThis.crypto.randomUUID();
  const result = await changeTicket<RemoteAcquisitionReceipt | AcquisitionRefusal>(runtime, key, ({ ticket, now }) => {
    if (ticket && (ticket.state === "queued" || ticket.state === "claimed") && !sameOrderEpoch(runtime, ticket)) {
      return { result: { status: "unsupported", message: "上一台主机的任务结果尚未确认，已暂停重复获取。" } };
    }
    if (ticket?.state === "claimed") {
      // Never replace a claim just because its lease expired. Only the executor
      // reconciler can take it over, and only when the previous holder is offline.
      if (!isTicketClaimLive(ticket, now) && !runtime.roster.some(d => d.deviceId === ticket.holderDeviceId && d.online && d.role === "primary")) {
        return { result: { status: "already_queued", ticketKey: key } };
      }
      const holder = runtime.roster.find(d => d.deviceId === ticket.holderDeviceId);
      return { result: { status: "already_running_on_peer", since: ticket.requestedAt,
        peer: holder ? peerOf(holder) : { deviceId: ticket.holderDeviceId!, label: "同步组设备" } } };
    }
    if (ticket?.state === "queued") return plan.kind === "claim_self"
      ? { write: claim(ticket, runtime.deviceId, now), hold: true }
      : { result: { status: "already_queued", ticketKey: key } };
    if (order.automatic && ticket?.state === "failed") return { result: { status: "unsupported", message: "上次处理未成功，请手动重试。" } };
    if (plan.kind === "no_capable_device") return { result: { status: "unsupported", code: plan.reason, message: unavailable[plan.reason] } };
    const next: AcquireTicketPayload = { kind: "acquire", v: 1, requestId, op: order.op, driveKey,
      ...(order.targetMode !== undefined ? { targetMode: order.targetMode } : {}),
      titleKey, target: order.target,
      ...(order.note ? { note: order.note } : {}), requestedBy: runtime.request?.by ?? runtime.deviceId, requestedAt: now,
      targetDeviceId: plan.kind === "dispatch" ? plan.to.deviceId : null,
      state: "queued", holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0 };
    return plan.kind === "claim_self" ? { write: claim(next, runtime.deviceId, now), hold: true } : { write: next };
  });
  if ("result" in result) return result.result;
  if (result.updated.state === "claimed") {
    if (result.updated.requestId === requestId) return executeClaim(runtime, key, result.updated,
      runtime.request ? () => runtime.execute(result.updated) as Promise<T> : runLocal);
    // The pending order could be a different operation on the same title.
    // Execute its original payload, never substitute the new caller's input.
    const previous = await executeClaim(runtime, key, result.updated, () => runtime.execute(result.updated));
    // An earlier request to add a title can be a no-op on the host. Its
    // terminal receipt must not swallow a concurrent replacement request.
    if (previous.status === "already_tracked" && result.updated.op !== "replace" && (order.op === "replace" || order.op === "repair")) {
      return routeOrder(runtime, driveKey, order, runLocal);
    }
    return { status: "already_queued", ticketKey: key };
  }
  if (plan.kind === "dispatch") return { status: "dispatched_to_peer", peer: peerOf(plan.to), ticketKey: key };
  return { status: "queued_waiting_for_peer", ticketKey: key,
    waitingFor: plan.kind === "queue" ? plan.waitingFor.map(({ label, lastSeenAt }) => ({ label, lastSeenAt })) : [] };
}

/** Publish a synced terminal rejection ticket bound to the original requestId/requestedBy
 * without executing or switching drives. Returns false only if another active request holds the slot. */
export async function publishTerminalRejection(
  runtime: OrderRuntime,
  driveKey: string,
  order: AcquisitionOrder,
  request: { id: string; by: string },
  code: TicketOutcomeCode,
  message: string,
): Promise<boolean> {
  const key = ticketKeyFor(driveKey, order.target);
  const titleKey = titleLogicalKey(toMediaNamespace(order.target.mediaType), order.target.tmdbId);
  const result = await changeTicket(runtime, key, ({ ticket, now }) => {
    if (ticket && (ticket.state === "queued" || ticket.state === "claimed") &&
        (ticket.requestId !== request.id || ticket.requestedBy !== request.by)) {
      return { result: false };
    }
    if (ticket?.state === "failed" && ticket.requestId === request.id && ticket.requestedBy === request.by) {
      return { result: true };
    }
    const next: AcquireTicketPayload = {
      kind: "acquire", v: 1, requestId: request.id, op: order.op, driveKey,
      ...(order.targetMode !== undefined ? { targetMode: order.targetMode } : {}),
      titleKey, target: order.target, ...(order.note ? { note: order.note } : {}),
      requestedBy: request.by, requestedAt: now, targetDeviceId: null,
      state: "failed", holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
      outcome: { code, message, at: now, actualDriveKey: driveKey },
    };
    return { write: next };
  });
  return "updated" in result || result.result;
}

export async function renewHeldTicket(runtime: OrderRuntime, key: string, held: HeldTicket): Promise<HeldTicket | null> {
  const self = runtime.roster.find(device => device.deviceId === runtime.deviceId);
  if (!self || (self.role !== "primary" && !runtime.canFinishHeld) || self.platformKind === "mobile" || self.evictedAt != null) return null;
  const result = await changeTicket(runtime, key, ({ ticket, now }) => matches(ticket, runtime, held.claimNonce) &&
      (isTicketClaimLive(ticket, now) || (self.role === "primary" && self.acquireTargets.some(t => t.driveKey === ticket.driveKey)))
    ? { write: { ...ticket, expiresAt: now + ACQUIRE_TICKET_TTL_MS } }
    : { result: false });
  if (!("updated" in result)) return null;
  const renewed = { ...held, rev: result.receipt.rev, hlc: result.receipt.hlc,
    localDeadlineMs: result.receipt.requestStartedAt + Math.max(0, result.updated.expiresAt! - result.receipt.serverTime) };
  await runtime.saveHeld(key, renewed);
  return renewed;
}

export async function reconcileOrderTickets(runtime: OrderRuntime): Promise<boolean> {
  let publish = false;
  for (const [key, held] of Object.entries(await runtime.held())) {
    if (held.retryAfterRefresh) {
      await returnUnstartedOrder(runtime, key, held);
      continue;
    }
    const snap = held.workflowRunId ? await runtime.repo.getWorkflowRunSnapshot(held.workflowRunId, runtime.accountId) : null;
    const status: string | undefined = snap?.workflowRun.status;
    if (status === "queued" || status === "running") {
      if (status === "queued" && runtime.canFinishHeld === false) {
        await returnUnstartedOrder(runtime, key, held);
        continue;
      }
      if (held.localDeadlineMs - Date.now() >= ACQUIRE_TICKET_RENEW_AT_MS) continue;
      if (await renewHeldTicket(runtime, key, held)) continue;
      // A queued run may not start without this claim. Keep the binding for a
      // running row until admission or settlement: the DB marks it running
      // *before* the admission gate, which must not mistake it for standalone.
      if (status === "queued") await returnUnstartedOrder(runtime, key, held);
    } else if (status === "completed" || status === "succeeded") {
      const landing = snap?.workflowRun.auditEvents.find(e => e.type === "copy_repair_result");
      const storageId = landing?.data?.storageId ?? snap?.connectedStorageId;
      const actualDrive = storageId &&
        (await runtime.repo.listConnectedStorages(runtime.accountId)).find(d => d.id === storageId);
      const actualDriveKey = actualDrive ? portableDriveKey(actualDrive.provider, actualDrive.providerUid) : undefined;
      const restored = snap?.workflowRun.auditEvents.some(e => e.type === "copy_already_restored");
      publish = await settle(runtime, key, held.claimNonce, "done", "completed",
        restored ? "可播版本已恢复，未重复获取" : "已完成获取", held.workflowRunId, actualDriveKey) || publish;
    } else {
      const drive = snap?.connectedStorageId && (await runtime.repo.listConnectedStorages(runtime.accountId)).find(d => d.id === snap.connectedStorageId);
      const actualDriveKey = drive ? portableDriveKey(drive.provider, drive.providerUid) : undefined;
      const code = status === "no_coverage" || snap?.workflowRun.auditEvents.some(e => /no_coverage/.test(e.type)) ? "no_coverage"
        : drive && drive.status === "frozen" ? "drive_frozen" : "failed";
      await settle(runtime, key, held.claimNonce, "failed", code, code === "no_coverage" ? "没有找到合适的片源"
        : code === "drive_frozen" ? "网盘连接已失效" : "获取未完成，请手动重试", held.workflowRunId, actualDriveKey);
    }
  }
  const self = runtime.roster.find(d => d.deviceId === runtime.deviceId);
  if (self?.role !== "primary" || self.platformKind === "mobile" || self.evictedAt != null || !self.acquireTargets.length) return publish;
  const heldMap = await runtime.held();
  for (const row of await records(runtime)) {
    const pending = localTicket(row);
    if (!pending || (pending.state !== "queued" && pending.state !== "claimed")) continue;
    // An expired claim is not evidence that the drive rejected its request.
    // Preserve the old receipt for reconciliation instead of retrying on a
    // different host with a new epoch.
    if (!sameOrderEpoch(runtime, pending)) continue;
    // Recover an orphan self-claim where the claim CAS succeeded remotely
    // but the host crashed before persisting its local heldTickets binding.
    if (pending.state === "claimed" && pending.holderDeviceId === self.deviceId && pending.claimNonce && !heldMap[row.logicalKey]) {
      const env = localLeaseEnvelope(row);
      if (env) {
        const status = await runtime.status();
        const recovered: HeldTicket = {
          rev: row.remoteRev, hlc: env.hlc, claimNonce: pending.claimNonce, workflowRunId: null,
          localDeadlineMs: Date.now() + Math.max(0, (pending.expiresAt ?? 0) - status.serverTime),
        };
        await runtime.remember(row.logicalKey, env, row.remoteRev, recovered);
        if (!isTicketClaimLive(pending, status.serverTime)) {
          publish = await settle(runtime, row.logicalKey, pending.claimNonce, "failed", "abandoned", "执行中断，请手动重试", null) || publish;
        } else {
          const local = await executeClaim(runtime, row.logicalKey, pending, () => runtime.execute(pending));
          if ((local.status === "queued" || local.status === "retried") && local.workflowRunId) publish = true;
        }
        continue;
      }
    }
    const ranked = rankExecutors(pending.driveKey, runtime.roster);
    if (pending.state === "claimed" && (pending.holderDeviceId === self.deviceId ||
        runtime.roster.some(d => d.deviceId === pending.holderDeviceId && d.online && d.role === "primary"))) continue;
    if (!ranked.some(d => d.deviceId === self.deviceId)) continue;
    const preferred = ranked[0]?.online && ranked[0].deviceId === self.deviceId;
    const result = await changeTicket(runtime, row.logicalKey, ({ ticket, now }) => {
      if (!ticket || !sameOrderEpoch(runtime, ticket) || ticket.requestId !== pending.requestId) return { result: false };
      if (ticket.state === "claimed" && !isTicketClaimLive(ticket, now) && preferred &&
          !runtime.roster.some(d => d.deviceId === ticket.holderDeviceId && d.online && d.role === "primary")) {
        return ticket.attempt >= 3
          ? { write: terminal(ticket, "failed", { code: "abandoned", message: "执行多次中断，请手动重试", at: now }) }
          : { write: claim(ticket, self.deviceId, now), hold: true };
      }
      if (ticket.state !== "queued") return { result: false };
      const target = ranked.find(d => d.deviceId === ticket.targetDeviceId);
      const targetOfflinePastGrace = !target?.online && now - ticket.requestedAt >= DISPATCH_GRACE_MS;
      if (ticket.targetDeviceId !== self.deviceId && !(preferred && (ticket.targetDeviceId === null || targetOfflinePastGrace))) return { result: false };
      return { write: claim(ticket, self.deviceId, now), hold: true };
    }, { row, ticket: pending });
    if ("updated" in result && result.updated.state === "claimed") {
      const local = await executeClaim(runtime, row.logicalKey, result.updated, () => runtime.execute(result.updated));
      // The ticket CAS publishes ownership only. Include the newly queued run
      // and its title in this cycle, before the next phone refresh.
      if ((local.status === "queued" || local.status === "retried") && local.workflowRunId) publish = true;
    }
  }
  return publish;
}

export async function cancelOrder(runtime: OrderRuntime, key: string) {
  const result = await changeTicket(runtime, key, ({ ticket }) => ticket?.state === "queued"
    ? { write: terminal(ticket, "cancelled") } : { result: false });
  return "updated" in result;
}

export async function requeueHeldOrders(runtime: OrderRuntime) {
  for (const [key, held] of Object.entries(await runtime.held())) {
    try { await requeueHeldOrder(runtime, key, held); }
    catch { /* The server will expire the claim if we cannot release it. */ }
  }
}

export function viewOrders(rows: readonly SyncStateRow[], roster: readonly RosterDevice[], now: number): SyncOrderView[] {
  const label = (id: string | null) => roster.find(d => d.deviceId === id)?.label ?? null;
  return rows.flatMap(row => {
    const ticket = localTicket(row);
    if (!ticket) return [];
    const state = ticket.state === "claimed" ? isTicketClaimLive(ticket, now) ? "running" : "waiting_for_device"
      : ticket.state === "queued" ? ticket.targetDeviceId ? "dispatched" : "waiting_for_device" : ticket.state;
    return [{ key: row.logicalKey, title: ticket.target.title, op: ticket.op === "replace" ? "replace" : "track",
      state, canCancel: ticket.state === "queued", executorLabel: label(ticket.holderDeviceId ?? ticket.targetDeviceId), requestedByLabel: label(ticket.requestedBy),
      since: ticket.requestedAt, ...(ticket.outcome?.message ? { message: ticket.outcome.message } : {}) } satisfies SyncOrderView];
  }).sort((a, b) => b.since - a.since);
}
