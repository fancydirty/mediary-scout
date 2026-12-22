import { sameHash } from "./auth.js";
import {
  DAY, EVICTED_SLOT_RETENTION_MS, MAX_VAULT_BLOB_BYTES, MINUTE, STALE_LOCK_MS, HttpError, busy, mailboxFull, unauthorized,
  type BlobBucket, type SyncStore, type Vault, type VaultKey, type VaultLock,
} from "./store.js";

// Active locks (<15m) are never stolen; dead isolates (>=15m) self-heal forward
// (blob -> blob/wipe; interrupted wipe -> wipe only).
export async function takeLock(
  store: SyncStore, key: VaultKey, kind: "blob" | "wipe", now: () => number,
  checkAccess: () => Promise<Vault>,
): Promise<VaultLock> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const lock = await store.lock(key, crypto.randomUUID(), kind, now());
    if (lock) return lock;
    await checkAccess();
    await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
  }
  throw busy();
}

export function blobKey(vaultId: string, blobId: string): string {
  return `${vaultId}/${blobId}`;
}

export async function putBlob(
  store: SyncStore, bucket: BlobBucket, lock: VaultLock, vault: Vault, blobId: string, data: ArrayBuffer, now: number,
): Promise<number> {
  const key = blobKey(lock.vaultId, blobId);
  const existing = await store.getBlob(lock.vaultId, blobId);
  if (existing) {
    const object = await bucket.head(key);
    if (object?.size !== existing.size_bytes) {
      // A retry can repair a missing object without changing accounting. A
      // differently sized retry cannot reconstruct the indexed ciphertext.
      if (data.byteLength !== existing.size_bytes) throw new HttpError(409, "blob_size_mismatch");
      await bucket.put(key, data);
    }
    return existing.size_bytes;
  }
  if (vault.blob_bytes + data.byteLength > MAX_VAULT_BLOB_BYTES) throw mailboxFull();

  try {
    await bucket.put(key, data);
    if (!await store.insertBlob(lock, blobId, data.byteLength, now)) throw mailboxFull();
  } catch (error) {
    // D1 can fail ambiguously (commit made but reply lost). Never delete a
    // committed object to compensate. If either service stays unavailable,
    // a later PUT/DELETE or vault wipe reconciles the unindexed object.
    if (!await store.getBlob(lock.vaultId, blobId)) await bucket.delete(key);
    throw error;
  }
  return data.byteLength;
}

export async function deleteBlob(store: SyncStore, bucket: BlobBucket, lock: VaultLock, blobId: string) {
  await bucket.delete(blobKey(lock.vaultId, blobId));
  return store.removeBlob(lock, blobId);
}

export async function wipe(store: SyncStore, bucket: BlobBucket, lock: VaultLock): Promise<void> {
  await store.markWiping(lock);
  // List the prefix, not the D1 index: also erase orphaned R2 objects from
  // interrupted/unconfirmed uploads. R2 permits 1,000 keys per batch delete.
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `${lock.vaultId}/`, limit: 1000, ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await store.removeVault(lock);
}

export async function requireTouched(store: SyncStore, key: VaultKey, now: number): Promise<Vault> {
  const vault = await store.touch(key, now);
  if (vault) return vault;
  const current = await store.getVault(key.id);
  if (current?.wiping && sameHash(current.auth_hash, key.authHash)) throw busy();
  throw unauthorized();
}

export async function maintain(store: SyncStore, bucket: BlobBucket, now: number,
  options: { managed?: boolean; clock?: () => number } = {}): Promise<void> {
  // A failed managed job must not starve unrelated legacy vaults, or vice versa.
  let failed = false;
  if (options.managed !== false) {
    try { await store.maintainManaged?.(bucket, now, options.clock ?? (() => now)); } catch { failed = true; }
  }
  // Bound per-run work; further eligible rows are picked up on subsequent runs.
  for (let i = 0; i < 20; i++) {
    if (!await store.prune(now - 90 * DAY, Math.floor(now / MINUTE), now - EVICTED_SLOT_RETENTION_MS)) break;
  }
  const cutoff = now - 180 * DAY;
  const staleLockCutoff = now - STALE_LOCK_MS;
  let after = "";
  for (let i = 0; i < 10; i++) {
    const stale = await store.staleVaults(cutoff, staleLockCutoff, after, 20);
    for (const vault of stale) {
      after = vault.id;
      try {
        // Recheck last_seen_at / stranded wipe lock when taking the lock, not just when listing.
        const lock = await store.lock({ id: vault.id, authHash: vault.auth_hash }, crypto.randomUUID(), "wipe", now, cutoff);
        if (!lock) continue;
        try {
          await wipe(store, bucket, lock);
        } finally {
          await store.unlock(lock);
        }
      } catch {
        failed = true;
      }
    }
    if (stale.length < 20) break;
  }
  // Let the runtime mark this run as failed without emitting any storage error
  // details (which may contain keys or payloads).
  if (failed) throw new Error("Mediary Sync maintenance incomplete");
}
