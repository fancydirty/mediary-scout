import {
  hashSyncEnvelope, type LocalSyncRecord, type RemoteSyncApplication, type SyncApplyBatch, type SyncCheckpoint,
  type SyncStorageAdapter,
} from "./adapter.js";
import { MAX_ENCRYPTED_BLOB_BYTES, MediarySyncHttpClient, SYNC_BATCH_LIMIT, SyncHttpError, type DevicePresence, type SyncBatchWrite, type SyncStoredRecord } from "./client.js";
import { assertDeviceNotTombstoned, openSyncBlob, openSyncRecord, sealSyncBlob, sealSyncRecord, SyncCryptoError, type SyncEnvelope } from "./codec.js";
import { sanitizeDriveEnvelope } from "./drive.js";
import { advanceHlcLocal, compareHlc, deriveBlobId, deriveDeviceSlot, deriveEntityKey, deviceShortId, isHlc, isSyncCollection, receiveHlcRemote, type Hlc, type SyncCollection } from "./identity.js";
import { sha256Hex, type CinemaKeys } from "./key.js";
import type { CinemaDataClient } from "./v2-client.js";
import {
  detectWorkspaceConflict, mergeSyncEnvelope, type DevicePayload, type LeasePayload,
  type SubtitlePayload, type WorkspaceConflict, type WorkspacePayload,
} from "./merge.js";

const MAX_RETRY_ROUNDS = 3;
const MAX_RECORD_BYTES = 262_144;
const MAX_BATCH_CT_BYTES = 4 * 1024 * 1024;

export class SyncVaultResetError extends Error {
  override name = "SyncVaultResetError";
}
export class SyncDeviceEvictedError extends Error {
  override name = "SyncDeviceEvictedError";
}
export class SyncDeviceLimitError extends Error {
  override name = "SyncDeviceLimitError";
}
export class SyncPaymentRequiredError extends Error {
  override name = "SyncPaymentRequiredError";
}

const evictedDeviceError = () => new SyncDeviceEvictedError("This device was removed from the sync group");
const vaultResetError = () => new SyncVaultResetError("Remote sync vault was wiped or recreated");

export function mapSyncHttpError(error: unknown): unknown {
  if (!(error instanceof SyncHttpError)) return error;
  if ((error.status === 403 || error.status === 410) && error.code === "device_evicted") return evictedDeviceError();
  if ((error.status === 403 || error.status === 409) && error.code === "device_limit_reached") return new SyncDeviceLimitError("The sync group has reached its device limit");
  if (error.status === 402 || error.code === "payment_required") return new SyncPaymentRequiredError("Sync requires an active subscription");
  return error;
}

function failSyncWrite(error: unknown): never {
  const mapped = mapSyncHttpError(error);
  if (mapped instanceof SyncHttpError && mapped.status === 409 &&
      (mapped.code === null || mapped.code === "conflict" || mapped.code === "vault_reset")) throw vaultResetError();
  throw mapped;
}

export interface SyncCycleOptions {
  client: MediarySyncHttpClient | CinemaDataClient;
  keys: CinemaKeys;
  adapter: SyncStorageAdapter;
  deviceId: string;
  pageSize?: number;
  maxRecordBytes?: number;
  maxBlobBytes?: number;
  devicePresence?: boolean;
}

export interface SyncCycleResult extends SyncCheckpoint {
  pulled: number;
  pushed: number;
  /** Too large to push; these records remain dirty. */
  skippedOversized: number;
  /** CAS still contended; these records remain dirty for the next cycle. */
  remainingConflicts: number;
  presence?: { supported: boolean; deviceSlot: string; devices: readonly DevicePresence[]; serverTime: number };
}

interface PendingWrite {
  local: LocalSyncRecord;
  ek: string;
  uploadedHash: string;
}

function assertVault({ client, keys }: Pick<SyncCycleOptions, "client" | "keys">): void {
  if (client.vaultId !== keys.vaultId) throw new TypeError("Sync client and encryption keys address different vaults");
}

function subtitleHash(coll: SyncCollection, envelope: SyncEnvelope): string | null {
  if (coll !== "subtitle" || envelope.deleted) return null;
  const hash = (envelope.payload as SubtitlePayload | null)?.sha256;
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new SyncCryptoError("Invalid subtitle content address");
  return hash;
}

const exportEnvelope = (coll: SyncCollection, envelope: SyncEnvelope) => coll === "drive" ? sanitizeDriveEnvelope(envelope) : envelope;

function compactOwnManagedProgress(client: SyncCycleOptions["client"], coll: SyncCollection, envelope: SyncEnvelope): SyncEnvelope {
  if (!("managedDevice" in client) || coll !== "progress" ||
      !envelope.logicalKey.startsWith(`personal:${client.managedDevice}:`) ||
      !envelope.mergeState?.length ||
      !envelope.mergeState.every(version => version.deviceId === client.managedDevice)) {
    return envelope;
  }
  const { mergeState, ...rest } = envelope;
  let hlc = rest.hlc;
  for (const version of mergeState) {
    if (compareHlc(version.hlc, hlc) > 0) hlc = version.hlc;
  }
  if (!rest.deleted && rest.payload && typeof rest.payload === "object") {
    const resetAt = (rest.payload as { resetAt?: unknown }).resetAt;
    if (typeof resetAt === "string" && isHlc(resetAt) && compareHlc(resetAt, hlc) > 0) {
      hlc = resetAt.endsWith(`-${deviceShortId(client.managedDevice)}`)
        ? resetAt
        : receiveHlcRemote(hlc, resetAt, 0, client.managedDevice);
    }
  }
  return { ...rest, hlc };
}

async function recordWrite(keys: CinemaKeys, coll: SyncCollection, ek: string, expectedRev: number, envelope: SyncEnvelope): Promise<SyncBatchWrite> {
  const ct = await sealSyncRecord(keys, { ...envelope, coll, ek, targetRev: expectedRev + 1 });
  return { coll, ek, expectedRev, deleted: envelope.deleted, hlc: envelope.hlc, device: envelope.deviceId, ct };
}

async function recordEnvelope(keys: CinemaKeys, coll: SyncCollection, ek: string, record: SyncStoredRecord): Promise<SyncEnvelope> {
  const { v: _version, coll: _coll, ...envelope } = await openSyncRecord(keys, { ...record, coll, ek });
  return envelope;
}

interface PageWork {
  records: RemoteSyncApplication[];
  blobs: Map<string, Uint8Array>;
  workspaceConflicts: WorkspaceConflict[];
}
const pageWork = (): PageWork => ({ records: [], blobs: new Map(), workspaceConflicts: [] });
const applyBatch = (adapter: SyncStorageAdapter, work: PageWork, checkpoint: SyncCheckpoint) => {
  const batch: SyncApplyBatch = { ...work, checkpoint, blobs: [...work.blobs].map(([sha256, bytes]) => ({ sha256, bytes })) };
  return adapter.applyRemoteBatch(batch);
};

type SlotHeader = { deviceSlot: string };

/** Fetch an encrypted subtitle by its plaintext address and authenticate both
 * the wire envelope (including its AAD) and the resulting plaintext digest. */
export async function downloadSyncBlob({ client, keys, sha256, deviceSlot }: Pick<SyncCycleOptions, "client" | "keys"> & {
  sha256: string; deviceSlot?: string;
}): Promise<Uint8Array> {
  assertVault({ client, keys });
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new SyncCryptoError("Invalid subtitle content address");
  const blobId = await deriveBlobId(keys.kId, sha256);
  const envelope = await client.getBlob(blobId, deviceSlot === undefined ? undefined : { deviceSlot })
    .catch((error: unknown) => { throw mapSyncHttpError(error); });
  return openSyncBlob(keys, blobId, envelope, sha256);
}

async function reconcile(options: SyncCycleOptions, slot: SlotHeader, work: PageWork, coll: SyncCollection, ek: string, remote: SyncStoredRecord): Promise<RemoteSyncApplication> {
  const { adapter, keys, client } = options;
  const decoded = await recordEnvelope(keys, coll, ek, remote);
  const sha256 = subtitleHash(coll, decoded);
  if (sha256 && !work.blobs.has(sha256) && await adapter.deferBlob?.(sha256) !== true && await adapter.hasBlob?.(sha256) !== true) {
    work.blobs.set(sha256, await downloadSyncBlob({ client, keys, sha256, ...slot }));
  }
  const local = await adapter.getLocalRecord(coll, decoded.logicalKey);
  const localEnvelope = local && exportEnvelope(coll, local.envelope);
  // Lease state is server-authoritative. Never synthesize or re-push a merged lease.
  const remoteEnvelope = exportEnvelope(coll, decoded);
  const merged = localEnvelope && coll !== "lease" ? mergeSyncEnvelope(coll, localEnvelope, remoteEnvelope) : remoteEnvelope;
  const envelope = compactOwnManagedProgress(client, coll, merged);
  if (coll === "workspace" && localEnvelope) {
    const conflict = detectWorkspaceConflict(localEnvelope as SyncEnvelope<WorkspacePayload>, remoteEnvelope as SyncEnvelope<WorkspacePayload>);
    if (conflict) work.workspaceConflicts.push(conflict);
  }
  const localHash = await hashSyncEnvelope(envelope);
  const pushedHash = await hashSyncEnvelope(decoded);
  const reclaimBlobSha256 = envelope.deleted && localHash === local?.localHash ? local.reclaimBlobSha256 : undefined;
  return { coll, envelope, remoteRev: remote.rev, localHash, pushedHash, expectedLocalHash: local?.localHash ?? null,
    ...(reclaimBlobSha256 ? { reclaimBlobSha256 } : {}) };
}

async function ensureRemoteBlob(
  { keys, client, adapter, maxBlobBytes = MAX_ENCRYPTED_BLOB_BYTES }: SyncCycleOptions, slot: SlotHeader, sha256: string, vaultExists: boolean,
): Promise<{ oversized: true } | { oversized: false; serverTime?: number }> {
  const blobId = await deriveBlobId(keys.kId, sha256);
  if (vaultExists) {
    try {
      if (await client.headBlob(blobId, slot)) return { oversized: false };
    } catch (error) {
      // HEAD deliberately responds 401, not 404, before lazy vault creation.
      // Only a fresh authenticated status asserting absence permits an upload.
      if ("managedDevice" in client || !(error instanceof SyncHttpError) || error.status !== 401 || (await client.status()).exists) throw error;
    }
  }
  const source = await adapter.readBlob?.(sha256);
  if (!source) throw new SyncCryptoError("Missing local subtitle blob");
  const bytes = new Uint8Array(source);
  if (await sha256Hex(bytes) !== sha256) throw new SyncCryptoError("Corrupt local subtitle blob");
  const encrypted = await sealSyncBlob(keys, blobId, bytes);
  if (encrypted.byteLength > maxBlobBytes) return { oversized: true };
  return { oversized: false, serverTime: (await client.putBlob(blobId, encrypted, slot)).serverTime };
}

async function reclaimSubtitleBlob({ adapter, client, keys }: SyncCycleOptions, slot: SlotHeader, record: LocalSyncRecord): Promise<void> {
  const sha256 = record.reclaimBlobSha256;
  if (record.coll !== "subtitle" || !record.envelope.deleted || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) return;
  if (await adapter.isBlobReferenced?.(sha256) === false) await client.deleteBlob(await deriveBlobId(keys.kId, sha256), slot);
}

function deviceEvictedAt(envelope: SyncEnvelope | undefined): number | null | undefined {
  if (envelope) assertDeviceNotTombstoned(envelope);
  return (envelope?.payload as DevicePayload | undefined)?.evictedAt;
}

/** Run serially per adapter/vault; local edits may race but must respect the adapter's guarded apply contract. */
export async function runSyncCycle(options: SyncCycleOptions): Promise<SyncCycleResult> {
  const { client, adapter, keys, deviceId, pageSize } = options;
  // Server hints may lower the v1 limit, not make an oversized item poison its whole batch.
  const maxRecordBytes = Math.min(options.maxRecordBytes ?? MAX_RECORD_BYTES, MAX_RECORD_BYTES);
  assertVault(options);
  if ("managedDevice" in client && client.managedDevice !== deviceId) throw new TypeError("Wrong cinema installation");
  const slot = { deviceSlot: "managedDevice" in client ? client.managedDevice : await deriveDeviceSlot(keys.kId, deviceId) };
  const ownEvictedAt = async () => deviceEvictedAt((await adapter.getLocalRecord("device", deviceId))?.envelope);
  const checkpoint = await adapter.loadCheckpoint();
  let { cursor, hlc, incarnation = null } = checkpoint;
  let pulled = 0;
  let pushed = 0;
  let skippedOversized = 0;
  let remainingConflicts = 0;
  let vaultExists: boolean;
  let firstPage = true;
  let presenceSupported = false;
  let presenceServerTime = 0;
  const presenceDevices = new Map<string, DevicePresence>();
  const observePresence = (serverTime: number, devices: readonly DevicePresence[] = []) => {
    presenceServerTime = Math.max(presenceServerTime, serverTime);
    for (const device of devices) {
      const previous = presenceDevices.get(device.slot);
      if (!previous || device.evictedAt !== null || (previous.evictedAt === null && device.lastSeenAt >= previous.lastSeenAt)) {
        presenceDevices.set(device.slot, device);
      }
    }
  };
  const observe = (serverTime: number, remoteHlc?: Hlc) => {
    hlc = remoteHlc === undefined ? advanceHlcLocal(hlc, serverTime, deviceId) : receiveHlcRemote(hlc, remoteHlc, serverTime, deviceId);
  };
  do {
    const page = await client.changes(cursor, pageSize, slot).catch((error: unknown) => { throw mapSyncHttpError(error); });
    if ("managedDevice" in client && (!page.exists || page.device !== "live")) throw evictedDeviceError();
    if (page.device === "evicted") throw evictedDeviceError();
    if (firstPage && typeof (await ownEvictedAt()) === "number") throw evictedDeviceError();
    if ((cursor > 0 || incarnation) && (!page.exists || (incarnation && page.incarnation && page.incarnation !== incarnation))) {
      throw vaultResetError();
    }
    incarnation = page.incarnation ?? incarnation;
    vaultExists = page.exists;
    if (!Number.isSafeInteger(page.nextSeq) || page.nextSeq < 0 ||
        (page.exists && page.nextSeq < cursor) || (!page.exists && (page.nextSeq !== 0 || page.changes.length || page.hasMore)) ||
        (page.hasMore && !page.changes.length)) throw new Error("Invalid sync pagination response");
    observe(page.serverTime);
    presenceSupported ||= page.device !== undefined;
    observePresence(page.serverTime, page.devices);
    if (firstPage && options.devicePresence !== false && (page.device === "unknown" || (!page.exists && page.device !== undefined))) {
      // A legacy encrypted eviction can be visible even if the Worker has no slot yet.
      if (page.changes.some(change => change.coll === "device")) {
        const ownKey = await deriveEntityKey(keys.kId, "device", deviceId);
        for (const change of page.changes) {
          if (change.coll === "device" && change.ek === ownKey && deviceEvictedAt(await recordEnvelope(keys, "device", ownKey, change)) != null) {
            throw evictedDeviceError();
          }
        }
      }
      if ("managedDevice" in client) throw evictedDeviceError();
      const claimed = await client.claimDevice(slot.deviceSlot, incarnation).catch(failSyncWrite);
      if (incarnation && claimed.incarnation && claimed.incarnation !== incarnation) throw vaultResetError();
      if (claimed.device.evictedAt != null) throw evictedDeviceError();
      incarnation = claimed.incarnation ?? incarnation;
      vaultExists = true;
      observePresence(claimed.serverTime, [claimed.device]);
      observe(claimed.serverTime);
    }
    firstPage = false;
    const work = pageWork();
    let previousSeq = cursor;
    for (const change of page.changes) {
      if (!isSyncCollection(change.coll) || !Number.isSafeInteger(change.seq) || change.seq <= previousSeq || change.seq > page.nextSeq) {
        throw new Error("Invalid sync change sequence");
      }
      work.records.push(await reconcile(options, slot, work, change.coll, change.ek, change));
      observe(page.serverTime, change.hlc);
      previousSeq = change.seq;
    }
    if (page.changes.length && previousSeq !== page.nextSeq) throw new Error("Invalid sync page cursor");
    await applyBatch(adapter, work, { cursor: page.nextSeq, hlc, incarnation });
    cursor = page.nextSeq;
    pulled += work.records.length;
    if (!page.hasMore) break;
  } while (true);

  if ((await ownEvictedAt()) != null) throw evictedDeviceError();
  const dirty = (await adapter.listDirtyRecords()).filter(record => record.coll !== "lease" && record.localHash !== record.pushedHash);
  const uploadedBlobs = new Set<string>();
  const oversizedBlobs = new Set<string>();
  for (let start = 0; start < dirty.length; start += SYNC_BATCH_LIMIT) {
    let pending: PendingWrite[] = await Promise.all(dirty.slice(start, start + SYNC_BATCH_LIMIT).map(async record => ({
      local: record, ek: await deriveEntityKey(keys.kId, record.coll, record.envelope.logicalKey), uploadedHash: record.localHash,
    })));
    for (let round = 0; pending.length && round <= MAX_RETRY_ROUNDS; round++) {
      const ready: PendingWrite[] = [];
      const items: SyncBatchWrite[] = [];
      for (const item of pending) {
        const { coll, envelope, remoteRev } = item.local;
        const outgoing = exportEnvelope(coll, envelope);
        const write = await recordWrite(keys, coll, item.ek, remoteRev, outgoing);
        if (write.ct.length > maxRecordBytes) { skippedOversized++; continue; }
        const sha256 = subtitleHash(coll, outgoing);
        if (sha256 && !uploadedBlobs.has(sha256)) {
          if (oversizedBlobs.has(sha256)) { skippedOversized++; continue; }
          const blob = await ensureRemoteBlob(options, slot, sha256, vaultExists).catch((error: unknown) => {
            if (error instanceof SyncHttpError && error.status === 413) return { oversized: true } as const;
            throw mapSyncHttpError(error);
          });
          if (blob.oversized) {
            oversizedBlobs.add(sha256);
            skippedOversized++;
            continue;
          }
          if (blob.serverTime !== undefined) observe(blob.serverTime);
          uploadedBlobs.add(sha256);
          vaultExists = true;
        }
        ready.push(item);
        items.push(write);
      }
      pending = [];
      if (!items.length) break;
      for (let chunkStart = 0; chunkStart < items.length;) {
        let chunkEnd = chunkStart;
        let chunkBytes = 0;
        while (chunkEnd < items.length && (chunkEnd === chunkStart || chunkBytes + items[chunkEnd]!.ct.length <= MAX_BATCH_CT_BYTES)) {
          chunkBytes += items[chunkEnd]!.ct.length;
          chunkEnd++;
        }
        const chunkReady = ready.slice(chunkStart, chunkEnd);
        const chunkItems = items.slice(chunkStart, chunkEnd);
        chunkStart = chunkEnd;
        const requireCinemaOwner = chunkReady.some(({ local }) => adapter.requiresCinemaOwner?.(local.coll, local.envelope.logicalKey));
        const reply = await client.pushBatch(chunkItems, incarnation, requireCinemaOwner ? { ...slot, requireCinemaOwner } : slot)
          .catch(failSyncWrite);
        if (incarnation !== null && reply.incarnation !== incarnation) throw vaultResetError();
        incarnation = reply.incarnation ?? incarnation;
        vaultExists = true;
        observe(reply.serverTime);
        if (reply.results.length !== chunkReady.length) throw new Error("Invalid sync batch response length");
        for (let i = 0; i < chunkReady.length; i++) {
          const { ek, local, uploadedHash } = chunkReady[i]!;
          const { coll, envelope } = local;
          const logicalKey = envelope.logicalKey;
          const result = reply.results[i]!;
          if (result.ok) {
            if (result.rev !== local.remoteRev + 1 || !Number.isSafeInteger(result.seq) || result.seq < 1) throw new Error("Invalid sync write receipt");
            await adapter.markPushed({ coll, logicalKey, remoteRev: result.rev, pushedHash: uploadedHash });
            await reclaimSubtitleBlob(options, slot, local).catch(() => undefined);
            pushed++;
          } else if (result.conflict) {
            const work = pageWork();
            const applied = await reconcile(options, slot, work, coll, ek, result.conflict);
            observe(reply.serverTime, result.conflict.hlc);
            // Re-read in reconciliation, so an edit made while the request was in flight participates too.
            work.records.push(applied);
            await applyBatch(adapter, work, { cursor, hlc, incarnation });
            if (coll === "device" && logicalKey === deviceId && (await ownEvictedAt()) != null) throw evictedDeviceError();
            if (applied.localHash !== applied.pushedHash) pending.push({ ek, local: applied, uploadedHash: applied.localHash });
          } else {
            // An insert cannot conflict with an absent row unless vault write access was lost.
            if (local.remoteRev === 0) throw vaultResetError();
            const current = await adapter.getLocalRecord(coll, logicalKey);
            if (!current) continue;
            // Without a pinned incarnation, absence could be a reset, not a pruned tombstone.
            if (current.envelope.deleted && incarnation === null) throw vaultResetError();
            const absent = { ...current, remoteRev: 0, pushedHash: null, expectedLocalHash: current.localHash };
            await applyBatch(adapter, { ...pageWork(), records: [absent] }, { cursor, hlc, incarnation });
            pending.push({ ek, local: absent, uploadedHash: absent.localHash });
          }
        }
      }
    }
    remainingConflicts += pending.length;
  }
  await applyBatch(adapter, pageWork(), { cursor, hlc, incarnation });
  return { cursor, hlc, incarnation, pulled, pushed, skippedOversized, remainingConflicts,
    presence: { ...slot, supported: presenceSupported, devices: presenceSupported ? [...presenceDevices.values()] : [], serverTime: presenceServerTime } };
}

export type SyncLeaseIdentity = Pick<SyncCycleOptions, "client" | "keys" | "deviceId"> & { purpose: string };
export interface SyncLeaseOptions extends SyncLeaseIdentity { ttlMs: number; }
export interface LeaseGrant { purpose: string; rev: number; hlc: Hlc; payload: LeasePayload; incarnation?: string | null; }

/** Server-time cooperative lease. It does not fence an external call after its TTL expires. */
export async function tryAcquireOrRenewLease(options: SyncLeaseOptions): Promise<LeaseGrant | null> {
  const { client, keys, deviceId, purpose, ttlMs } = options;
  assertVault(options);
  if (!purpose || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError("Invalid lease purpose or TTL");
  const ek = await deriveEntityKey(keys.kId, "lease", purpose);
  let { serverTime, incarnation = null } = await client.status();
  let expectedRev = 0;
  let hlc: Hlc | null = null;
  for (let round = 0; round <= MAX_RETRY_ROUNDS; round++) {
    hlc = advanceHlcLocal(hlc, serverTime, deviceId);
    const expiresAt = serverTime + ttlMs;
    if (!Number.isSafeInteger(expiresAt)) throw new RangeError("Lease expiration exceeds safe range");
    const payload: LeasePayload = { holderDeviceId: deviceId, expiresAt };
    const write = await recordWrite(keys, "lease", ek, expectedRev, { logicalKey: purpose, hlc, deviceId, deleted: false, payload });
    const result = await client.putRecord("lease", ek, write, incarnation);
    serverTime = result.serverTime;
    // Bind the grant (or retry) to the CAS transaction's incarnation, including on lazy creation.
    incarnation = result.incarnation ?? incarnation;
    if (result.ok) return serverTime >= expiresAt ? null : { purpose, rev: result.rev, hlc, payload, incarnation };
    expectedRev = result.conflict?.rev ?? 0;
    if (!result.conflict) continue;
    const current = await recordEnvelope(keys, "lease", ek, result.conflict);
    hlc = receiveHlcRemote(hlc, current.hlc, serverTime, deviceId);
    if (current.deleted) continue;
    const holder = current.payload as LeasePayload | null;
    if (!holder || holder.holderDeviceId !== current.deviceId || !Number.isSafeInteger(holder.expiresAt)) {
      throw new SyncCryptoError("Invalid lease payload");
    }
    if (holder.holderDeviceId !== deviceId && holder.expiresAt > serverTime) return null;
  }
  return null;
}

/** Release only the revision awarded to this device. A vault wipe invalidates every grant. */
export async function releaseLease(options: SyncLeaseIdentity, grant: LeaseGrant): Promise<boolean> {
  const { client, keys, deviceId, purpose } = options;
  assertVault(options);
  if (grant.purpose !== purpose || grant.payload.holderDeviceId !== deviceId) return false;
  const ek = await deriveEntityKey(keys.kId, "lease", purpose);
  const status = await client.status();
  if (!status.exists || (grant.incarnation && status.incarnation !== grant.incarnation)) return false;
  const hlc = advanceHlcLocal(grant.hlc, status.serverTime, deviceId);
  const write = await recordWrite(keys, "lease", ek, grant.rev, { logicalKey: purpose, hlc, deviceId, deleted: true, payload: null });
  return (await client.putRecord("lease", ek, write, grant.incarnation)).ok;
}
