import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  accountId, activeCinema, address, attachCinema, billingFixture, device, expectGone, managed, order, parallel,
  seat, second, settle, type BillingFixture, type Intent,
} from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import worker from "./index.js";
import { DAY, MINUTE, STALE_LOCK_MS } from "./store.js";
import { now, otherVault, vaultId } from "./test-fixture.js";

let f: BillingFixture;
beforeEach(() => { f = billingFixture(); });
afterEach(async () => { await f.flush(); f.close(); });

it("removes only the deleted account's mail and plus-address inbox buckets in the same transaction", async () => {
  const app = await device(f);
  const session = await app.login();
  const proof = await app.intent(session);
  const buckets = f.sql.prepare("SELECT bucket FROM otp_window WHERE bucket LIKE 'mail:%' OR bucket LIKE 'inbox:%' ORDER BY bucket").pluck();
  const mine = buckets.all();
  expect(mine).toEqual([expect.stringMatching(/^inbox:/), expect.stringMatching(/^inbox:/),
    expect.stringMatching(/^mail:/), expect.stringMatching(/^mail:/)]);
  await (await device(f)).login(second);
  const others = buckets.all().filter(b => !mine.includes(b));
  expect(others).toHaveLength(2);
  f.sql.exec(`CREATE TRIGGER fail_inbox BEFORE DELETE ON otp_window WHEN OLD.bucket LIKE 'inbox:%'
    BEGIN SELECT RAISE(ABORT,'inbox fault'); END`);
  expect((await app.remove(session, proof)).status).toBe(503);
  expect((await app.me(session)).status).toBe(200);
  expect(buckets.all()).toEqual([...mine, ...others].sort());
  f.sql.exec("DROP TRIGGER fail_inbox");
  expect((await app.remove(session, proof)).status).toBe(202);
  expect(buckets.all()).toEqual(others);
});

it("retries queued erasure on the five-minute cron once the blob lock expires without running daily retention", async () => {
  const app = await device(f);
  const session = await app.login();
  activeCinema(f.sql, accountId(f.sql), f.clock.now);
  const proof = await app.intent(session);
  await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(1));
  f.sql.prepare("INSERT INTO vault_locks VALUES(?,'upload','blob',?)").run(vaultId, f.clock.now);
  expect((await app.remove(session, proof)).status).toBe(202);
  await f.flush();
  managed(f, otherVault, f.clock.now - 180 * DAY);
  const tick = async (ms: number) => {
    f.advance(ms);
    worker.scheduled({ scheduledTime: f.clock.now, cron: "*/5 * * * *" }, f.env, f.ctx);
    await f.flush();
    return (await f.status(proof.receipt)).json();
  };
  expect(await tick(STALE_LOCK_MS - 1)).toMatchObject({ state: "queued" });
  expect(f.bucket.objects.size).toBe(1);
  expect(await tick(1)).toMatchObject({ state: "done", doneAt: f.clock.now });
  expectGone(f.sql, vaultId);
  expect(f.bucket.objects.size).toBe(0);
  expect(f.sql.prepare("SELECT id,wiping FROM vaults").all()).toEqual([{ id: otherVault, wiping: 0 }]);
});

it("requires a successful, fresh deletion OTP in the same batch, even when five failures set spent_at", async () => {
  const app = await device(f);
  const s = await app.login();
  f.advance();
  const sent = await app.send("delete_account", s);
  const wrong = { ...sent, code: sent.code === "000001" ? "000000" : "000001" };
  const errors = await parallel(8, () => app.verify(wrong, "delete_account", s));
  expect(errors.filter(r => r.status === 401)).toHaveLength(5);
  expect((await app.verify(sent, "delete_account", s)).status).toBe(410);
  expect(f.sql.prepare("SELECT attempts,spent_at FROM otp_challenges WHERE purpose='delete_account'").get())
    .toEqual({ attempts: 5, spent_at: f.clock.now });
  expect(f.sql.prepare("SELECT * FROM deletion_intents").all()).toEqual([]);
  expect(() => f.sql.exec("DELETE FROM sync_accounts")).toThrow("use_account_deletion");
  expect((await app.me(s)).status).toBe(200);
});

it("rolls back OTP consumption on failed intent creation and admits only one of eight correct proofs", async () => {
  const app = await device(f);
  const s = await app.login();
  f.advance();
  const challenge = await app.send("delete_account", s);
  f.sql.exec("CREATE TRIGGER fail_proof BEFORE INSERT ON deletion_intents BEGIN SELECT RAISE(ABORT,'failed proof'); END");
  expect((await app.verify(challenge, "delete_account", s)).status).toBe(503);
  expect(f.sql.prepare("SELECT spent_at,attempts FROM otp_challenges WHERE purpose='delete_account'").get())
    .toEqual({ spent_at: null, attempts: 0 });
  f.sql.exec("DROP TRIGGER fail_proof");
  const results = await parallel(8, () => app.verify(challenge, "delete_account", s));
  expect(results.filter(r => r.status === 200)).toHaveLength(1);
  expect(f.sql.prepare("SELECT count(*) FROM deletion_intents").pluck().get()).toBe(1);
  const proof = await results.find(r => r.status === 200)!.json() as Intent;
  expect(proof.expiresAt).toBe(f.clock.now + 5 * MINUTE);
  expect(new Set([proof.receipt, proof.deletionIntent, proof.operationId]).size).toBe(3);
  expect((await f.status(proof.receipt)).status).toBe(401);
  expect((await app.me(s)).status).toBe(200);
});

it("requires the same session and installation, explicit confirmation, revision, operation ID and no target", async () => {
  const app = await device(f);
  const s = await app.login();
  f.advance();
  const otherSession = await app.login();
  const proof = await app.intent(s);
  expect((await app.remove(otherSession, proof)).status).toBe(410);
  expect((await (await device(f)).remove(s, proof)).status).toBe(401);
  for (const body of [{ confirm: false }, { confirm: 1 }, { accountId: accountId(f.sql) }, { email: address }, { revision: null }]) {
    expect((await app.remove(s, proof, body)).status).toBe(400);
  }
  expect((await app.remove(s, proof, {}, { "Idempotency-Key": proof.receipt })).status).toBe(400);
  expect((await app.remove(s, proof, {}, { "X-Mediary-Deletion-Intent": proof.receipt })).status).toBe(400);
  expect((await app.remove(s, { ...proof, revision: proof.revision + 1 })).status).toBe(409);
  expect((await app.remove(s, proof, {}, { "X-Mediary-Signature": await app.sign("logout", proof.deletionIntent) })).status).toBe(401);
  expect((await app.me(s)).status).toBe(200);
  f.advance(5 * MINUTE);
  expect((await app.remove(s, proof)).status).toBe(410);
  expect((await app.me(s)).status).toBe(200);
});

it("resending invalidates the old intent, cannot replay an action proof and preserves the replacement on cleanup", async () => {
  const app = await device(f, "portal");
  const s = await app.login();
  const first = await app.intent(s);
  f.advance();
  expect((await app.sendRequest("delete_account", s)).status).toBe(409);
  const fresh = await app.refresh(s);
  const sent = await app.send("delete_account", fresh);
  expect((await app.remove(s, first)).status).toBe(410);
  f.advance(10 * MINUTE - 1);
  const proof = await (await app.verify(sent, "delete_account", s)).json() as Intent;
  f.advance(5 * MINUTE - 1);
  await maintain(f.store, f.bucket, f.clock.now);
  expect((await app.remove(s, proof, {}, { "X-Mediary-CSRF": "login" })).status).toBe(403);
  const result = await app.remove(s, proof);
  expect(result.status).toBe(202);
  expect(result.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await f.status(first.receipt)).status).toBe(401);
  expect((await f.status(proof.receipt)).status).toBe(200);
});

it.each(["payment", "cinema", "logout"] as const)("requires fresh consent after a change to %s", async kind => {
  const app = await device(f);
  const s = await app.login();
  const proof = await app.intent(s);
  const id = accountId(f.sql);
  if (kind === "payment") {
    order(f.sql, id, "late", 365);
    settle(f.sql, "late", f.clock.now);
  } else if (kind === "cinema") attachCinema(f.sql, id);
  else expect((await app.logout(await app.refresh(s))).status).toBe(204);
  expect((await app.remove(s, proof)).status).toBe(kind === "logout" ? 401 : 409);
  expect(accountId(f.sql)).toBe(id);
  expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(0);
});

it("rolls back a late fault, then accepts 1/12, revokes atomically and finishes only after R2 including orphans", async () => {
  const app = await device(f);
  const s = await app.login();
  const id = accountId(f.sql);
  const tag = f.sql.prepare("SELECT email_tag FROM sync_accounts").pluck().get() as string;
  f.advance();
  const web = await device(f, "portal");
  const s2 = await web.login();
  activeCinema(f.sql, id, f.clock.now);
  for (let i = 0; i < 3; i++) seat(f.sql, vaultId, "extra" + i);
  order(f.sql, id, "late");
  const neighbor = await device(f);
  const n = await neighbor.login(second);
  const other = f.sql.prepare("SELECT id FROM sync_accounts WHERE id<>?").pluck().get(id) as string;
  activeCinema(f.sql, other, f.clock.now, otherVault);
  for (const key of ["sample", "orphan", "more", "extra", "a/b"]) await f.bucket.put(vaultId + "/" + key, new ArrayBuffer(5));
  const kept = [otherVault + "/sample", vaultId + "-neighbor/test"];
  for (const key of kept) await f.bucket.put(key, new ArrayBuffer(5));
  const proof = await app.intent(s);
  const before = f.snapshot();
  f.sql.exec("CREATE TRIGGER test_fault BEFORE DELETE ON sync_accounts BEGIN SELECT RAISE(ABORT,'fault'); END");
  expect((await app.remove(s, proof)).status).toBe(503);
  expect(f.snapshot()).toEqual(before);
  expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(0);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants WHERE account_id=?").pluck().get(id)).toBe(1);
  expect(f.sql.prepare("SELECT count(*) FROM quick_logins WHERE vault_id=?").pluck().get(vaultId)).toBe(1);
  expect((await web.me(s2)).status).toBe(200);
  f.sql.exec("DROP TRIGGER test_fault");
  f.sql.prepare("INSERT INTO vault_locks VALUES(?,'writer','blob',?)").run(vaultId, f.clock.now);
  const accepted = await parallel(12, () => app.remove(s, proof));
  expect(accepted.filter(r => r.status === 202)).toHaveLength(1);
  expect(accepted.every(r => [202, 401, 409, 410].includes(r.status))).toBe(true);
  await f.flush();
  expect(await (await f.status(proof.receipt)).json()).toEqual({ state: "queued", acceptedAt: f.clock.now, doneAt: null, message: "正在清理" });
  expect((await f.status(proof.operationId)).status).toBe(401);
  expect((await f.status(proof.deletionIntent)).status).toBe(401);
  expect((await app.me(s)).status).toBe(401);
  expect((await web.me(s2)).status).toBe(401);
  expect((await neighbor.me(n)).status).toBe(200);
  expect(f.sql.prepare("SELECT * FROM sync_accounts WHERE id=? OR email_tag=?").all(id, tag)).toEqual([]);
  for (const table of ["login_sessions", "pass_orders", "pass_grants", "deletion_intents"]) {
    expect(f.sql.prepare("SELECT * FROM " + table + " WHERE account_id=?").all(id)).toEqual([]);
  }
  expect(f.sql.prepare("SELECT * FROM otp_challenges WHERE email_tag=?").all(tag)).toEqual([]);
  expect(f.sql.prepare("SELECT * FROM otp_window WHERE bucket=?").all("mail:" + tag)).toEqual([]);
  expect(f.sql.prepare("SELECT * FROM v2_data_sessions WHERE vault_id=?").all(vaultId)).toEqual([]);
  expect(f.sql.prepare("SELECT * FROM device_slots WHERE vault_id=? AND (evicted_at IS NULL OR session_hash IS NOT NULL)").all(vaultId)).toEqual([]);
  expect(f.sql.prepare("SELECT count(*) FROM device_slots WHERE vault_id=?").pluck().get(vaultId)).toBe(5);
  for (const table of ["quick_logins", "cinema_links"]) expect(f.sql.prepare("SELECT * FROM " + table + " WHERE vault_id=?").all(vaultId)).toEqual([]);
  expect(f.sql.prepare("SELECT wiping,host_epoch,owner_slot FROM vaults WHERE id=?").get(vaultId))
    .toEqual({ wiping: 1, host_epoch: 2, owner_slot: null });
  expect(f.sql.prepare("SELECT count(*) FROM pass_orders WHERE account_id IS NULL AND request_id IS NULL AND checkout_until IS NULL AND checkout_box IS NULL").pluck().get()).toBe(2);
  expect(() => seat(f.sql, vaultId, "late")).toThrow("cinema_wiping");
  expect(() => f.sql.prepare("DELETE FROM erase_jobs WHERE vault_id=?").run(vaultId)).toThrow("erase_pending");
  expect(await f.store.staleVaults(f.clock.now, f.clock.now + STALE_LOCK_MS, "", 10)).toEqual([]);
  const authHash = f.sql.prepare("SELECT auth_hash FROM vaults WHERE id=?").pluck().get(vaultId) as string;
  expect(await f.store.lock({ id: vaultId, authHash }, "legacy", "wipe", f.clock.now + STALE_LOCK_MS, f.clock.now)).toBeNull();
  f.advance();
  const rebuilt = await app.login();
  expect(rebuilt.passEnd).toBe(0);
  expect((await app.remove(rebuilt, proof)).status).toBe(410);
  expect(settle(f.sql, "late", f.clock.now)).toBe(1);
  expect(settle(f.sql, "late", f.clock.now)).toBe(0);
  expect(settle(f.sql, vaultId + "-paid", f.clock.now, true)).toBe(1);
  expect(settle(f.sql, "late", f.clock.now, true)).toBe(1);
  expect(() => f.sql.prepare("UPDATE pass_orders SET account_id=?,request_id='x' WHERE ref='late'").run(other)).toThrow("immutable_order");
  expect((await app.refresh(rebuilt)).passEnd).toBe(0);
  await f.store.unlock({ vaultId, owner: "writer" });
  const remove = f.bucket.delete.bind(f.bucket);
  let page = 0;
  vi.spyOn(f.bucket, "delete").mockImplementation(async keys => {
    const status = await (await f.status(proof.receipt)).json();
    expect(status.state).toBe("sweeping");
    expect(f.sql.prepare("SELECT count(*) FROM records WHERE vault_id=?").pluck().get(vaultId)).toBe(1);
    await remove(keys);
    if (++page === 1) await f.bucket.put(vaultId + "/000-late", new ArrayBuffer(2));
  });
  worker.scheduled({ scheduledTime: f.clock.now }, f.env, f.ctx);
  await f.flush();
  expect(page).toBeGreaterThanOrEqual(3);
  expect([...f.bucket.objects.keys()]).toEqual(kept);
  expectGone(f.sql, vaultId);
  expect(f.sql.prepare("SELECT state,vault_id,incarnation,lock_owner FROM erase_jobs").all())
    .toEqual([{ state: "done", vault_id: null, incarnation: null, lock_owner: null }]);
  expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "done", message: "账号已注销" });
  expect(f.sql.prepare("SELECT count(*) FROM v2_data_sessions WHERE vault_id=?").pluck().get(otherVault)).toBe(2);
  expect((await app.me(rebuilt)).status).toBe(200);
  f.advance(7 * DAY);
  await maintain(f.store, f.bucket, f.clock.now);
  expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(0);
});

it("recovers a lost D1 acceptance reply via the pre-issued read-only receipt and a scheduled retry", async () => {
  const app = await device(f);
  const s = await app.login();
  activeCinema(f.sql, accountId(f.sql), f.clock.now);
  const proof = await app.intent(s);
  const batch = f.db.batch.bind(f.db);
  const patch = vi.spyOn(f.db, "batch").mockImplementationOnce(async statements => {
    await batch(statements);
    throw new Error("reply lost after commit");
  });
  expect((await app.remove(s, proof)).status).toBe(503);
  patch.mockRestore();
  expect((await app.me(s)).status).toBe(401);
  expect((await app.remove(s, proof)).status).toBe(401);
  expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "queued", doneAt: null });
  worker.scheduled({ scheduledTime: f.clock.now }, f.env, f.ctx);
  await f.flush();
  expectGone(f.sql, vaultId);
  expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "done", message: "账号已注销" });
});

it("requires no active host or paid device, and does not advance an already empty host epoch", async () => {
  const app = await device(f);
  const s = await app.login();
  attachCinema(f.sql, accountId(f.sql));
  f.sql.prepare("INSERT INTO vault_locks VALUES(?,'writer','blob',?)").run(vaultId, now);
  const intent = await app.intent(s);
  expect((await app.remove(s, intent)).status).toBe(202);
  await f.flush();
  expect(f.sql.prepare("SELECT host_epoch,wiping FROM vaults").get()).toEqual({ host_epoch: 0, wiping: 1 });
  await f.store.unlock({ vaultId, owner: "writer" });
  await maintain(f.store, f.bucket, f.clock.now);
  expectGone(f.sql, vaultId);
  expect(await (await f.status(intent.receipt)).json()).toMatchObject({ state: "done" });
});
