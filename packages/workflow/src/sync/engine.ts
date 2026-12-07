import {
  hashSyncEnvelope, type LocalSyncRecord, type RemoteSyncApplication, type SyncApplyBatch, type SyncCheckpoint,
  type SyncStorageAdapter,
} from "./adapter.js";
import { MediarySyncHttpClient, SYNC_BATCH_LIMIT, SyncHttpError, type SyncBatchWrite, type SyncStoredRecord } from "./client.js";
import { openSyncBlob, openSyncRecord, sealSyncBlob, sealSyncRecord, SyncCryptoError, type SyncEnvelope } from "./codec.js";
import { sanitizeDriveEnvelope } from "./drive.js";
import { advanceHlcLocal, deriveBlobId, deriveEntityKey, isSyncCollection, receiveHlcRemote, type Hlc, type SyncCollection } from "./identity.js";
import { sha256Hex, type VaultKeys } from "./key.js";
import {
  detectWorkspaceConflict, mergeSyncEnvelope, type LeasePayload,
  type SubtitlePayload, type WorkspaceConflict, type WorkspacePayload,
} from "./merge.js";

const MAX_RETRY_ROUNDS = 3;

export interface SyncCycleOptions {
  client: MediarySyncHttpClient;
  keys: VaultKeys;
  adapter: SyncStorageAdapter;
  deviceId: string;
  pageSize?: number;
}

export interface SyncCycleResult extends SyncCheckpoint {
  pulled: number;
  pushed: number;
  /** CAS still contended; these records remain dirty for the next cycle. */
  remainingConflicts: number;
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

async function recordWrite(keys: VaultKeys, coll: SyncCollection, ek: string, expectedRev: number, envelope: SyncEnvelope): Promise<SyncBatchWrite> {
  const ct = await sealSyncRecord(keys, { ...envelope, coll, ek, targetRev: expectedRev + 1 });
  return { coll, ek, expectedRev, deleted: envelope.deleted, hlc: envelope.hlc, device: envelope.deviceId, ct };
}

async function recordEnvelope(keys: VaultKeys, coll: SyncCollection, ek: string, record: SyncStoredRecord): Promise<SyncEnvelope> {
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

async function reconcile(options: SyncCycleOptions, work: PageWork, coll: SyncCollection, ek: string, remote: SyncStoredRecord): Promise<RemoteSyncApplication> {
  const { adapter, keys, client } = options;
  const decoded = await recordEnvelope(keys, coll, ek, remote);
  const sha256 = subtitleHash(coll, decoded);
  if (sha256 && !work.blobs.has(sha256) && await adapter.hasBlob?.(sha256) === false) {
    const blobId = await deriveBlobId(keys.kId, sha256);
    const envelope = await client.getBlob(blobId);
    work.blobs.set(sha256, await openSyncBlob(keys, blobId, envelope, sha256));
  }
  const local = await adapter.getLocalRecord(coll, decoded.logicalKey);
  const localEnvelope = local && exportEnvelope(coll, local.envelope);
  // Lease state is server-authoritative. Never synthesize or re-push a merged lease.
  const remoteEnvelope = exportEnvelope(coll, decoded);
  const envelope = localEnvelope && coll !== "lease" ? mergeSyncEnvelope(coll, localEnvelope, remoteEnvelope) : remoteEnvelope;
  if (coll === "workspace" && localEnvelope) {
    const conflict = detectWorkspaceConflict(localEnvelope as SyncEnvelope<WorkspacePayload>, remoteEnvelope as SyncEnvelope<WorkspacePayload>);
    if (conflict) work.workspaceConflicts.push(conflict);
  }
  const localHash = await hashSyncEnvelope(envelope);
  const pushedHash = await hashSyncEnvelope(decoded);
  return { coll, envelope, remoteRev: remote.rev, localHash, pushedHash, expectedLocalHash: local?.localHash ?? null };
}

async function ensureRemoteBlob(
  { keys, client, adapter }: SyncCycleOptions, sha256: string, vaultExists: boolean,
): Promise<number | null> {
  const blobId = await deriveBlobId(keys.kId, sha256);
  if (vaultExists) {
    try {
      if (await client.headBlob(blobId)) return null;
    } catch (error) {
      // HEAD deliberately responds 401, not 404, before lazy vault creation.
      // Only a fresh authenticated status asserting absence permits an upload.
      if (!(error instanceof SyncHttpError) || error.status !== 401 || (await client.status()).exists) throw error;
    }
  }
  const source = await adapter.readBlob?.(sha256);
  if (!source) throw new SyncCryptoError("Missing local subtitle blob");
  const bytes = new Uint8Array(source);
  if (await sha256Hex(bytes) !== sha256) throw new SyncCryptoError("Corrupt local subtitle blob");
  const encrypted = await sealSyncBlob(keys, blobId, bytes);
  return (await client.putBlob(blobId, encrypted)).serverTime;
}

/** Run serially per adapter/vault; local edits may race but must respect the adapter's guarded apply contract. */
export async function runSyncCycle(options: SyncCycleOptions): Promise<SyncCycleResult> {
  const { client, adapter, keys, deviceId, pageSize } = options;
  assertVault(options);
  let { cursor, hlc } = await adapter.loadCheckpoint();
  let pulled = 0;
  let pushed = 0;
  let remainingConflicts = 0;
  let vaultExists: boolean;
  const observe = (serverTime: number, remoteHlc?: Hlc) => {
    hlc = remoteHlc === undefined ? advanceHlcLocal(hlc, serverTime, deviceId) : receiveHlcRemote(hlc, remoteHlc, serverTime, deviceId);
  };
  do {
    const page = await client.changes(cursor, pageSize);
    vaultExists = page.exists;
    if (!Number.isSafeInteger(page.nextSeq) || page.nextSeq < 0 ||
        (page.exists && page.nextSeq < cursor) || (!page.exists && (page.nextSeq !== 0 || page.changes.length || page.hasMore)) ||
        (page.hasMore && !page.changes.length)) throw new Error("Invalid sync pagination response");
    observe(page.serverTime);
    const work = pageWork();
    let previousSeq = cursor;
    for (const change of page.changes) {
      if (!isSyncCollection(change.coll) || !Number.isSafeInteger(change.seq) || change.seq <= previousSeq || change.seq > page.nextSeq) {
        throw new Error("Invalid sync change sequence");
      }
      work.records.push(await reconcile(options, work, change.coll, change.ek, change));
      observe(page.serverTime, change.hlc);
      previousSeq = change.seq;
    }
    if (page.changes.length && previousSeq !== page.nextSeq) throw new Error("Invalid sync page cursor");
    await applyBatch(adapter, work, { cursor: page.nextSeq, hlc });
    cursor = page.nextSeq;
    pulled += work.records.length;
    if (!page.hasMore) break;
  } while (true);

  const dirty = (await adapter.listDirtyRecords()).filter(record => record.coll !== "lease" && record.localHash !== record.pushedHash);
  const uploadedBlobs = new Set<string>();
  for (let start = 0; start < dirty.length; start += SYNC_BATCH_LIMIT) {
    let pending: PendingWrite[] = await Promise.all(dirty.slice(start, start + SYNC_BATCH_LIMIT).map(async record => ({
      local: record, ek: await deriveEntityKey(keys.kId, record.coll, record.envelope.logicalKey), uploadedHash: record.localHash,
    })));
    for (let round = 0; pending.length && round <= MAX_RETRY_ROUNDS; round++) {
      const items: SyncBatchWrite[] = [];
      for (const item of pending) {
        const { coll, envelope, remoteRev } = item.local;
        const outgoing = exportEnvelope(coll, envelope);
        const sha256 = subtitleHash(coll, outgoing);
        if (sha256 && !uploadedBlobs.has(sha256)) {
          const time = await ensureRemoteBlob(options, sha256, vaultExists);
          if (time !== null) observe(time);
          uploadedBlobs.add(sha256);
          vaultExists = true;
        }
        items.push(await recordWrite(keys, coll, item.ek, remoteRev, outgoing));
      }
      const reply = await client.pushBatch(items);
      vaultExists = true;
      observe(reply.serverTime);
      if (reply.results.length !== pending.length) throw new Error("Invalid sync batch response length");
      const retries: PendingWrite[] = [];
      for (let i = 0; i < pending.length; i++) {
        const { ek, local, uploadedHash } = pending[i]!;
        const { coll, envelope } = local;
        const logicalKey = envelope.logicalKey;
        const result = reply.results[i]!;
        if (result.ok) {
          if (result.rev !== local.remoteRev + 1 || !Number.isSafeInteger(result.seq) || result.seq < 1) throw new Error("Invalid sync write receipt");
          await adapter.markPushed({ coll, logicalKey, remoteRev: result.rev, pushedHash: uploadedHash });
          pushed++;
        } else if (result.conflict) {
          const work = pageWork();
          const applied = await reconcile(options, work, coll, ek, result.conflict);
          observe(reply.serverTime, result.conflict.hlc);
          // Re-read in reconciliation, so an edit made while the request was in flight participates too.
          work.records.push(applied);
          await applyBatch(adapter, work, { cursor, hlc });
          if (applied.localHash !== applied.pushedHash) retries.push({ ek, local: applied, uploadedHash: applied.localHash });
        } else {
          const current = await adapter.getLocalRecord(coll, logicalKey);
          if (!current) continue;
          if (current.envelope.deleted) {
            await adapter.markPushed({ coll, logicalKey, remoteRev: 0, pushedHash: current.localHash });
          } else {
            const absent = { ...current, remoteRev: 0, pushedHash: null, expectedLocalHash: current.localHash };
            await applyBatch(adapter, { ...pageWork(), records: [absent] }, { cursor, hlc });
            retries.push({ ek, local: absent, uploadedHash: absent.localHash });
          }
        }
      }
      pending = retries;
    }
    remainingConflicts += pending.length;
  }
  await applyBatch(adapter, pageWork(), { cursor, hlc });
  return { cursor, hlc, pulled, pushed, remainingConflicts };
}

export type SyncLeaseIdentity = Pick<SyncCycleOptions, "client" | "keys" | "deviceId"> & { purpose: string };
export interface SyncLeaseOptions extends SyncLeaseIdentity { ttlMs: number; }
export interface LeaseGrant { purpose: string; rev: number; hlc: Hlc; payload: LeasePayload; }

/** Server-time cooperative lease. It does not fence an external call after its TTL expires. */
export async function tryAcquireOrRenewLease(options: SyncLeaseOptions): Promise<LeaseGrant | null> {
  const { client, keys, deviceId, purpose, ttlMs } = options;
  assertVault(options);
  if (!purpose || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError("Invalid lease purpose or TTL");
  const ek = await deriveEntityKey(keys.kId, "lease", purpose);
  let { serverTime } = await client.status();
  let expectedRev = 0;
  let hlc: Hlc | null = null;
  for (let round = 0; round <= MAX_RETRY_ROUNDS; round++) {
    hlc = advanceHlcLocal(hlc, serverTime, deviceId);
    const expiresAt = serverTime + ttlMs;
    if (!Number.isSafeInteger(expiresAt)) throw new RangeError("Lease expiration exceeds safe range");
    const payload: LeasePayload = { holderDeviceId: deviceId, expiresAt };
    const write = await recordWrite(keys, "lease", ek, expectedRev, { logicalKey: purpose, hlc, deviceId, deleted: false, payload });
    const result = await client.putRecord("lease", ek, write);
    serverTime = result.serverTime;
    if (result.ok) return serverTime >= expiresAt ? null : { purpose, rev: result.rev, hlc, payload };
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
  const { serverTime } = await client.status();
  const hlc = advanceHlcLocal(grant.hlc, serverTime, deviceId);
  const write = await recordWrite(keys, "lease", ek, grant.rev, { logicalKey: purpose, hlc, deviceId, deleted: true, payload: null });
  return (await client.putRecord("lease", ek, write)).ok;
}