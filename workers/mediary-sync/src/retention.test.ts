import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { managed } from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import worker from "./index.js";
import { DAY, STALE_LOCK_MS } from "./store.js";
import { encodeId, fixture, item, now, recordPath, token, vaultId } from "./test-fixture.js";

const verifier = createHash("sha256").update(token).digest("hex");
const cutoff = now - 180 * DAY;

it("leaves paid, never-paid and recently expired cinemas alone at both legacy admission points", async () => {
  const f = fixture();
  try {
    for (const [id, expiry] of [[vaultId, now + DAY], ["never", 0], ["almost", cutoff + 1]] as const) managed(f, id, expiry);
    expect(await f.store.staleVaults(cutoff, now - STALE_LOCK_MS, "", 10)).toEqual([]);
    expect(await f.store.lock({ id: vaultId, authHash: verifier }, "stale", "wipe", now, cutoff)).toBeNull();
    await maintain(f.store, f.bucket, now);
    expect(f.snapshot().vaults).toHaveLength(3);
    expect(f.bucket.calls).toBe(0);
    expect(f.sql.prepare("SELECT * FROM erase_jobs").all()).toEqual([]);
  } finally { f.close(); }
});

it("rejects even a matching v1 verifier, old link and lock for a managed cinema", async () => {
  const f = fixture();
  try {
    managed(f);
    const slot = encodeId(7);
    f.sql.prepare(`INSERT INTO device_slots(vault_id,slot,created_at,last_seen_at,kind,proof_tag,owner_verified)
      VALUES(?,?,0,0,'desktop','host',1)`).run(vaultId, slot);
    f.sql.prepare("UPDATE vaults SET owner_slot=?,host_epoch=1 WHERE id=?").run(slot, vaultId);
    const id = "a".repeat(64);
    f.sql.prepare("INSERT INTO cinema_links VALUES(?,?, 'sealed',?)").run(vaultId, id, now + 100);
    const snapshot = f.snapshot();
    for (const [method, path] of [["GET", "/status"], ["GET", "/changes"], ["PUT", recordPath()], ["DELETE", ""]] as const) {
      expect((await f.call(method, path, { json: method === "PUT" ? item() : undefined, deviceSlot: slot })).status).toBe(401);
    }
    for (const path of ["/v1/links/collect", "/links"]) {
      expect((await f.call("POST", path, { json: { id } })).status).toBe(404);
    }
    expect(await f.store.lock({ id: vaultId, authHash: verifier }, "x", "blob", now)).toBeNull();
    expect(f.snapshot()).toEqual(snapshot);
  } finally { f.close(); }
});

it("continues to serve legacy installs without the 0006 migration or billing environment", async () => {
  const dir = new URL("../migrations/", import.meta.url);
  const legacy = readdirSync(dir).filter(n => /^000[1-5]_/.test(n)).sort().map(n => readFileSync(new URL(n, dir), "utf8")).join("");
  const f = fixture(legacy);
  try {
    const env = { DB: f.db, BLOBS: f.bucket, MEDIARY_SYNC_REQUIRE_DEVICE: "0" };
    const response = await worker.fetch(new Request(`https://local.test/v1/vaults/${vaultId}${recordPath()}`, {
      method: "PUT", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(item()),
    }), env);
    expect(response.status).toBe(200);
    const jobs: Promise<unknown>[] = [];
    worker.scheduled({ scheduledTime: Date.now() + 181 * DAY }, env, { waitUntil: job => jobs.push(job) });
    await Promise.all(jobs);
    expect(f.snapshot().vaults).toEqual([]);
  } finally { f.close(); }
});

it("does not enable hosted deletion when the billing environment is unset or incomplete", async () => {
  const f = fixture();
  try {
    managed(f, vaultId, cutoff);
    const jobs: Promise<unknown>[] = [];
    const ctx = { waitUntil: (job: Promise<unknown>) => { jobs.push(job); } };
    const env = { DB: f.db, BLOBS: f.bucket };
    worker.scheduled({ scheduledTime: now }, env, ctx);
    await Promise.all(jobs.splice(0));
    expect(f.snapshot().vaults).toHaveLength(1);
    worker.scheduled({ scheduledTime: now }, { ...env, MEDIARY_SYNC_ENV: "test" }, ctx);
    await expect(Promise.all(jobs)).rejects.toThrow("maintenance incomplete");
    expect(f.bucket.calls).toBe(0);
    expect(f.sql.prepare("SELECT * FROM erase_jobs").all()).toEqual([]);
  } finally { f.close(); }
});

it("still maintains legacy v1 vaults when managed billing config is broken, and includes CORS on 503", async () => {
  const f = fixture();
  try {
    managed(f, vaultId, cutoff);
    const legacyId = "legacy00000000000000000000";
    f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,'hash','initial',0,?)")
      .run(legacyId, cutoff - 1);
    const jobs: Promise<unknown>[] = [];
    const ctx = { waitUntil: (job: Promise<unknown>) => { jobs.push(job); } };
    worker.scheduled({ scheduledTime: now }, { DB: f.db, BLOBS: f.bucket, MEDIARY_SYNC_ENV: "test" }, ctx);
    await expect(Promise.all(jobs)).rejects.toThrow("maintenance incomplete");
    expect(f.sql.prepare("SELECT id FROM vaults").all()).toEqual([{ id: vaultId }]);
    expect(f.sql.prepare("SELECT * FROM erase_jobs").all()).toEqual([]);

    const brokenDb = {
      ...f.db,
      prepare() { throw new Error("d1 unavailable"); },
    };
    const res = await worker.fetch(new Request(`https://local.test/v1/vaults/${legacyId}/status`), {
      DB: brokenDb, BLOBS: f.bucket,
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("X-Mediary-Sync-Error")).toBe("unavailable");
    expect(res.headers.get("Retry-After")).toBe("5");
  } finally { f.close(); }
});

it("pages identical expiry times by account ID while rechecking the exact old generation", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 53; i++) {
      const id = "page" + String(i).padStart(3, "0");
      managed(f, id, cutoff);
      f.sql.prepare("INSERT INTO vault_locks VALUES(?,'busy','blob',?)").run(id, now);
    }
    await maintain(f.store, f.bucket, now);
    expect(f.sql.prepare("SELECT count(*) FROM erase_jobs WHERE state='queued'").pluck().get()).toBe(53);
    expect(f.bucket.calls).toBe(0);
  } finally { f.close(); }
});
