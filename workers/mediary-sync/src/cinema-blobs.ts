import { blobKey } from "./blobs.js";
import { consumeProof, signedBody, type CinemaRequest } from "./cinema-proof.js";
import { dataBatch, dataSession, type DataSession } from "./cinema-session.js";
import { badRequest, forbidden } from "./control.js";
import { batch, guard } from "./d1-batch.js";
import { busy, HttpError, mailboxFull, MAX_BLOB_BYTES, MAX_VAULT_BLOB_BYTES, STALE_LOCK_MS } from "./store.js";

type Index = { size_bytes: number | null; blob_bytes: number };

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
  const method = c.request.method, writing = method === "PUT" || method === "DELETE";
  const m = await dataSession(c, method === "DELETE" ? true : method === "PUT" ? "blob-put" : false);
  const { db, bucket } = c.config;
  const bytes = await signedBody(c, method === "PUT" ? MAX_BLOB_BYTES : 0);
  if (method === "PUT" && !bytes.length) throw badRequest();
  await consumeProof(c);
  const key = blobKey(m.vault_id, id);
  const owner = await lockBlob(c, m);
  const fence = () => db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM vault_locks WHERE
    vault_id=? AND owner=? AND kind='blob' AND acquired_at>?`).bind(m.vault_id, owner, c.clock() - STALE_LOCK_MS);
  const index = async (charge = false) => {
    const [, result] = await dataBatch(c, m, [fence(), db.prepare(`SELECT v.blob_bytes,b.size_bytes
      FROM vaults v LEFT JOIN blobs b ON b.vault_id=v.id AND b.blob_id=? WHERE v.id=?`)
      .bind(id, m.vault_id)], charge);
    return result!.results[0] as Index;
  };
  let stream: ReadableStream<Uint8Array> | null = null;
  let delivery: Response;
  try {
    try {
      const current = await index(writing);
      const size = current.size_bytes;
      if (method === "GET" || method === "HEAD") {
        if (size === null) throw new HttpError(404, "not_found");
        const object = method === "GET" ? await bucket.get(key) : await bucket.head(key);
        if (object && "body" in object) stream = object.body as ReadableStream<Uint8Array>;
        await dataBatch(c, m, [fence()]);
        if (!object || object.size !== size) throw new HttpError(404, "not_found");
        delivery = new Response(stream, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) } });
      } else if (method === "PUT") {
        if (m.actual_role !== "host" && size !== null) throw forbidden();
        if (size === null && current.blob_bytes + bytes.length > MAX_VAULT_BLOB_BYTES) throw mailboxFull();
        const previous = size === null ? null : await bucket.head(key);
        if (size !== null) await dataBatch(c, m, [fence()]);
        if (size === null || previous?.size !== size) {
          if (size !== null && bytes.length !== size) throw new HttpError(409, "blob_size_mismatch");
          try {
            await bucket.put(key, bytes.buffer);
            const now = c.clock();
            await dataBatch(c, m, [fence(), ...(size !== null ? [] : [
              db.prepare(`INSERT INTO blobs(vault_id,blob_id,size_bytes,created_at)
                SELECT id,?,?,? FROM vaults WHERE id=? AND blob_bytes+?<=?`)
                .bind(id, bytes.length, now, m.vault_id, bytes.length, MAX_VAULT_BLOB_BYTES), guard(db),
            ])]);
          } catch (error) {
            // A lost commit response is not proof of a failed commit. Only
            // compensate an unindexed object under our own still-live lock.
            const orphan = await db.prepare(`SELECT 1 FROM vault_locks l WHERE vault_id=? AND owner=? AND kind='blob'
              AND acquired_at>? AND NOT EXISTS(SELECT 1 FROM blobs WHERE vault_id=l.vault_id AND blob_id=?)`)
              .bind(m.vault_id, owner, c.clock() - STALE_LOCK_MS, id).first();
            if (orphan) await bucket.delete(key);
            throw error;
          }
        }
        delivery = Response.json({ ok: true, sizeBytes: size ?? bytes.length, serverTime: c.clock() });
      } else {
        // Detach while authorized. A retry can always clear an unindexed
        // object, and prefix erasure sweeps any interrupted external delete.
        await dataBatch(c, m, [fence(), db.prepare("DELETE FROM blobs WHERE vault_id=? AND blob_id=?").bind(m.vault_id, id)]);
        await bucket.delete(key);
        await dataBatch(c, m, [fence()]);
        delivery = Response.json({ ok: true, deleted: size !== null, serverTime: c.clock() });
      }
    } finally {
      await batch(db, [db.prepare("DELETE FROM vault_locks WHERE vault_id=? AND owner=? AND kind='blob'").bind(m.vault_id, owner)]);
    }
    await dataBatch(c, m, []);
    return delivery;
  } catch (error) {
    if (stream) await stream.cancel().catch(() => undefined);
    throw error;
  }
}
