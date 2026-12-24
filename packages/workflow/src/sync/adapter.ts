import { canonicalJsonStringify, type SyncEnvelope } from "./codec.js";
import type { Hlc, SyncCollection } from "./identity.js";
import { sha256Hex } from "./key.js";
import type { SyncPayloads, WorkspaceConflict } from "./merge.js";

export interface SyncCheckpoint {
  cursor: number;
  hlc: Hlc | null;
  incarnation?: string | null;
}

export interface LocalSyncRecord<C extends SyncCollection = SyncCollection> {
  coll: C;
  envelope: SyncEnvelope<SyncPayloads[C]>;
  /** Revision last observed on the Worker; zero is absent. */
  remoteRev: number;
  localHash: string;
  pushedHash: string | null;
  /** Local-only digest of the blob formerly referenced by a subtitle tombstone. */
  reclaimBlobSha256?: string;
}

export interface RemoteSyncApplication extends LocalSyncRecord {
  /** Observed before applying; fail atomically if local data changed in the meantime. */
  expectedLocalHash: string | null;
}

export interface SyncApplyBatch {
  records: readonly RemoteSyncApplication[];
  blobs: readonly { sha256: string; bytes: Uint8Array }[];
  workspaceConflicts: readonly WorkspaceConflict[];
  /** CAS reconciliation persists the clock without moving the pull cursor. */
  checkpoint: SyncCheckpoint;
}

export interface SyncPushReceipt {
  coll: SyncCollection;
  logicalKey: string;
  remoteRev: number;
  pushedHash: string;
}

export type SyncRecordKey = { coll: SyncCollection; logicalKey: string };
export const syncRecordKey = (coll: SyncCollection, logicalKey: string) => `${coll}\0${logicalKey}`;

export interface SyncStorageAdapter {
  loadCheckpoint(): Promise<SyncCheckpoint>;
  getLocalRecord(coll: SyncCollection, logicalKey: string): Promise<LocalSyncRecord | null>;
  /** One consistent snapshot, indexed by syncRecordKey. Missing rows are omitted. */
  getLocalRecordsBatch?(keys: readonly SyncRecordKey[]): Promise<Map<string, LocalSyncRecord>>;
  /**
   * Guard expectedLocalHash before atomically storing records (including mergeState), workspace conflict copies,
   * and the checkpoint (including incarnation). Verified, immutable blobs may be staged before the transaction.
   * A conflict copy must not replace unrelated content; replay of the same copy should be harmless.
   */
  applyRemoteBatch(batch: SyncApplyBatch): Promise<void>;
  /** Return at most one snapshot per (collection, logical key). Lease writes use the lease API. */
  listDirtyRecords(): Promise<readonly LocalSyncRecord[]>;
  /** Update sync metadata only: do not overwrite a local edit that raced the upload. */
  markPushed(receipt: SyncPushReceipt): Promise<void>;
  /** Return true only if local bytes exist and their digest matches sha256.
   * Without a verified cache hit, the engine downloads and verifies the blob. */
  hasBlob?(sha256: string): Promise<boolean>;
  /** Apply metadata now and let this device fetch/cache the subtitle when needed. */
  deferBlob?(sha256: string): Promise<boolean>;
  readBlob?(sha256: string): Promise<Uint8Array | null>;
  /** Return false only when this digest has no remaining subtitle references. */
  isBlobReferenced?(sha256: string): Promise<boolean>;
}

/** Same hash for locally authored and remotely applied envelopes; excludes wire address and CAS revision. */
export function hashSyncEnvelope({ logicalKey, hlc, deviceId, deleted, payload, mergeState }: SyncEnvelope): Promise<string> {
  return sha256Hex(canonicalJsonStringify({ logicalKey, hlc, deviceId, deleted, payload, mergeState }));
}
