import { readdirSync, readFileSync } from "node:fs";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountId, activeCinema, billingFixture, device, expectGone, issue, managed, order, parallel, seat, settle,
  type BillingFixture,
} from "./billing-fixture.js";
import { conditionalBatch, guard } from "./d1-batch.js";
import { DAY } from "./store.js";
import { fixture, now, schema, vaultId } from "./test-fixture.js";

const dir = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(dir).filter(file => file.endsWith(".sql")).sort();
const scripts = migrations.map(file => readFileSync(new URL(file, dir), "utf8"));
const catalog = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";

it("reproduces all tables, indexes, views, triggers and constraints exactly via 0001..0007", () => {
  expect(migrations).toHaveLength(7);
  expect(migrations.at(-1)).toBe("0007_billing_hardening.sql");
  expect(scripts.join("")).toBe(schema);
  const fresh = fixture();
  const updated = fixture("");
  try {
    for (const script of scripts.slice(0, 5)) updated.sql.exec(script);
    updated.sql.exec(`INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at)
      VALUES('legacy','legacy','old',0,0);
      INSERT INTO device_slots(vault_id,slot,created_at,last_seen_at) VALUES('legacy','slot',0,0)`);
    updated.sql.exec(scripts[5]!);
    updated.sql.exec(scripts[6]!);
    expect(updated.sql.prepare(catalog).all()).toEqual(fresh.sql.prepare(catalog).all());
    expect(updated.sql.prepare("SELECT slot,kind,proof_tag,owner_verified,merge_allowed,session_hash FROM device_slots").get())
      .toEqual({ slot: "slot", kind: null, proof_tag: null, owner_verified: 0, merge_allowed: 0, session_hash: null });
    expect(updated.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
    expect(() => updated.sql.exec(scripts[5]!)).toThrow(/already exists/);
  } finally { fresh.close(); updated.close(); }
});

describe.each(["schema", "steps"] as const)("%s SQL regressions", mode => {
  let f: BillingFixture;
  beforeEach(() => {
    f = billingFixture("");
    f.sql.pragma("foreign_keys=ON");
    f.sql.pragma("recursive_triggers=" + (mode === "steps" ? "ON" : "OFF"));
    for (const sql of mode === "steps" ? scripts : [schema]) f.sql.exec(sql);
    expect(f.sql.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(f.sql.pragma("recursive_triggers", { simple: true })).toBe(Number(mode === "steps"));
  });
  afterEach(async () => {
    try {
      await f.flush();
      expect(f.sql.prepare("SELECT count(*) FROM sync_guard").pluck().get()).toBe(0);
      expect(f.sql.pragma("foreign_key_check")).toEqual([]);
      expect(f.sql.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally { f.close(); }
  });

  it("rolls an entire D1 batch back if an assertion updates zero or multiple rows", async () => {
    managed(f, "a"); managed(f, "b");
    for (const predicate of ["0", "1"]) {
      expect(await conditionalBatch(f.db, [
        f.db.prepare("UPDATE sync_accounts SET revision=revision+1 WHERE id='a'"), guard(f.db),
        f.db.prepare("UPDATE sync_accounts SET expires_at=999 WHERE " + predicate), guard(f.db),
      ])).toBe(false);
      expect(f.sql.prepare("SELECT sum(revision) FROM sync_accounts").pluck().get()).toBe(0);
    }
    const query = f.sql.prepare(`EXPLAIN QUERY PLAN SELECT id FROM retention_candidates
      WHERE expires_at>0 AND expires_at<=? ORDER BY expires_at,id LIMIT 50`).all(now);
    expect(JSON.stringify(query)).toContain("sync_retention");
  });

  it("keeps one verified host, consumes a QR once, and preserves the previous host on failed replacement", async () => {
    const { db, sql } = f;
    managed(f, "a", 1000);
    const handoff = (slot: string, epoch: number, t = 20) => conditionalBatch(db, [
      db.prepare(`UPDATE vaults SET owner_slot=?,host_epoch=host_epoch+1 WHERE id='a' AND host_epoch=? AND wiping=0
        AND EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=vaults.id AND expires_at>?)`).bind(slot, epoch, t), guard(db),
    ]);
    const canRead = (slot: string, at: number) => sql.prepare(`SELECT count(*) FROM v2_data_sessions
      WHERE account_id='a' AND slot=? AND valid_until>?`).pluck().get(slot, at);
    seat(sql, "a", "first", "nas");
    expect(await handoff("first", 0, 1)).toBe(true);
    issue(sql, "a", "first", "host", 1000);
    expect(canRead("first", 999)).toBe(1);
    expect(canRead("first", 1000)).toBe(0);
    expect(() => sql.exec("INSERT INTO quick_logins VALUES('a','early',1,1,120001)")).toThrow("host_not_ready");
    sql.exec("UPDATE vaults SET ready_at=2 WHERE id='a'");
    const claim = (slot: string, kind = "desktop") => db.prepare(`INSERT INTO device_slots
      (vault_id,slot,created_at,last_seen_at,kind,proof_tag,owner_verified) VALUES('a',?,1,1,?,?,?)`)
      .bind(slot, kind, "proof-" + slot, Number(kind === "desktop"));
    const registrations = await parallel(16, async i => {
      try { return await conditionalBatch(db, [claim("desk" + i), guard(db)]); }
      catch (error) { expect(String(error)).toContain("mediary_device_limit"); return false; }
    });
    expect(registrations.filter(Boolean)).toHaveLength(4);
    sql.exec("INSERT INTO quick_logins VALUES('a','scan',1,3,120003)");
    const redeem = (i: number) => conditionalBatch(db, [
      db.prepare(`DELETE FROM quick_logins WHERE digest='scan' AND expires_at>10
        AND EXISTS (SELECT 1 FROM vaults WHERE id=quick_logins.vault_id AND host_epoch=quick_logins.host_epoch)`),
      guard(db), claim("mobile" + i, "mobile"), guard(db),
      db.prepare("UPDATE device_slots SET session_hash=?,session_role='viewer',session_until=900 WHERE slot=?")
        .bind("session-" + i, "mobile" + i), guard(db),
    ]);
    await expect(redeem(8)).rejects.toThrow("mediary_device_limit");
    expect(sql.prepare("SELECT count(*) FROM quick_logins").pluck().get()).toBe(1);
    const desks = sql.prepare("SELECT slot FROM device_slots WHERE kind='desktop' ORDER BY slot").pluck().all() as string[];
    sql.prepare("UPDATE device_slots SET evicted_at=9 WHERE slot=?").run(desks.pop());
    expect((await parallel(8, redeem)).filter(Boolean)).toHaveLength(1);
    const mobile = sql.prepare("SELECT slot FROM device_slots WHERE kind='mobile'").pluck().get() as string;
    expect(canRead(mobile, 898)).toBe(1);
    await expect(handoff(mobile, 1)).rejects.toThrow("bad_host_transition");
    expect(() => issue(sql, "a", mobile, "host", 900)).toThrow("invalid_device_session");
    expect(() => issue(sql, "a", mobile, "viewer", 1001)).toThrow("invalid_device_session");
    sql.exec("INSERT INTO quick_logins VALUES('a','again',1,12,120012)");
    expect((await parallel(3, i => handoff(desks[i]!, 1))).filter(Boolean)).toHaveLength(1);
    const host = sql.prepare("SELECT owner_slot FROM vaults").pluck().get() as string;
    expect(desks).toContain(host);
    expect(canRead("first", 21)).toBe(0);
    expect(sql.prepare("SELECT host_epoch,last_host_slot FROM vaults").get()).toEqual({ host_epoch: 2, last_host_slot: "first" });
    expect(sql.prepare("SELECT count(*) FROM quick_logins").pluck().get()).toBe(0);
    expect(sql.prepare("SELECT count(*) FROM v2_members WHERE actual_role='host'").pluck().get()).toBe(1);
    issue(sql, "a", host, "host", 900);
    expect(() => sql.prepare("UPDATE device_slots SET evicted_at=30 WHERE slot=?").run(host)).toThrow("release_host_first");
    expect(await handoff("first", 2, 1000)).toBe(false);
    sql.prepare("UPDATE device_slots SET evicted_at=30 WHERE slot=?").run(mobile);
    expect(canRead(mobile, 31)).toBe(0);
    expect(() => sql.prepare("UPDATE device_slots SET evicted_at=NULL WHERE slot=?").run(mobile)).toThrow("mediary_device_evicted");
    sql.exec("UPDATE sync_accounts SET expires_at=50; UPDATE sync_accounts SET expires_at=5000");
    expect(canRead(host, 50)).toBe(0);
    issue(sql, "a", host, "host", 999);
    expect(canRead(host, 51)).toBe(1);
    sql.exec("INSERT INTO vault_locks VALUES('a','hold','wipe',90)");
    expect(canRead(host, 91)).toBe(0);
    sql.exec("DELETE FROM vault_locks");
    expect(() => sql.exec("UPDATE sync_accounts SET vault_id=NULL,kek_version=NULL,master_box=NULL")).toThrow("invalid_cinema_link");
    seat(sql, "a", "spare");
    const replace = (kind: string) => conditionalBatch(db, [
      db.prepare("UPDATE vaults SET owner_slot=NULL,host_epoch=3 WHERE id='a' AND host_epoch=2"), guard(db),
      db.prepare("UPDATE device_slots SET evicted_at=112 WHERE slot=?").bind(host), guard(db),
      claim("replacement", kind), guard(db),
      db.prepare("UPDATE vaults SET owner_slot='replacement',host_epoch=4 WHERE id='a' AND host_epoch=3"), guard(db),
    ]);
    await expect(replace("mobile")).rejects.toThrow("bad_host_transition");
    expect(canRead(host, 120)).toBe(1);
    expect(await replace("desktop")).toBe(true);
    expect(canRead(host, 120)).toBe(0);
    expect(sql.prepare("SELECT count(*) FROM v2_members").pluck().get()).toBe(5);
    expect(sql.prepare("SELECT slot FROM v2_members WHERE actual_role='host'").pluck().get()).toBe("replacement");
  });

  it("serializes 12 settlements, 8 refunds, refund-first delivery and distinct late orders using only migration SQL", async () => {
    const { sql, db } = f;
    managed(f, "pay", 0);
    order(sql, "pay", "first", 365);
    expect(() => order(sql, "pay", "overlap")).toThrow(/UNIQUE/);
    const once = (state: "paid" | "refunded", t: number) => conditionalBatch(db, [
      db.prepare(`UPDATE pass_orders SET state=?,provider_order='order-first',payment_id='payment-first',settled_at=?
        WHERE ref='first' AND state=?`).bind(state, t, state === "paid" ? "pending" : "paid"), guard(db),
    ]);
    expect((await parallel(12, () => once("paid", 100))).filter(Boolean)).toHaveLength(1);
    order(sql, "pay", "other");
    expect(() => settle(sql, "other", 200, false, "payment-first")).toThrow(/UNIQUE/);
    expect(settle(sql, "other", 500)).toBe(1);
    expect((await parallel(8, () => once("refunded", 100 + 100 * DAY))).filter(Boolean)).toHaveLength(1);
    expect(sql.prepare("SELECT expires_at FROM sync_accounts WHERE id='pay'").pluck().get()).toBe(100 + 130 * DAY);
    expect(sql.prepare("SELECT unused_ms,credited_at FROM pass_grants WHERE ref='first'").get())
      .toEqual({ unused_ms: 265 * DAY, credited_at: 100 });
    order(sql, "pay", "early");
    expect(settle(sql, "early", 110 * DAY, true)).toBe(1);
    expect(settle(sql, "early", 111 * DAY)).toBe(0);
    expect(sql.prepare("SELECT count(*) FROM pass_grants WHERE ref='early'").pluck().get()).toBe(0);
    expect(() => sql.exec("UPDATE pass_orders SET state='paid' WHERE ref='early'")).toThrow("terminal_order");
    expect(() => sql.exec("UPDATE pass_orders SET days=365 WHERE ref='other'")).toThrow("immutable_order");
    managed(f, "two", 0);
    order(sql, "two", "p1");
    sql.exec("UPDATE pass_orders SET state='expired' WHERE ref='p1'");
    order(sql, "two", "p2", 365);
    expect(await parallel(2, async i => settle(sql, "p" + (i + 1), 1000))).toEqual([1, 1]);
    expect(sql.prepare("SELECT expires_at FROM sync_accounts WHERE id='two'").pluck().get()).toBe(1000 + 395 * DAY);
  });

  it("consumes one fresh deletion proof, accepts one of twelve requests and leaves a detached receipt", async () => {
    const app = await device(f);
    const session = await app.login();
    activeCinema(f.sql, accountId(f.sql), f.clock.now);
    await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(1));
    const proof = await app.intent(session);
    const results = await parallel(12, () => app.remove(session, proof));
    expect(results.filter(r => r.status === 202)).toHaveLength(1);
    await f.flush();
    expectGone(f.sql, vaultId);
    expect(f.bucket.objects.size).toBe(0);
    expect(await (await f.status(proof.receipt)).json()).toMatchObject({ state: "done" });
    expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
    expect(f.sql.prepare("SELECT account_id,request_id,checkout_box,checkout_until FROM pass_orders").get())
      .toEqual({ account_id: null, request_id: null, checkout_box: null, checkout_until: null });
  });
});

it("checks the ledger triggers against 60 independent FIFO balance streams of 75 steps", () => {
  const f = fixture();
  const { sql } = f;
  try {
    const action = fc.record({
      time: fc.integer({ min: 0, max: 95 * DAY - 1 }), purchase: fc.integer({ min: 0, max: 99 }),
      days: fc.constantFrom(30 as const, 365 as const), choice: fc.nat(),
    });
    const series = fc.sample(fc.array(action, { minLength: 75, maxLength: 75 }), { seed: 20261222, numRuns: 60 });
    const account = sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at) VALUES(?,?,x'01',0)");
    const expiry = sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck();
    const grants = sql.prepare("SELECT ref,starts_at,ends_at FROM pass_grants WHERE account_id=? AND revoked_at IS NULL");
    let steps = 0;
    for (const [sequence, actions] of series.entries()) {
      const id = "fifo" + sequence;
      account.run(id, id);
      let time = DAY;
      // Oracle tracks balances only. It never projects a grant start or end.
      const balances = new Map<string, number>();
      for (const [index, op] of actions.entries()) {
        let elapsed = op.time;
        time += elapsed;
        for (const [ref, amount] of balances) {
          const used = Math.min(elapsed, amount);
          balances.set(ref, amount - used);
          elapsed -= used;
        }
        if (!balances.size || op.purchase < 56) {
          const ref = id + "/" + index;
          order(sql, id, ref, op.days);
          expect(settle(sql, ref, time)).toBe(1);
          expect(settle(sql, ref, time)).toBe(0);
          balances.set(ref, op.days * DAY);
        } else {
          const ref = [...balances.keys()][op.choice % balances.size]!;
          settle(sql, ref, time, true);
          expect(settle(sql, ref, time, true)).toBe(0);
          balances.set(ref, 0);
        }
        const actual = grants.all(id) as { ref: string; starts_at: number; ends_at: number }[];
        const left = new Map(actual.map(g => [g.ref, Math.max(0, g.ends_at - Math.max(time, g.starts_at))]));
        const total = [...balances.values()].reduce((sum, n) => sum + n, 0);
        expect(Math.max(0, Number(expiry.get(id)) - time), id + "/" + index).toBe(total);
        for (const [ref, amount] of balances) {
          if ((left.get(ref) ?? 0) !== amount) throw new Error("FIFO mismatch at " + id + "/" + index + " for " + ref);
        }
        steps++;
      }
    }
    expect(steps).toBe(4500);
    expect(sql.pragma("foreign_key_check")).toEqual([]);
    expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally { f.close(); }
}, 60_000);

it("commits full refunds cleanly after host logout (and at expires_at=0) while invalidating remaining viewers", () => {
  const f = billingFixture();
  try {
    f.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at,expires_at) VALUES('a1','tag-a1',x'01',0,0)").run();
    const id = accountId(f.sql);
    const v = activeCinema(f.sql, id, now);
    // Simulate host logout: host pointer released, host session cleared, viewer session still live.
    f.sql.prepare("UPDATE vaults SET owner_slot=NULL,host_epoch=host_epoch+1 WHERE id=?").run(v);
    expect(f.sql.prepare("SELECT session_hash FROM device_slots WHERE vault_id=? AND slot='phone'").pluck().get(v)).not.toBeNull();
    // Full refund reduces expires_at to now (0 remaining unused ms) while owner_slot is NULL.
    expect(settle(f.sql, v + "-paid", now, true)).toBe(1);
    expect(f.sql.prepare("SELECT state FROM pass_orders WHERE ref=?").pluck().get(v + "-paid")).toBe("refunded");
    expect(f.sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck().get(id)).toBe(now);
    expect(f.sql.prepare("SELECT session_hash,session_until,session_role FROM device_slots WHERE vault_id=? AND slot='phone'").get(v))
      .toEqual({ session_hash: null, session_until: null, session_role: null });
    expect(f.sql.prepare("SELECT count(*) FROM quick_logins WHERE vault_id=?").pluck().get(v)).toBe(0);
    // Boundary check: expires_at=0 also clears any remaining session without triggering v2_issue_guard abort.
    f.sql.prepare("UPDATE sync_accounts SET expires_at=0 WHERE id=?").run(id);
    expect(f.sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck().get(id)).toBe(0);
    // Partial refund shortening while a second order keeps expires_at > 0 also succeeds.
    const v2 = "second-vault";
    f.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at,expires_at) VALUES('a2','tag-a2',x'01',0,0)").run();
    order(f.sql, "a2", "o1", 30);
    settle(f.sql, "o1", now);
    order(f.sql, "a2", "o2", 30);
    settle(f.sql, "o2", now);
    f.sql.prepare("INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at) VALUES(?,'h','inc',0,0)").run(v2);
    f.sql.prepare("UPDATE sync_accounts SET vault_id=?,kek_version=1,master_box=x'01' WHERE id='a2'").run(v2);
    seat(f.sql, v2, "host", "desktop");
    f.sql.prepare("UPDATE vaults SET owner_slot='host',host_epoch=1,ready_at=? WHERE id=?").run(now, v2);
    seat(f.sql, v2, "phone", "mobile");
    issue(f.sql, v2, "phone", "viewer", now + 50 * DAY);
    f.sql.prepare("UPDATE vaults SET owner_slot=NULL,host_epoch=2 WHERE id=?").run(v2);
    expect(settle(f.sql, "o1", now, true)).toBe(1);
    expect(f.sql.prepare("SELECT expires_at FROM sync_accounts WHERE id='a2'").pluck().get()).toBe(now + 30 * DAY);
    expect(f.sql.prepare("SELECT session_hash FROM device_slots WHERE vault_id=? AND slot='phone'").pluck().get(v2)).toBeNull();
  } finally { f.close(); }
});

it("rejects incomplete billing schemas missing core triggers and short CAS batch results", async () => {
  const { hasBillingSchema, casOutcomes } = await import("./d1-store.js");
  const { maxCompoundSelectTerms } = await import("./test-fixture.js");
  const f = billingFixture();
  try {
    expect(await hasBillingSchema(f.db)).toBe(true);
    f.sql.exec("DROP TRIGGER erase_finish");
    await expect(hasBillingSchema(f.db)).rejects.toThrow("Incomplete billing schema");
    expect(() => casOutcomes([{ coll: "title", ek: "k", expectedRev: 0, deleted: false, hlc: "h", device: "d", ct: "c" }], []))
      .toThrow("Incomplete D1 CAS batch result");
    // Verify pass_events_review partial index exists and is selected by SQLite query planner.
    const plan = f.sql.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM pass_events WHERE env='test' AND ref='r' AND outcome='review'").all() as { detail: string }[];
    expect(plan.some(row => row.detail.includes("pass_events_review"))).toBe(true);
    // Verify compound SELECT term counter boundaries (4 allowed, 5 rejected, independent CTEs exempt).
    expect(maxCompoundSelectTerms("SELECT 1 UNION SELECT 2 UNION ALL SELECT 3 INTERSECT SELECT 4")).toBe(4);
    expect(maxCompoundSelectTerms("SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5")).toBe(5);
    expect(maxCompoundSelectTerms(
      "WITH a AS (SELECT 1 UNION SELECT 2 UNION SELECT 3), b AS (SELECT 4 UNION SELECT 5 UNION SELECT 6) SELECT * FROM a UNION SELECT * FROM b",
    )).toBe(3);
    await expect(f.db.prepare("SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4").all()).resolves.toMatchObject({ success: true });
    await expect(f.db.prepare("SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5").all())
      .rejects.toThrow("too many terms in compound SELECT");
  } finally { f.close(); }
});
