import type { WorkflowRepository } from "@media-track/workflow";
import {
  COPY_CHECK_PREFIX, acquireTicketLogicalKey, buildMobileAcquireOrder, canonicalJsonStringify, casLeaseRecord, cinemaExecutorsV2, cinemaRequest, cinemaRequestKey, installationNonce,
  classifyDevicePresence, isTicketClaimLive, parseAcquireTicket, supportsOrderScopeV1, ticketCoversOrder, type AcquireTicketPayload, type CinemaDataClient, type DeviceGrant,
  type MobileAcquireOrderInput, type RosterDevice, type SyncEnvelope, type SyncVaultStatus,
} from "@media-track/workflow/sync";
import { subtitlePokeOrigins } from "./subtitle-activity";
import { CONFIG_KEY, wireHash } from "./projection";
import { commitRuntimeRecord } from "./repository-adapter";
import { hasUsableCredential, objectValue, portableDriveKey } from "./drive-policy";
import {
  HOST_UPGRADE_REQUIRED_MESSAGE, localTicket, publishTerminalRejection, reconcileOrderTickets, routeOrder, ticketKeyFor,
  type AcquisitionOrder, type AcquisitionRefusal, type HeldTicket, type LocalAcquisitionResult, type OrderRuntime, type RemoteAcquisitionReceipt,
} from "./acquisition-router";
import { CinemaError } from "./v2-access";
import { safeDeviceName } from "./device-summary";

export const WRITE_TTL = 90_000;
export interface HostTicket {
  holderDeviceId: string; hostEpoch: number; expiresAt: number; orderId: string;
  orderScopeVersion?: 1;
  cueMovieVersion?: 1;
  copyRepairVersion?: 1;
  cuePreferenceVersion?: 1;
  subtitlePokeOrigins?: string[];
  drainedTo?: string; completed?: { date: string; slots: string[] } | null; times?: readonly string[];
}
interface HostContext {
  repo: WorkflowRepository; accountId: string; grant: DeviceGrant; client: CinemaDataClient;
}

function mergeCompleted(prior: HostTicket["completed"], next: HostTicket["completed"]) {
  if (!next || (prior && prior.date > next.date)) return prior ?? null;
  if (prior?.date !== next.date) return next;
  return { date: next.date, slots: [...new Set([...prior.slots, ...next.slots])] };
}

export async function readHostTicket(repo: WorkflowRepository, accountId: string) {
  const row = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: "patrol" });
  let envelope: SyncEnvelope<HostTicket> | undefined;
  if (row) {
    try { envelope = JSON.parse(row.envelopeJson) as SyncEnvelope<HostTicket>; }
    catch { return { row, ticket: null }; }
  }
  return { row, ticket: envelope?.deleted ? null : envelope?.payload ?? null };
}

/** The signed data session fences the CAS at the Worker. A forced successor
 * must still respect the last *issued* write window of the previous host. */
export async function hostTicket(ctx: HostContext, update?: Partial<Pick<HostTicket, "drainedTo" | "completed" | "times">>,
  observe?: (status: SyncVaultStatus) => void) {
  const { grant, repo, client, accountId } = ctx;
  if (grant.role !== "host" || grant.ownerSlot !== grant.slot) throw new CinemaError("host_required", 403);
  const status = await client.status();
  const { serverTime, incarnation } = status;
  if (incarnation !== grant.incarnation || serverTime >= grant.verifiedLease.exp) throw new CinemaError("assignment_changed");
  observe?.(status);
  const { row, ticket } = await readHostTicket(repo, accountId);
  const own = ticket?.holderDeviceId === grant.slot && ticket.hostEpoch === grant.hostEpoch;
  const pokeOrigins = status.subtitleVersion === 1 && status.subtitleInteractionVersion === 1 ? await subtitlePokeOrigins() : undefined;
  const orderScopeVersion = status.orderScopeVersion === 1 ? 1 : undefined;
  if (ticket && ticket.expiresAt > serverTime && !own) return null;
  if (own && !update && ticket.expiresAt > serverTime + WRITE_TTL / 2 && ticket.orderScopeVersion === orderScopeVersion &&
      ticket.cueMovieVersion === status.cueMovieVersion && ticket.copyRepairVersion === status.copyRepairVersion &&
      ticket.cuePreferenceVersion === status.cuePreferenceVersion &&
      JSON.stringify(ticket.subtitlePokeOrigins) === JSON.stringify(pokeOrigins)) return ticket;
  const payload: HostTicket = {
    holderDeviceId: grant.slot, hostEpoch: grant.hostEpoch,
    orderId: own && ticket.expiresAt > serverTime ? ticket.orderId : installationNonce(),
    expiresAt: update?.drainedTo ? serverTime : Math.min(serverTime + WRITE_TTL, grant.verifiedLease.exp),
    ...(orderScopeVersion === 1 ? { orderScopeVersion: 1 as const } : {}),
    ...(status.cueMovieVersion === 1 ? { cueMovieVersion: 1 } : {}),
    ...(status.copyRepairVersion === 1 ? { copyRepairVersion: 1 } : {}),
    ...(status.cuePreferenceVersion === 1 ? { cuePreferenceVersion: 1 } : {}),
    ...(pokeOrigins ? { subtitlePokeOrigins: pokeOrigins } : {}),
    ...(ticket?.times ? { times: ticket.times } : {}), ...update, completed: mergeCompleted(ticket?.completed, update?.completed),
  };
  const write = { client, deviceId: grant.slot, keys: grant.keys, logicalKey: "patrol",
    expectedIncarnation: grant.incarnation, next: { payload } };
  let result = await casLeaseRecord({ ...write, expectedRev: row?.remoteRev ?? 0, serverTimeHint: serverTime });
  if (!result.ok) {
    const current = result.current;
    const winner = current?.envelope.payload as HostTicket | null;
    if (!current || current.envelope.deleted || current.envelope.deviceId !== grant.slot ||
        winner?.holderDeviceId !== grant.slot || winner.hostEpoch !== grant.hostEpoch || winner.drainedTo ||
        result.serverTime >= grant.verifiedLease.exp) return null;
    // Another renewal won the same host's CAS. Preserve its schedule and retry once.
    payload.completed = mergeCompleted(winner.completed, payload.completed);
    if (!update?.times && winner.times) payload.times = winner.times;
    if (winner.expiresAt > result.serverTime) payload.orderId = winner.orderId;
    if (!update?.drainedTo) payload.expiresAt = Math.min(result.serverTime + WRITE_TTL, grant.verifiedLease.exp);
    result = await casLeaseRecord({ ...write, expectedRev: current.rev, prevHlc: current.envelope.hlc, serverTimeHint: result.serverTime });
    if (!result.ok) return null;
  }
  const latestRow = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: "patrol" });
  const expectedConfig = await repo.getAccountSetting(accountId, CONFIG_KEY);
  if (!expectedConfig) throw new CinemaError("local_changed");
  await commitRuntimeRecord({ repo, accountId, expectedConfig, coll: "lease", prior: latestRow ?? undefined, remoteRev: result.rev,
    acknowledged: true, envelope: { logicalKey: "patrol", deviceId: grant.slot, hlc: result.hlc, deleted: false, payload } });
  return payload;
}

export async function dispatchRequest({ client, grant, repo, accountId }: HostContext, driveKey: string, order: AcquisitionOrder, now: number,
  host?: { lastSeenAt: number; displayName?: string }):
Promise<RemoteAcquisitionReceipt | AcquisitionRefusal> {
  const { target, op } = order;
  if (op === "patrol" || order.automatic) throw new CinemaError("host_required", 403);
  const { ticket: patrol } = await readHostTicket(repo, accountId);
  const negotiated = supportsOrderScopeV1(patrol, grant.ownerSlot, grant.hostEpoch);
  if (op === "repair" && (!negotiated || patrol?.copyRepairVersion !== 1)) {
    return { status: "unsupported", code: "host_upgrade_required", message: "请先更新影院主机，再补齐缺失文件。" };
  }
  if (!negotiated && op !== "replace" && order.targetMode === "auto") {
    return { status: "unsupported", code: "host_upgrade_required", message: HOST_UPGRADE_REQUIRED_MESSAGE };
  }
  // Viewers can publish an immutable order, never the household message table.
  // Bind the selected replacement note to the same title and physical drive.
  let message;
  if (op === "replace") {
    const drive = (await repo.listConnectedStorages(accountId)).find(d => portableDriveKey(d.provider, d.providerUid) === driveKey);
    if (!drive) throw new CinemaError("drive_not_found");
    const notes = await repo.listUserMessages({ accountId, drive: drive.id, titleKey: target.candidateId });
    message = notes.find(item => item.status === "pending" && (target.replaceMessageId ? item.id === target.replaceMessageId : item.urgent));
    if (target.replaceMessageId && !message) throw new CinemaError("message_changed");
  }
  const requestPayload = { ...target, driveKey, op,
    ...(negotiated && order.targetMode !== undefined ? { targetMode: order.targetMode } : {}),
    ...(message ? { note: message.body, replaceMessageId: message.id, episodeTags: target.episodeTags ?? message.episodeTags } : {}),
    ...(op === "replace" ? { existingTitleId: target.candidateId } : {}),
    ...(op === "track_series" ? { anchorSeasonNumber: target.seasonNumber ?? 1 } : {}),
    ...(order.note ? { note: order.note } : {}) };
  const intentKey = wireHash(canonicalJsonStringify([grant.hostEpoch, requestPayload]));
  const existingIntent = repo.getSyncStateRecord
    ? await repo.getSyncStateRecord({ accountId, coll: "pending_request", logicalKey: intentKey })
    : null;
  let requestId: string | undefined;
  let intentAccepted = false;
  if (existingIntent) {
    const parsed = objectValue(existingIntent.envelopeJson);
    if (typeof parsed.requestId === "string" && /^[\w-]{43}$/.test(parsed.requestId)) {
      if (parsed.accepted === true) intentAccepted = true;
      else requestId = parsed.requestId;
    }
  }
  if (!requestId) {
    requestId = installationNonce();
    if (repo.upsertSyncStateRecord) {
      const envelopeJson = JSON.stringify({ requestId, accepted: false });
      const hash = wireHash(envelopeJson);
      await repo.upsertSyncStateRecord({
        accountId, coll: "pending_request", logicalKey: intentKey, remoteRev: 0,
        localHash: hash, pushedHash: hash, envelopeJson, updatedAt: new Date(now).toISOString(),
        expectedLocalHash: existingIntent?.localHash ?? null,
      });
    }
  }
  void intentAccepted;
  const request = await cinemaRequest(grant, requestPayload, now, requestId);
  const result = await client.request(request);
  const alreadyAccepted = !result.ok && result.conflict !== null &&
    result.conflict.device === grant.slot && !result.conflict.deleted && result.conflict.rev > 0;
  if (!result.ok && !alreadyAccepted) throw new CinemaError("request_conflict");
  if (repo.upsertSyncStateRecord) {
    const latest = repo.getSyncStateRecord
      ? await repo.getSyncStateRecord({ accountId, coll: "pending_request", logicalKey: intentKey })
      : null;
    const envelopeJson = JSON.stringify({ requestId, accepted: true });
    const hash = wireHash(envelopeJson);
    await repo.upsertSyncStateRecord({
      accountId, coll: "pending_request", logicalKey: intentKey, remoteRev: 0,
      localHash: hash, pushedHash: hash, envelopeJson, updatedAt: new Date(now).toISOString(),
      expectedLocalHash: latest?.localHash ?? null,
    });
  }
  const ticketKey = ticketKeyFor(driveKey, target);
  if (classifyDevicePresence(host?.lastSeenAt, result.serverTime) === "online" ||
      (patrol?.holderDeviceId === grant.ownerSlot && patrol.hostEpoch === grant.hostEpoch && patrol.expiresAt > result.serverTime)) {
    return { status: "dispatched_to_peer", ticketKey, peer: { deviceId: grant.ownerSlot, label: safeDeviceName(host?.displayName) ?? "影院主机" } };
  }
  return { status: "queued_waiting_for_peer", ticketKey, waitingFor: [] };
}

/** One executor and one epoch per order. The immutable request cannot name a
 * workflow, supply its own execution receipt, or extend the patrol deadline. */
export async function hostOrders(ctx: HostContext, execute: (t: AcquireTicketPayload) => Promise<LocalAcquisitionResult>) {
  const { grant, repo, client, accountId } = ctx;
  const { slot: deviceId, hostEpoch, ownerSlot } = grant;
  const drives = await repo.listConnectedStorages(accountId);
  const self: RosterDevice = { deviceId, label: "影院主机", role: "primary", v: 1, slot: deviceId,
    lastSeenAt: grant.serverTime, online: true, presence: "online", holdsPatrol: true, platformKind: "server",
    routingProtocol: 1, joinedAt: grant.serverTime, acquireTargets: drives.flatMap(d => {
      const driveKey = portableDriveKey(d.provider, d.providerUid);
      return driveKey && d.status === "active" && hasUsableCredential(d.provider, d.payload)
        ? [{ driveKey, channels: [d.provider] }] : [];
    }) };
  const roster = cinemaExecutorsV2([self], ownerSlot);
  const config = async () => {
    const raw = await repo.getAccountSetting(accountId, CONFIG_KEY);
    const state = objectValue(raw);
    if (!raw || state.configGeneration !== hostEpoch || state.deviceId !== deviceId ||
        grant.role !== "host" || ownerSlot !== deviceId) throw new CinemaError("assignment_changed");
    return { raw, state, held: (state.heldTickets ?? {}) as Record<string, HeldTicket> };
  };
  const update = async (key: string, nonce: string, next?: HeldTicket) => {
    const { raw, state, held } = await config();
    if (held[key]?.claimNonce !== nonce) throw new CinemaError("assignment_changed");
    if (next) held[key] = next;
    else delete held[key];
    if (!await repo.compareAndSetAccountSetting(accountId, CONFIG_KEY, raw, JSON.stringify({ ...state, heldTickets: held }))) {
      throw new CinemaError("local_changed");
    }
  };
  const runtime: OrderRuntime = {
    repo, accountId, deviceId, deviceLabel: self.label, roster, hostEpoch, connection: { client, keys: grant.keys, deviceId },
    status: () => client.status(), execute,
    held: async () => (await config()).held,
    saveHeld: (key, held) => update(key, held.claimNonce, held),
    forgetHeld: (key, nonce) => update(key, nonce),
    async remember(key, envelope, remoteRev, claim) {
      const { raw, state, held } = await config();
      const prior = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: key });
      if (claim) held[key] = claim;
      await commitRuntimeRecord({ repo, accountId, expectedConfig: raw, coll: "lease", prior: prior ?? undefined,
        remoteRev, acknowledged: true, envelope, ...(claim ? { nextConfig: JSON.stringify({ ...state, heldTickets: held }) } : {}) });
    },
  };
  return runtime;
}

const PERMANENT_UNSUPPORTED_CODES = new Set(["drive_not_on_primary", "no_connector_in_group"]);
const UNSUPPORTED_RETRY_MS = 30_000;
const unsupportedCooldowns = new WeakMap<WorkflowRepository, Map<string, number>>();

export async function acceptRequests(runtime: OrderRuntime, review?: (rows: { logicalKey: string; envelopeJson: string }[]) => void) {
  const { repo, accountId, hostEpoch } = runtime;
  const rows = await repo.listSyncStateRecords!(accountId);
  if (review) {
    const hints = rows.filter(r => r.coll === "setting" && r.logicalKey.startsWith(COPY_CHECK_PREFIX) &&
      r.remoteRev > 0 && r.localHash === r.pushedHash);
    if (hints.length) review(hints);
  }
  let publish = false;
  const seen = new Set(rows.filter(r => r.coll === "request_receipt").map(r => r.logicalKey));
  const activeKeysByTitle = new Map<string, Set<string>>();
  const ticketByRequest = new Map<string, { logicalKey: string; driveKey: string }>();
  for (const candidate of rows) {
    if (candidate.coll !== "lease" || !candidate.logicalKey.startsWith("acquire:")) continue;
    const active = localTicket(candidate);
    if (!active) continue;
    ticketByRequest.set(`${active.requestedBy}\0${active.requestId}`, {
      logicalKey: candidate.logicalKey,
      driveKey: active.driveKey,
    });
    if (active.op !== "replace" && (active.state === "queued" || active.state === "claimed")) {
      let keys = activeKeysByTitle.get(active.titleKey);
      if (!keys) {
        keys = new Set<string>();
        activeKeysByTitle.set(active.titleKey, keys);
      }
      keys.add(candidate.logicalKey);
    }
  }
  const cooldowns = unsupportedCooldowns.get(repo) ?? new Map<string, number>();
  unsupportedCooldowns.set(repo, cooldowns);
  const now = Date.now();
  for (const r of rows) {
    if (r.coll !== "lease" || !r.logicalKey.startsWith("request:") || seen.has(r.logicalKey)) continue;
    if (!(r.remoteRev > 0) || r.localHash !== r.pushedHash) continue;
    const retryAfter = cooldowns.get(r.logicalKey);
    if (retryAfter !== undefined && now < retryAfter) continue;
    let envelope: SyncEnvelope;
    let p: Record<string, unknown>;
    let order: ReturnType<typeof buildMobileAcquireOrder>;
    try {
      envelope = JSON.parse(r.envelopeJson) as SyncEnvelope;
      p = objectValue(envelope.payload);
      if (envelope.deleted || p.kind !== "request" || p.requestedBy !== envelope.deviceId || p.hostEpoch !== hostEpoch ||
          typeof p.requestId !== "string" || cinemaRequestKey(envelope.deviceId, p.requestId) !== r.logicalKey) continue;
      order = buildMobileAcquireOrder(p.order as MobileAcquireOrderInput);
    } catch {
      cooldowns.delete(r.logicalKey);
      await repo.upsertSyncStateRecord!({ ...r, coll: "request_receipt", envelopeJson: "{}", expectedLocalHash: null });
      continue;
    }
    const isAutoTarget = order.op !== "replace" && order.targetMode === "auto";
    const reqIndexKey = `${envelope.deviceId}\0${p.requestId}`;
    const existingForRequest = ticketByRequest.get(reqIndexKey);
    const availableDrives = [...new Set(runtime.roster.flatMap(peer => peer.acquireTargets.map(t => t.driveKey)))].sort();
    const occupiedDrives = new Set<string>();
    const activeKeysForTitle = activeKeysByTitle.get(order.titleKey);
    if (isAutoTarget && !existingForRequest && activeKeysForTitle && activeKeysForTitle.size > 0) {
      let coveredByActive = false;
      for (const candidateKey of [...activeKeysForTitle]) {
        const candidateRow = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: candidateKey });
        const active = candidateRow && localTicket(candidateRow);
        if (!active || active.op === "replace" || (active.state !== "queued" && active.state !== "claimed")) {
          activeKeysForTitle.delete(candidateKey);
          continue;
        }
        occupiedDrives.add(active.driveKey);
        if (active.titleKey === order.titleKey &&
            (active.requestId !== p.requestId || active.requestedBy !== envelope.deviceId) &&
            ticketCoversOrder(active, order)) {
          coveredByActive = true;
        }
      }
      if (activeKeysForTitle.size === 0) activeKeysByTitle.delete(order.titleKey);
      if (coveredByActive) continue;
    }
    const ticketDriveKey = existingForRequest
      ? existingForRequest.driveKey
      : isAutoTarget && availableDrives.length > 0
        ? (!availableDrives.includes(order.driveKey) || occupiedDrives.has(order.driveKey)
          ? availableDrives.find(d => !occupiedDrives.has(d)) ?? (availableDrives.includes(order.driveKey) ? order.driveKey : availableDrives[0]!)
          : order.driveKey)
        : order.driveKey;
    const ticketKey = existingForRequest
      ? existingForRequest.logicalKey
      : ticketDriveKey === order.driveKey
        ? order.logicalKey
        : acquireTicketLogicalKey(ticketDriveKey, order.titleKey);
    const current = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: ticketKey });
    const ticket = current && localTicket(current);
    if (ticket?.requestId !== p.requestId || ticket?.requestedBy !== envelope.deviceId) {
      if (ticket?.state === "queued" || ticket?.state === "claimed") continue;
      const scopedOrder: AcquisitionOrder = {
        ...order,
        ...(order.targetMode !== undefined ? { targetMode: order.targetMode } : {}),
      };
      const result = await routeOrder({ ...runtime, request: { id: p.requestId, by: envelope.deviceId } },
        ticketDriveKey, scopedOrder, () => { throw new CinemaError("unbound_request"); });
      if (result.status === "unsupported") {
        if (result.code && PERMANENT_UNSUPPORTED_CODES.has(result.code)) {
          const drives = await repo.listConnectedStorages(accountId);
          const targetDrive = drives.find(d => portableDriveKey(d.provider, d.providerUid) === ticketDriveKey);
          const isFrozen = result.code === "drive_not_on_primary" && targetDrive?.status === "frozen";
          const outcomeCode = isFrozen ? "drive_frozen" : "unsupported";
          const outcomeMessage = isFrozen
            ? "指定的网盘已掉线，请重新登录后再试（未更换其他网盘）。"
            : result.code === "drive_not_on_primary"
              ? "指定的网盘在主机上不可用或已移除（未更换其他网盘）。"
              : result.message;
          const published = await publishTerminalRejection(
            runtime,
            ticketDriveKey,
            scopedOrder,
            { id: p.requestId, by: envelope.deviceId },
            outcomeCode,
            outcomeMessage,
          );
          if (published) {
            cooldowns.delete(r.logicalKey);
            publish = true;
            await repo.upsertSyncStateRecord!({ ...r, coll: "request_receipt", envelopeJson: "{}", expectedLocalHash: null });
          } else {
            cooldowns.set(r.logicalKey, Date.now() + UNSUPPORTED_RETRY_MS);
          }
        } else {
          cooldowns.set(r.logicalKey, Date.now() + UNSUPPORTED_RETRY_MS);
        }
        continue;
      }
      if (order.op !== "replace") {
        let keys = activeKeysByTitle.get(order.titleKey);
        if (!keys) {
          keys = new Set<string>();
          activeKeysByTitle.set(order.titleKey, keys);
        }
        keys.add(ticketKey);
      }
      if (result.status === "already_running_on_peer" || result.status === "already_queued") {
        const updated = await repo.getSyncStateRecord!({ accountId, coll: "lease", logicalKey: ticketKey });
        const settled = updated && localTicket(updated);
        if (settled?.requestId !== p.requestId || settled?.requestedBy !== envelope.deviceId) continue;
      }
      ticketByRequest.set(reqIndexKey, { logicalKey: ticketKey, driveKey: ticketDriveKey });
      publish = true;
    }
    cooldowns.delete(r.logicalKey);
    await repo.upsertSyncStateRecord!({ ...r, coll: "request_receipt", envelopeJson: "{}", expectedLocalHash: null });
  }
  return await reconcileOrderTickets(runtime) || publish;
}

export async function checkOrder(runtime: OrderRuntime, runId: string, now: number) {
  const held = Object.entries(await runtime.held()).find(([, binding]) => binding.workflowRunId === runId);
  if (!held) return true; // Locally scheduled patrol work is fenced by lease:patrol.
  const [logicalKey, binding] = held;
  const current = await runtime.repo.getSyncStateRecord!({ accountId: runtime.accountId, coll: "lease", logicalKey });
  const record = current && JSON.parse(current.envelopeJson) as SyncEnvelope;
  const ticket = record && parseAcquireTicket(record);
  return !!ticket && isTicketClaimLive(ticket, now) && ticket.holderDeviceId === runtime.deviceId &&
    ticket.claimNonce === binding.claimNonce && objectValue(record?.payload).hostEpoch === runtime.hostEpoch &&
    objectValue(record?.payload).orderId === ticket.requestId;
}
