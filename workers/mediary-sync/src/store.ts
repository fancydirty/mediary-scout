export const MAX_RECORD_BYTES = 262_144;
export const MAX_BLOB_BYTES = 20 * 1024 * 1024 + 64;
export const MAX_BATCH_SIZE = 200;
export const MAX_BATCH_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_RECORDS = 50_000;
export const MAX_VAULT_RECORD_BYTES = 64 * 1024 * 1024;
export const MAX_VAULT_BLOB_BYTES = 536_870_912;
export const MAX_VAULTS = 50_000;
export const WRITE_LIMIT = 120;
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const STALE_LOCK_MS = 15 * MINUTE;
export const MAX_DEVICES = 5;
export const PRESENCE_COALESCE_MS = 60_000;
export const EVICTED_SLOT_RETENTION_MS = 400 * DAY;
export const MAX_EVICTED_SLOTS_PER_VAULT = 64;

export const COLLECTIONS = new Set([
  "title", "season", "episode", "copy", "progress", "subtitle", "workspace", "muse_msg", "muse_thread",
  "muse_space", "memory", "user_memory", "rejected", "source", "dead_link", "msg", "connector",
  "connector_secret", "drive", "setting", "lease", "device",
]);

export interface VaultKey { id: string; authHash: string }
export interface Vault {
  auth_hash: string;
  incarnation: string;
  owner_slot: string | null;
  next_seq: number;
  record_count: number;
  record_bytes: number;
  blob_bytes: number;
  wiping: number;
  managed?: number;
}
export interface RecordInput {
  coll: string;
  ek: string;
  expectedRev: number;
  deleted: boolean;
  hlc: string;
  device: string;
  ct: string;
}
export interface RecordRow {
  coll: string;
  ek: string;
  rev: number;
  seq: number;
  deleted: number;
  hlc: string;
  device: string;
  ct: string;
}
export function envelope({ rev, seq, deleted, hlc, device, ct }: RecordRow) {
  return { rev, seq, deleted: Boolean(deleted), hlc, device, ct };
}
export type CasResult = { ok: true; rev: number; seq: number } |
  { ok: false; conflict: ReturnType<typeof envelope> | null };
export interface BlobRow { size_bytes: number }
export interface DeviceSlotRow {
  slot: string;
  created_at: number;
  last_seen_at: number;
  evicted_at: number | null;
}
export function devicePresence(row: DeviceSlotRow) {
  return { slot: row.slot, createdAt: row.created_at, lastSeenAt: row.last_seen_at, evictedAt: row.evicted_at };
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfter?: number) {
    super(code);
  }
}
export const unauthorized = () => new HttpError(401, "unauthorized");
export const busy = () => new HttpError(503, "busy", 1);
export const mailboxFull = () => new HttpError(507, "mailbox_full");
export const deviceLimitReached = () => new HttpError(403, "device_limit_reached");
export const deviceEvicted = () => new HttpError(403, "device_evicted");
export const deviceUnregistered = () => new HttpError(403, "device_unregistered");
export const notVaultOwner = () => new HttpError(403, "not_vault_owner");
export const paymentRequired = () => new HttpError(402, "payment_required");

export interface SyncStore {
  getVault(id: string): Promise<Vault | null>;
  createVault(key: VaultKey, now: number): Promise<Vault | null>;
  touch(key: VaultKey, now: number): Promise<Vault | null>;
  readChanges(key: VaultKey, since: number, limit: number, now: number, deviceSlot?: string):
    Promise<{ vault: Vault; rows: RecordRow[]; devices?: DeviceSlotRow[] } | null>;
  claimDevice(key: VaultKey, slot: string, now: number, expectedIncarnation?: string):
    Promise<{ incarnation: string; device: DeviceSlotRow; liveCount: number; devices: DeviceSlotRow[] } | null>;
  offerLink(key: VaultKey, ownerSlot: string, incarnation: string, id: string, sealed: string, expiresAt: number): Promise<boolean>;
  collectLink(id: string, now: number): Promise<string | null>;
  handoff(key: VaultKey, input: { record: RecordInput; previousSlot: string; nextSlot: string; caller: string;
    now: number; expectedIncarnation: string }): Promise<{ rev: number; seq: number } | null>;
  evictDevice(key: VaultKey, slot: string, now: number, callerSlot: string, expectedIncarnation: string): Promise<boolean>;
  listDevices(key: VaultKey, now: number): Promise<DeviceSlotRow[] | null>;
  isDeviceEvicted(vaultId: string, slot: string): Promise<boolean>;
  isDeviceLive(vaultId: string, slot: string): Promise<boolean>;
  chargeWrite(key: VaultKey, now: number): Promise<"ok" | "limited" | "unavailable">;
  writeRecords(key: VaultKey, items: RecordInput[], now: number, expectedIncarnation?: string,
    owner?: { slot: string; initialize: boolean }):
    Promise<{ incarnation: string; results: CasResult[] } | null>;
  getBlob(vaultId: string, blobId: string): Promise<BlobRow | null>;
  insertBlob(lock: VaultLock, blobId: string, size: number, now: number): Promise<boolean>;
  removeBlob(lock: VaultLock, blobId: string): Promise<boolean>;
  lock(key: VaultKey, owner: string, kind: "blob" | "wipe", now: number, staleBefore?: number): Promise<VaultLock | null>;
  unlock(lock: VaultLock): Promise<void>;
  markWiping(lock: VaultLock): Promise<void>;
  removeVault(lock: VaultLock): Promise<void>;
  staleVaults(cutoff: number, staleLockCutoff: number, afterId: string, limit: number): Promise<Array<{ id: string; auth_hash: string }>>;
  maintainManaged?(bucket: BlobBucket, now: number, clock: () => number): Promise<void>;
  prune(tombstonesBefore: number, windowMinute: number, evictedSlotsBefore?: number): Promise<boolean>;
}
export interface VaultLock { vaultId: string; owner: string }

export interface BlobBucket {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>;
  put(key: string, data: ArrayBuffer): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; limit: number; cursor?: string }):
    Promise<{ objects: Array<{ key: string }> } & ({ truncated: true; cursor: string } | { truncated: false })>;
}
