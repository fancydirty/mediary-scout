import { blobKey } from "./blobs.js";
import { consumeProof, signedBody, type CinemaRequest } from "./cinema-proof.js";
import { dataBatch, dataSession, type DataSession } from "./cinema-session.js";
import { badRequest, forbidden } from "./control.js";
import { batch, guard } from "./d1-batch.js";
import { busy, HttpError, mailboxFull, MAX_BLOB_BYTES, MAX_VAULT_BLOB_BYTES, STALE_LOCK_MS } from "./store.js";

type Index = { size_bytes: number | null; storage_key: string | null; blob_bytes: number };

async function lockBlob(c: CinemaRequest, m: DataSession) {
  const owner = crypto.randomUUID();
  for (let i = 0; i < 5; i++) {
    const now = c.clock();
    const [lock] = await dataBatch(c, m, [
      c.config.db.prepare(`INSERT INTO vault_locks(vault_id,owner,kind,acquired_at) VALUES(?,?,'blob',?)
        ON CONFLICT(vault_id) DO UPDATE SET owner=excluded.owner,acquired_at=excluded.acquired_at
        WHERE kind='blob' AND acquired_at<=? RETURNING owner`).bind(m.vault_id, owner, now, now - STALE_LOCK_MS),
    ]);
    if (lock!.results.length) return owner;
    await new Promise(resolve => setTimeout(resolve, 15 * (i + 1)));
  }
  throw busy();
}

export async function cinemaBlob(c: CinemaRequest, id: string) {
  const method = c.request.method;
  const m = await dataSession(c, method === "DELETE" ? true : method === "PUT" ? "blob-put" : false);
  const { db, bucket } = c.config;
  const bytes = await signedBody(c, method === "PUT" ? MAX_BLOB_BYTES : 0);
  if (method === "PUT" && !bytes.length) throw badRequest();
  await consumeProof(c);
  const legacyKey = blobKey(m.vault_id, id);

  // GET/HEAD never take the exclusive vault lock; guard with double index checks.
  if (method === "GET" || method === "HEAD") {
    const readIndex = async () => {
      const [result] = await dataBatch(c, m, [
        db.prepare("SELECT size_bytes,storage_key FROM blobs WHERE vault_id=? AND blob_id=?").bind(m.vault_id, id),
      ]);
      return result!.results[0] as { size_bytes: number; storage_key: string | null } | undefined;
    };
    let stream: ReadableStream<Uint8Array> | null = null;
    try {
      const indexed = await readIndex();
      if (!indexed) throw new HttpError(404, "not_found");
      const key = indexed.storage_key ?? legacyKey;
      const object = method === "GET" ? await bucket.get(key) : await bucket.head(key);
      if (object && "body" in object) stream = object.body as ReadableStream<Uint8Array>;
      const after = await readIndex();
      if (!after || after.size_bytes !== indexed.size_bytes || (after.storage_key ?? legacyKey) !== key ||
          !object || object.size !== indexed.size_bytes) {
        throw new HttpError(404, "not_found");
      }
      return new Response(stream, { headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(indexed.size_bytes),
      } });
    } catch (error) {
      if (stream) await stream.cancel().catch(() => undefined);
      throw error;
    }
  }

  const owner = await lockBlob(c, m);
  const fence = () => db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM vault_locks WHERE
    vault_id=? AND owner=? AND kind='blob' AND acquired_at>?`).bind(m.vault_id, owner, c.clock() - STALE_LOCK_MS);
  const index = async () => {
    const [, result] = await dataBatch(c, m, [fence(), db.prepare(`SELECT v.blob_bytes,b.size_bytes,b.storage_key
      FROM vaults v LEFT JOIN blobs b ON b.vault_id=v.id AND b.blob_id=? WHERE v.id=?`)
      .bind(id, m.vault_id)], true);
    return result!.results[0] as Index;
  };
  let delivery: Response;
  try {
    const current = await index();
    const size = current.size_bytes;
    if (method === "PUT") {
      const existingKey = size === null ? null : (current.storage_key ?? legacyKey);
      if (size === null && current.blob_bytes + bytes.length > MAX_VAULT_BLOB_BYTES) throw mailboxFull();
      const previous = existingKey === null ? null : await bucket.head(existingKey);
      if (size !== null) await dataBatch(c, m, [fence()]);
      if (size === null || previous?.size !== size) {
        if (m.actual_role !== "host" && size !== null) throw forbidden();
        if (size !== null && bytes.length !== size) throw new HttpError(409, "blob_size_mismatch");
        const nextKey = `${legacyKey}/${crypto.randomUUID()}`;
        try {
          await bucket.put(nextKey, bytes.buffer);
          const now = c.clock();
          await dataBatch(c, m, [
            fence(),
            size !== null
              ? db.prepare("UPDATE blobs SET storage_key=? WHERE vault_id=? AND blob_id=?")
                .bind(nextKey, m.vault_id, id)
              : db.prepare(`INSERT INTO blobs(vault_id,blob_id,size_bytes,created_at,storage_key)
                SELECT id,?,?,?,? FROM vaults WHERE id=? AND blob_bytes+?<=?`)
                .bind(id, bytes.length, now, nextKey, m.vault_id, bytes.length, MAX_VAULT_BLOB_BYTES),
            guard(db),
          ]);
        } catch (error) {
          // A lost commit response is not proof of a failed commit. Only
          // compensate our unindexed generation under our own still-live lock.
          const orphan = await db.prepare(`SELECT 1 FROM vault_locks l WHERE vault_id=? AND owner=? AND kind='blob'
            AND acquired_at>? AND NOT EXISTS(SELECT 1 FROM blobs WHERE vault_id=l.vault_id AND blob_id=? AND storage_key=?)`)
            .bind(m.vault_id, owner, c.clock() - STALE_LOCK_MS, id, nextKey).first();
          if (orphan) await bucket.delete(nextKey);
          throw error;
        }
        if (existingKey && existingKey !== nextKey) {
          await bucket.delete(existingKey).catch(() => undefined);
        }
      }
      delivery = Response.json({ ok: true, sizeBytes: size ?? bytes.length, serverTime: c.clock() });
    } else {
      // Detach while authorized and delete only that detached generation's storage_key,
      // so a slow DELETE after lock expiry can never remove a replacement upload.
      const [, removed] = await dataBatch(c, m, [
        fence(),
        db.prepare("DELETE FROM blobs WHERE vault_id=? AND blob_id=? RETURNING storage_key").bind(m.vault_id, id),
      ]);
      const detached = removed!.results[0] as { storage_key: string | null } | undefined;
      if (detached) {
        await bucket.delete(detached.storage_key ?? legacyKey);
      }
      await dataBatch(c, m, [fence()]);
      delivery = Response.json({ ok: true, deleted: size !== null, serverTime: c.clock() });
    }
  } finally {
    await batch(db, [db.prepare("DELETE FROM vault_locks WHERE vault_id=? AND owner=? AND kind='blob'").bind(m.vault_id, owner)]);
  }
  await dataBatch(c, m, []);
  return delivery;
}
