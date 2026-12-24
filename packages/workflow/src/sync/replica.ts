import {
  hashSyncEnvelope, syncRecordKey, type LocalSyncRecord, type SyncApplyBatch, type SyncCheckpoint, type SyncPushReceipt,
  type SyncRecordKey, type SyncStorageAdapter,
} from "./adapter.js";
import { type SyncEnvelope } from "./codec.js";
import { sanitizeDriveEnvelope } from "./drive.js";
import { advanceHlcLocal, type Hlc, type SyncCollection } from "./identity.js";
import { sha256Hex } from "./key.js";
import { mergeSyncEnvelope, type SyncPayloads } from "./merge.js";
import { isPrimaryMobileSettingKey } from "./mobile-snapshots.js";

export type ReplicaRow<C extends SyncCollection = SyncCollection> = LocalSyncRecord<C>;

export interface ReplicaReader {
  getRecord<C extends SyncCollection>(coll: C, logicalKey: string): Promise<ReplicaRow<C> | null>;
  /** Return existing rows indexed by syncRecordKey within this transaction. */
  getRecordsBatch?(keys: readonly SyncRecordKey[]): Promise<Map<string, ReplicaRow>>;
  listDirtyRecords(): Promise<readonly ReplicaRow[]>;
  getCheckpoint(): Promise<SyncCheckpoint>;
  /** Check live subtitle references; an empty exclusion checks all keys. */
  isSubtitleBlobShared?(sha256: string, excludingLogicalKey: string): Promise<boolean>;
}

export interface ReplicaWriter extends ReplicaReader {
  putRecord(row: ReplicaRow): Promise<void>;
  setCheckpoint(checkpoint: SyncCheckpoint): Promise<void>;
}

/** read observes a consistent snapshot; write serializes and commits the
 * callback atomically, rolling it back if it throws. Don't retain a reader or
 * writer beyond its callback or expose mutable references into the store. */
export interface ReplicaStore {
  read<T>(fn: (reader: ReplicaReader) => Promise<T>): Promise<T>;
  write<T>(fn: (writer: ReplicaWriter) => Promise<T>): Promise<T>;
}

/** Optional immutable, content-addressed cache. A failed DB transaction may
 * leave an unreferenced cached blob, but no visible row or checkpoint change. */
export interface ReplicaBlobs {
  read(sha256: string): Promise<Uint8Array | null>;
  put(sha256: string, bytes: Uint8Array): Promise<void>;
}

export interface ReplicaHooks {
  deferBlob?(sha256: string): Promise<boolean>;
  /** Update derived projections within the same transaction. Do not reenter
   * the store, call the network, or publish uncommitted changes from this hook. */
  applyRemoteBatch?(writer: ReplicaWriter, batch: SyncApplyBatch): Promise<void>;
}

export class ReplicaRaceError extends Error {
  override name = "ReplicaRaceError";
  constructor() { super("Replica changed during sync; retry the cycle"); }
}

const maxClock = (a: Hlc | null, b: Hlc | null) => a === null || (b !== null && b > a) ? b : a;
function observeEnvelope(hlc: Hlc | null, envelope: SyncEnvelope): Hlc {
  let latest = maxClock(hlc, envelope.hlc)!;
  for (const version of envelope.mergeState ?? []) latest = maxClock(latest, version.hlc)!;
  return latest;
}

async function readRecords(reader: ReplicaReader, keys: readonly SyncRecordKey[]) {
  if (keys.length && reader.getRecordsBatch) return reader.getRecordsBatch(keys);
  // Don't close a transaction with other reads still using its reader after a failure.
  const rows = await Promise.allSettled(keys.map(async ({ coll, logicalKey }) => reader.getRecord(coll, logicalKey)));
  const found = new Map<string, ReplicaRow>();
  for (const row of rows) {
    if (row.status === "rejected") throw row.reason;
    if (row.value) found.set(syncRecordKey(row.value.coll, row.value.envelope.logicalKey), row.value);
  }
  return found;
}

export class EnvelopeReplicaAdapter implements SyncStorageAdapter {
  constructor(private readonly options: { store: ReplicaStore; deviceId: string; blobs?: ReplicaBlobs; hooks?: ReplicaHooks }) {}

  loadCheckpoint() { return this.options.store.read(reader => reader.getCheckpoint()); }
  getLocalRecord<C extends SyncCollection>(coll: C, logicalKey: string) {
    return this.options.store.read(reader => reader.getRecord(coll, logicalKey));
  }
  getLocalRecordsBatch(keys: readonly SyncRecordKey[]) {
    return this.options.store.read(reader => readRecords(reader, keys));
  }
  listDirtyRecords() {
    return this.options.store.read(async reader => (await reader.listDirtyRecords()).filter(row =>
      row.coll !== "setting" || !isPrimaryMobileSettingKey(row.envelope.logicalKey)));
  }

  async markPushed(receipt: SyncPushReceipt): Promise<void> {
    await this.options.store.write(async writer => {
      const row = await writer.getRecord(receipt.coll, receipt.logicalKey);
      if (row && row.localHash === receipt.pushedHash && receipt.remoteRev >= row.remoteRev) {
        await writer.putRecord({ ...row, remoteRev: receipt.remoteRev, pushedHash: receipt.pushedHash });
      }
    });
  }

  async applyRemoteBatch(batch: SyncApplyBatch): Promise<void> {
    const { store, blobs, hooks, deviceId } = this.options;
    // Immutable cache entries may outlive a failed apply. Stage them outside
    // the transaction so slow cache IO cannot block local replica edits.
    if (blobs) for (const { sha256, bytes } of batch.blobs) await blobs.put(sha256, bytes);
    await store.write(async writer => {
      const current = await writer.getCheckpoint();
      const { cursor, incarnation } = batch.checkpoint;
      if (cursor < current.cursor || (current.incarnation && incarnation && current.incarnation !== incarnation)) throw new ReplicaRaceError();
      let hlc = maxClock(current.hlc, batch.checkpoint.hlc);
      // Check the whole page's preconditions before mutating the replica.
      const rows = await readRecords(writer, batch.records.map(({ coll, envelope }) => ({ coll, logicalKey: envelope.logicalKey })));
      for (const record of batch.records) {
        const existing = rows.get(syncRecordKey(record.coll, record.envelope.logicalKey));
        if ((existing?.localHash ?? null) !== record.expectedLocalHash) throw new ReplicaRaceError();
        hlc = observeEnvelope(hlc, record.envelope);
      }
      for (const { expectedLocalHash: _expected, ...row } of batch.records) await writer.putRecord(row);
      await writer.setCheckpoint({ cursor, hlc, incarnation: incarnation ?? current.incarnation ?? null });
      for (const conflict of batch.workspaceConflicts) {
        const original = conflict.conflictCopyPath;
        const content = conflict.losingContent;
        const digest = await sha256Hex(content);
        const stem = original.slice("memories/".length, -3).slice(0, 30);
        // Deterministic probing preserves a third branch even when a user's
        // existing file happens to occupy our first digest-suffixed name.
        for (let attempt = 0;; attempt++) {
          const n = attempt > 1 ? `-${(attempt - 1).toString(36)}` : "";
          const path = attempt === 0 ? original : `memories/${stem.slice(0, 30 - n.length)}-${digest.slice(0, 12)}${n}.md`;
          const existing = await writer.getRecord("workspace", path);
          // Only digest-suffixed tombstones identify this branch's content.
          if (existing?.envelope.payload?.content === content || (attempt > 0 && existing?.envelope.deleted)) break;
          if (existing) continue;
          await authorReplicaRecordInTransaction(writer, {
            coll: "workspace", logicalKey: path, deviceId, nowMs: 0, payload: { path, content, contentHash: digest },
          });
          break;
        }
      }
      await hooks?.applyRemoteBatch?.(writer, batch);
    });
  }

  /** With no cache configured this is a metadata-only replica; the client
   * still supports on-demand downloadSyncBlob independently of the store. */
  async deferBlob(sha256: string): Promise<boolean> {
    return !this.options.blobs || await this.options.hooks?.deferBlob?.(sha256) === true;
  }
  async readBlob(sha256: string): Promise<Uint8Array | null> {
    return await this.options.blobs?.read(sha256) ?? null;
  }
  async hasBlob(sha256: string): Promise<boolean> {
    const bytes = await this.readBlob(sha256);
    return bytes !== null && await sha256Hex(bytes) === sha256;
  }
  async isBlobReferenced(sha256: string): Promise<boolean> {
    // Without reference tracking, keep the blob rather than risk deleting it.
    return this.options.store.read(async reader => await reader.isSubtitleBlobShared?.(sha256, "") !== false);
  }
}

type ReplicaAuthorBase<C extends SyncCollection> = {
  coll: C;
  logicalKey: string;
  deviceId: string;
  nowMs?: number;
};
type ConcreteReplicaAuthorInput<C extends SyncCollection> = ReplicaAuthorBase<C> &
  ({ deleted?: false; payload: SyncPayloads[C] } | { deleted: true; payload?: null });
type DerivedReplicaAuthorInput<C extends SyncCollection> = ReplicaAuthorBase<C> & {
  deleted?: false;
  /** Derive a payload from the transactional snapshot. Return null to skip the edit and its clock. */
  payload: (hlc: Hlc, previous: ReplicaRow<C> | null) => SyncPayloads[C] | null;
};
export type ReplicaAuthorInput<C extends SyncCollection> = ConcreteReplicaAuthorInput<C> | DerivedReplicaAuthorInput<C>;

/** Author a local edit and its clock in a single transaction. */
export function authorReplicaRecord<C extends SyncCollection>(input: DerivedReplicaAuthorInput<C> & { store: ReplicaStore }): Promise<ReplicaRow<C> | null>;
export function authorReplicaRecord<C extends SyncCollection>(input: ConcreteReplicaAuthorInput<C> & { store: ReplicaStore }): Promise<ReplicaRow<C>>;
export function authorReplicaRecord<C extends SyncCollection>(input: ReplicaAuthorInput<C> & { store: ReplicaStore }): Promise<ReplicaRow<C> | null>;
export function authorReplicaRecord<C extends SyncCollection>(input: ReplicaAuthorInput<C> & { store: ReplicaStore }): Promise<ReplicaRow<C> | null> {
  return input.store.write(writer => authorReplicaRecordInTransaction(writer, input));
}

// Also used by the epoch CAS, whose read and edit must share one transaction.
export function authorReplicaRecordInTransaction<C extends SyncCollection>(writer: ReplicaWriter, input: DerivedReplicaAuthorInput<C>): Promise<ReplicaRow<C> | null>;
export function authorReplicaRecordInTransaction<C extends SyncCollection>(writer: ReplicaWriter, input: ConcreteReplicaAuthorInput<C>): Promise<ReplicaRow<C>>;
export function authorReplicaRecordInTransaction<C extends SyncCollection>(writer: ReplicaWriter, input: ReplicaAuthorInput<C>): Promise<ReplicaRow<C> | null>;
export async function authorReplicaRecordInTransaction<C extends SyncCollection>(writer: ReplicaWriter, input: ReplicaAuthorInput<C>): Promise<ReplicaRow<C> | null> {
  const { coll, logicalKey, deviceId, nowMs = Date.now(), payload: edit } = input;
  if (coll === "lease" || (coll === "device" && input.deleted) || (coll === "setting" && isPrimaryMobileSettingKey(logicalKey)) ||
      !logicalKey || !deviceId || deviceId.length > 64 ||
      (!input.deleted && (edit === null || edit === undefined))) throw new TypeError("Invalid local replica edit");
  const previous = await writer.getRecord(coll, logicalKey);
  const checkpoint = await writer.getCheckpoint();
  const hlc = advanceHlcLocal(previous ? observeEnvelope(checkpoint.hlc, previous.envelope) : checkpoint.hlc, nowMs, deviceId);
  let payload: SyncPayloads[C] | null;
  if (typeof edit === "function") {
    payload = (edit as DerivedReplicaAuthorInput<C>["payload"])(hlc, previous);
    if (payload === null) return null;
    if (payload === undefined) throw new TypeError("Invalid local replica edit");
  } else {
    payload = edit ?? null;
  }
  const authored: SyncEnvelope<SyncPayloads[C]> = { logicalKey, hlc, deviceId, deleted: input.deleted === true, payload };
  const clean = coll === "drive" ? sanitizeDriveEnvelope(authored) as typeof authored : authored;
  const envelope = previous ? mergeSyncEnvelope(coll, previous.envelope, clean) : clean;
  const row: ReplicaRow<C> = {
    coll, envelope, localHash: await hashSyncEnvelope(envelope), remoteRev: previous?.remoteRev ?? 0, pushedHash: previous?.pushedHash ?? null,
  };
  if (coll === "subtitle" && input.deleted === true && envelope.deleted) {
    const old = previous as ReplicaRow<"subtitle"> | null;
    const sha = old?.envelope.payload?.sha256 ?? old?.reclaimBlobSha256;
    if (sha && /^[a-f0-9]{64}$/.test(sha) && await writer.isSubtitleBlobShared?.(sha, logicalKey) === false) row.reclaimBlobSha256 = sha;
  }
  await writer.putRecord(row);
  await writer.setCheckpoint({ ...checkpoint, hlc });
  return row;
}
