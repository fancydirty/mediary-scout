import { expect, it, vi } from "vitest";
import { accountId, activeCinema, billingFixture, device, expectGone, managed, parallel } from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import { claimErase, finishErase, runErase, type EraseTarget } from "./erase.js";
import { retentionCandidates, scheduleRetention } from "./retention.js";
import { DAY, STALE_LOCK_MS } from "./store.js";
import { fixture, now, otherVault, vaultId } from "./test-fixture.js";

async function prepared() {
  const f = fixture();
  managed(f, vaultId, now - 180 * DAY);
  const [candidate] = await retentionCandidates(f.db, now);
  expect(await scheduleRetention(f.db, candidate!, now)).toBe(true);
  const job = f.sql.prepare("SELECT id,vault_id,incarnation FROM erase_jobs").get() as EraseTarget;
  return { ...f, job };
}

it("waits for live uploads, permits one of eight reclaims, rejects stale owners, and finishes 1/6", async () => {
  const f = await prepared();
  try {
    f.sql.prepare("INSERT INTO vault_locks VALUES(?,'busy','blob',?)").run(vaultId, now);
    expect(await runErase(f.db, f.bucket, f.job, () => now + STALE_LOCK_MS - 1)).toBe(false);
    expect(f.bucket.calls).toBe(0);
    const old = await claimErase(f.db, f.job, now + STALE_LOCK_MS);
    expect(old).not.toBeNull();
    const at = now + 2 * STALE_LOCK_MS;
    expect(await finishErase(f.db, old!, at)).toBe(false);
    const claims = await parallel(8, () => claimErase(f.db, f.job, at));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const owner = claims.find(c => c !== null)!;
    expect(await finishErase(f.db, old!, at + 1)).toBe(false);
    expect(await finishErase(f.db, { ...owner, incarnation: "wrong" }, at + 1)).toBe(false);
    const finishes = await parallel(6, () => finishErase(f.db, owner, at + 1));
    expect(finishes.filter(Boolean)).toHaveLength(1);
    expectGone(f.sql, vaultId);
  } finally { f.close(); }
});

it("does not let an old execution delete bytes or release a successor's lock after R2 stalls", async () => {
  const f = await prepared();
  try {
    await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(3));
    const list = f.bucket.list.bind(f.bucket);
    let time = now;
    vi.spyOn(f.bucket, "list").mockImplementationOnce(async options => {
      const page = await list(options);
      time += STALE_LOCK_MS;
      expect(await claimErase(f.db, f.job, time)).not.toBeNull();
      return page;
    });
    expect(await runErase(f.db, f.bucket, f.job, () => time)).toBe(false);
    expect(f.bucket.objects.size).toBe(1);
    expect(f.sql.prepare("SELECT owner FROM vault_locks").pluck().get())
      .toBe(f.sql.prepare("SELECT lock_owner FROM erase_jobs").pluck().get());
    await maintain(f.store, f.bucket, time + STALE_LOCK_MS);
    expectGone(f.sql, vaultId);
    expect(f.bucket.objects.size).toBe(0);
  } finally { f.close(); }
});

it("does not finish from the D1 index or an empty first list, and catches an orphan before final commit", async () => {
  const f = await prepared();
  try {
    const list = f.bucket.list.bind(f.bucket);
    let calls = 0;
    vi.spyOn(f.bucket, "list").mockImplementation(async options => {
      if (++calls === 3) await f.bucket.put(vaultId + "/very-late", new ArrayBuffer(3));
      return list(options);
    });
    expect(await runErase(f.db, f.bucket, f.job, () => now)).toBe(true);
    expect(calls).toBeGreaterThan(3);
    expect(f.bucket.objects.size).toBe(0);
    expectGone(f.sql, vaultId);
  } finally { f.close(); }
});

it("preserves a pending job on malformed R2 pages, transport faults and D1 finalization failure", async () => {
  const f = await prepared();
  try {
    await f.bucket.put(otherVault + "/safe", new ArrayBuffer(2));
    await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(1));
    f.sql.prepare("INSERT INTO blobs(vault_id,blob_id,size_bytes,created_at) VALUES(?,'orphan',1,?)").run(vaultId, now);
    vi.spyOn(f.bucket, "list")
      .mockResolvedValueOnce({ objects: [{ key: otherVault + "/safe" }], truncated: false })
      .mockResolvedValueOnce({ objects: [], truncated: true, cursor: "incomplete" });
    vi.spyOn(f.bucket, "delete").mockRejectedValueOnce(new Error("R2 failure"));
    for (let i = 0; i < 3; i++) {
      // Advance past the persisted exponential backoff so each retry actually exercises the fault path.
      const at = i === 0 ? now : now + 10 * 60_000 * (2 ** i);
      await expect(maintain(f.store, f.bucket, at)).rejects.toThrow("maintenance incomplete");
      expect(f.bucket.objects.size).toBe(2);
      expect(f.snapshot().blobs).toHaveLength(1);
      expect(f.snapshot().vault_locks).toEqual([]);
      expect(f.sql.prepare("SELECT state FROM erase_jobs").pluck().get()).toBe("sweeping");
    }
    f.sql.exec("CREATE TRIGGER fail_tail BEFORE DELETE ON vaults BEGIN SELECT RAISE(ABORT,'rollback'); END");
    await expect(maintain(f.store, f.bucket, now + 6 * 60 * 60_000)).rejects.toThrow("maintenance incomplete");
    expect(f.sql.prepare("SELECT vault_id FROM sync_accounts").pluck().get()).toBe(vaultId);
    expect(f.sql.prepare("SELECT state FROM erase_jobs").pluck().get()).toBe("sweeping");
    expect([...f.bucket.objects.keys()]).toEqual([otherVault + "/safe"]);
    f.sql.exec("DROP TRIGGER fail_tail");
    await maintain(f.store, f.bucket, now + 12 * 60 * 60_000);
    expectGone(f.sql, vaultId);
  } finally { f.close(); }
});

it("resumes large R2 and D1 batches without detaching the live account prematurely", async () => {
  const f = await prepared();
  try {
    for (let i = 0; i < 56; i++) await f.bucket.put(vaultId + "/" + i, new ArrayBuffer(i));
    f.sql.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<2400)
      INSERT INTO records SELECT ?,'device','k'||i,1,i,0,'x','client','sample',0 FROM seq`).run(vaultId);
    expect(await runErase(f.db, f.bucket, f.job, () => now)).toBe(false);
    expect(f.bucket.objects.size).toBeGreaterThan(0);
    expect(f.sql.prepare("SELECT count(*) FROM records").pluck().get()).toBe(2400);
    expect(f.sql.prepare("SELECT vault_id FROM sync_accounts").pluck().get()).toBe(vaultId);
    expect(await runErase(f.db, f.bucket, f.job, () => now + 1)).toBe(true);
    expectGone(f.sql, vaultId);
    expect(f.bucket.objects.size).toBe(0);
  } finally { f.close(); }
});

it("adopts a running wipe without stealing its owner, including when no host remains", async () => {
  const f = billingFixture();
  try {
    const owner = await device(f);
    const session = await owner.login();
    const id = accountId(f.sql);
    activeCinema(f.sql, id, f.clock.now);
    f.sql.prepare(`INSERT INTO erase_jobs(id,vault_id,incarnation,revision,reason,state,requested_at)
      SELECT 'existing',vault_id,'initial',revision,'wipe','queued',? FROM sync_accounts WHERE id=?`).run(f.clock.now, id);
    const job = { id: "existing", vault_id: vaultId, incarnation: "initial" };
    const claim = await claimErase(f.db, job, f.clock.now);
    const intent = await owner.intent(session);
    expect((await owner.remove(session, intent)).status).toBe(202);
    await f.flush();
    expect(f.sql.prepare("SELECT id,reason,state,lock_owner FROM erase_jobs").all())
      .toEqual([{ id: "existing", reason: "account", state: "sweeping", lock_owner: claim!.owner }]);
    expect(f.sql.prepare("SELECT host_epoch FROM vaults").pluck().get()).toBe(2);
    expect(await finishErase(f.db, claim!, f.clock.now + 1)).toBe(true);
    expectGone(f.sql, vaultId);
    expect(await (await f.status(intent.receipt)).json()).toMatchObject({ state: "done", acceptedAt: f.clock.now });
  } finally { await f.flush(); f.close(); }
});

it("loses no receipt on a failed background sweep, and retries from the frozen generation", async () => {
  const f = billingFixture();
  try {
    const owner = await device(f);
    const session = await owner.login();
    activeCinema(f.sql, accountId(f.sql), f.clock.now);
    await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(1));
    const proof = await owner.intent(session);
    vi.spyOn(f.bucket, "list").mockRejectedValueOnce(new Error("not available"));
    expect((await owner.remove(session, proof)).status).toBe(202);
    await f.flush();
    expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "sweeping", doneAt: null });
    expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
    await maintain(f.store, f.bucket, f.clock.now);
    expectGone(f.sql, vaultId);
    expect(f.bucket.objects.size).toBe(0);
    expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "done" });
  } finally { await f.flush(); f.close(); }
});

it("preserves the primary erase error if unlocking in finally fails", async () => {
  const f = await prepared();
  try {
    vi.spyOn(f.bucket, "list").mockRejectedValueOnce(new Error("primary r2 fault"));
    const originalBatch = f.db.batch.bind(f.db);
    vi.spyOn(f.db, "batch").mockImplementation(async statements => {
      if (statements.length === 1) throw new Error("unlock d1 fault");
      return originalBatch(statements);
    });
    await expect(runErase(f.db, f.bucket, f.job, () => now)).rejects.toThrow("primary r2 fault");
  } finally { f.close(); }
});

it("backs off 20 persistently failing erase jobs so the 21st healthy job finishes without starvation", async () => {
  const { sweepPendingErases } = await import("./erase.js");
  const f = fixture();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      const id = `v-${String(i).padStart(2, "0")}`;
      ids.push(id);
      f.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at,expires_at) VALUES(?,?,x'01',0,?)")
        .run(id, "tag-" + id, now - 181 * DAY);
      f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,'h','inc',0,0)").run(id);
      f.sql.prepare("UPDATE sync_accounts SET vault_id=?,kek_version=1,master_box=x'01' WHERE id=?").run(id, id);
      f.sql.prepare("INSERT INTO erase_jobs(id,vault_id,incarnation,revision,reason,state,requested_at) VALUES(?,?,?,0,'retention','queued',?)")
        .run("job-" + id, id, "inc", now - 21 + i);
    }
    const failing = new Set(ids.slice(0, 20));
    const origList = f.bucket.list.bind(f.bucket);
    vi.spyOn(f.bucket, "list").mockImplementation(async opts => {
      const prefixId = opts.prefix.replace(/\/$/, "");
      if (failing.has(prefixId)) throw new Error("persistent R2 failure for " + prefixId);
      return origList(opts);
    });
    await expect(sweepPendingErases(f.db, f.bucket, () => now)).rejects.toThrow("Erase maintenance incomplete");
    // The 21st job must have completed despite all 20 older jobs failing.
    expect(f.sql.prepare("SELECT state FROM erase_jobs WHERE id='job-v-20'").pluck().get()).toBe("done");
    expect(f.sql.prepare("SELECT count(*) FROM vaults WHERE id='v-20'").pluck().get()).toBe(0);
    // All 20 failing jobs must have persisted attempts=1 and future next_attempt_at backoff.
    const backedOff = f.sql.prepare("SELECT count(*) FROM erase_jobs WHERE state IN ('queued','sweeping') AND attempts=1 AND next_attempt_at>?").pluck().get(now);
    expect(backedOff).toBe(20);
  } finally { f.close(); }
});

it("prunes more than 1,000 expired otp_challenges across bounded batches in one call", async () => {
  const { pruneControls } = await import("./retention.js");
  const f = fixture();
  try {
    const insert = f.sql.prepare("INSERT INTO otp_challenges(id,email_tag,code_mac,client_tag,purpose,sent_at,expires_at,spent_at) VALUES(?,?,'m','c','login',?,?,?)");
    const tx = f.sql.transaction(() => {
      for (let i = 0; i < 1250; i++) insert.run(`ch-${i}`, `t-${i}`, now - 700_000, now - 100_000, now - 100_000);
    });
    tx();
    await pruneControls(f.db, now);
    expect(f.sql.prepare("SELECT count(*) FROM otp_challenges").pluck().get()).toBe(0);
  } finally { f.close(); }
});
