import { deepStrictEqual, equal } from "node:assert/strict";
import fc from "fast-check";
import { expect, it } from "vitest";
import { order } from "./billing-fixture.js";
import { applyEvidence, type PassOrder } from "./pass-ledger.js";
import { DAY, MINUTE } from "./store.js";
import { fixture, now } from "./test-fixture.js";
import { paymentEvidence } from "./waffo-evidence.js";

const seed = 2026122202;
const actions = ["buy", "renew", "full", "partial", "repeat", "refundFirst", "race", "delete"] as const;
const step = fc.record({
  action: fc.constantFrom(...actions, "buy", "renew", "full", "renew", "buy", "full", "race", "renew"),
  days: fc.constantFrom(30 as const, 365 as const),
  delta: fc.oneof(fc.constantFrom(0, 1, 30 * DAY - 1, 30 * DAY, 365 * DAY + 1),
    fc.integer({ min: 0, max: 90 * DAY })),
  pick: fc.nat(1000),
});
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

interface Lot {
  ref: string; remaining: number; duration: number; start: number; initial: number; credited: number;
  revoked: number | null; returned: number | null;
}

// Reference model: consume a queue of millisecond balances. It never reads
// starts/ends from D1 and never subtracts a refund from a projected SQL end.
class Balance {
  lots: Lot[] = [];
  time = now;
  exhausted = 0;

  advance(delta: number) {
    let elapsed = 0;
    for (const lot of this.lots) {
      if (!lot.remaining) continue;
      const used = Math.min(delta - elapsed, lot.remaining);
      lot.remaining -= used;
      elapsed += used;
      if (!lot.remaining) this.exhausted = this.time + elapsed;
      if (elapsed === delta) break;
    }
    this.time += delta;
  }

  get end() {
    const total = this.lots.reduce((n, lot) => n + lot.remaining, 0);
    return total ? this.time + total : this.exhausted;
  }

  credit(ref: string, days: number) {
    const start = Math.max(this.end, this.time);
    this.lots.push({ ref, credited: this.time, initial: start, start, duration: days * DAY,
      remaining: days * DAY, revoked: null, returned: null });
  }

  refund(lot: Lot) {
    if (lot.revoked !== null) return;
    lot.revoked = this.time;
    lot.returned = lot.remaining;
    if (lot.remaining) this.exhausted = this.time;
    lot.remaining = 0;
    // Reconstruct upcoming slots from a fresh queue, retaining spent history.
    let cursor = this.time;
    for (const item of this.lots) {
      if (item.remaining === item.duration) item.start = cursor;
      cursor += item.remaining;
    }
  }
}

async function simulate(steps: Step[], coverage: Set<string>) {
  const f = fixture();
  const { sql, db } = f;
  const model = new Balance();
  let account = "a0";
  const enroll = () => sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at) VALUES(?,'same',x'01',?)")
    .run(account, model.time);
  const read = sql.prepare("SELECT * FROM pass_orders WHERE ref=?");
  const snapshot = sql.prepare(`SELECT ref,credited_at,original_start,starts_at,ends_at,revoked_at,unused_ms
    FROM pass_grants ORDER BY rowid`);
  const expiry = sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck();
  const proof = (ref: string, refund = false) => ({
    state: refund ? "refunded" as const : "paid" as const, orderId: "ord_" + ref, paymentId: "pay_" + ref,
  });
  const deliver = (ref: string, id: string, refund = false) => applyEvidence(db, read.get(ref) as PassOrder,
    proof(ref, refund), model.time, { id, kind: refund ? "refund.succeeded" : "order.completed" });

  try {
    enroll();
    for (const [i, { action, delta, pick, days }] of steps.entries()) {
      model.advance(delta);
      const ref = "r" + i;
      const t = model.time;
      const target = model.lots[pick % model.lots.length];
      const create = () => order(sql, account, ref, days);
      if (action === "delete") {
        create();
        // The S1 intent and deletion triggers, including the real detachment.
        sql.prepare("INSERT INTO login_sessions(digest,account_id,client_tag,surface,verified_at,expires_at,revoked_at) VALUES(?,?,'client','portal',?,?,NULL)").run(ref, account, t, t + MINUTE);
        sql.prepare(`INSERT INTO otp_challenges VALUES(?,'same','digest','client','delete_account',?,?,1,?)`)
          .run(ref, t, t + 10 * MINUTE, t);
        sql.prepare(`INSERT INTO deletion_intents SELECT ?,id,?,?,revision,NULL,?,? FROM sync_accounts`)
          .run(ref, ref, ref, t, t + 5 * MINUTE);
        sql.prepare("UPDATE sync_accounts SET deleted_at=?,delete_receipt=? WHERE id=?").run(t, ref, account);
        model.lots = [];
        model.exhausted = 0;
        account = "a" + (i + 1);
        enroll();
        await deliver(ref, "late" + i);
        equal((read.get(ref) as PassOrder).account_id, null);
        coverage.add(action);
      } else if (action === "refundFirst") {
        create();
        await deliver(ref, "first" + i, true);
        await deliver(ref, "late" + i);
        equal((read.get(ref) as PassOrder).state, "refunded");
        coverage.add(action);
      } else if (target && action === "full") {
        await deliver(target.ref, "refund" + i, true);
        model.refund(target);
        coverage.add(action);
      } else if (target && action === "partial") {
        const row = read.get(target.ref) as PassOrder;
        const partial = paymentEvidence(row, [{ id: "pay_" + target.ref, orderId: "ord_" + target.ref, testMode: true,
          status: "succeeded", orderMerchantExternalId: target.ref,
          amount: { display: row.days === 30 ? "10" : "68", currency: "CNY" },
          refundedAmount: { display: "0.01", currency: "CNY" } }]);
        equal(partial.state, "review");
        await applyEvidence(db, row, partial, t, { kind: "refund.succeeded", id: "partial" + i });
        coverage.add(action);
      } else if (target && action === "repeat") {
        await deliver(target.ref, "again" + i);
        coverage.add(action);
      } else if (target && action === "race") {
        create();
        const credit = () => deliver(ref, "credit" + i);
        const debit = () => deliver(target.ref, "refund" + i, true);
        // The SQLite adapter starts each batch synchronously. Exercise both
        // serialization orders, with the same delivery invoked twice.
        if (pick % 2) {
          await Promise.all([credit(), debit(), credit()]);
          model.credit(ref, days);
          model.refund(target);
        } else {
          await Promise.all([debit(), credit(), debit()]);
          model.refund(target);
          model.credit(ref, days);
        }
        coverage.add(action);
      } else {
        create();
        await deliver(ref, ref);
        model.credit(ref, days);
        coverage.add(action === "renew" && target ? "renew" : "buy");
      }

      equal(expiry.get(account), model.end, "passEnd at step " + i);
      deepStrictEqual(snapshot.all(), model.lots.map(lot => ({
        ref: lot.ref, credited_at: lot.credited, original_start: lot.initial, starts_at: lot.start,
        ends_at: lot.start + lot.duration, revoked_at: lot.revoked, unused_ms: lot.returned,
      })), "FIFO at step " + i);
    }
    deepStrictEqual(sql.pragma("foreign_key_check"), []);
    equal(sql.pragma("integrity_check", { simple: true }), "ok");
  } finally { f.close(); }
}

it("compares 60 × 75 independent FIFO steps against the production D1 writes at exact millisecond boundaries", async () => {
  const coverage = new Set<string>();
  let count = 0;
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 75, maxLength: 75 }), async steps => {
    await simulate(steps, coverage);
    count += steps.length;
  }), { seed, numRuns: 60 });
  expect(count).toBe(4500);
  expect([...coverage].sort()).toEqual([...actions].sort());
}, 60_000);

it("preserves a full month behind a refunded year, even at the last millisecond", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 365 * DAY - 1 }), async delta => {
    await simulate([
      { action: "buy", delta: 0, days: 365, pick: 0 },
      { action: "renew", delta: 0, days: 30, pick: 0 },
      { action: "full", delta, days: 30, pick: 0 },
    ], new Set());
  }), { numRuns: 20, seed: seed + 1, examples: [[365 * DAY - 1]] });
});
