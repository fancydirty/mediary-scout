import fc from "fast-check";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { CfApi } from "./cf-api.js";
import { createMemoryConnectDb, type ConnectDb, type EndpointRow, type PaymentOrderRow } from "./db.js";
import { restoreEndpoint, type RestoreDeps } from "./restore.js";
import { handleRequest, type RouteDeps } from "./routes.js";
import { buildSessionCookie } from "./session.js";
import type { WaffoApi } from "./waffo-api.js";

const options = { numRuns: 150, seed: 0x503315 };
const NOW = "2026-10-02T10:00:00.000Z";
const FUTURE = "2027-10-02T10:00:00.000Z";
const ACCOUNT = "acct-property";
const SECRET = "f".repeat(64);
const ORDER = "ord-property";
const EXTERNAL = "MC_PROPERTY";
const STORE = "store-test";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(() => { throw new Error("Unexpected network request"); }));
});
afterEach(() => vi.unstubAllGlobals());

function testCf(overrides: Partial<CfApi> = {}): CfApi {
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected Cloudflare call"); };
  return {
    createTunnel: unexpected, getTunnelToken: unexpected, putTunnelIngress: unexpected, createDnsCname: unexpected,
    createAccessApp: unexpected, deleteTunnel: unexpected, deleteDnsRecord: unexpected, deleteAccessApp: unexpected,
    ...overrides,
  };
}

async function seedAccount(db: ConnectDb) {
  await db.insertAccount({ id: ACCOUNT, email: "buyer@example.test", paddle_customer_id: null, created_at: NOW, last_login_at: null });
}

type Delivery = "payment" | "poll" | "refund";
const eventType = fc.constantFrom<Delivery>("payment", "poll", "refund");
const deliveries = fc.array(fc.record({ event: eventType, duplicateConcurrently: fc.boolean() }), { minLength: 1, maxLength: 20 });

it("fulfills payment/poll replays once and never re-grants an order after its refund has been processed", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fc.assert(fc.asyncProperty(deliveries, async (events) => {
      const db = createMemoryConnectDb();
      await seedAccount(db);
      await db.insertPaymentOrder({
        id: ORDER, account_id: ACCOUNT, provider: "waffo", checkout_token_sha256: "0".repeat(64),
        out_trade_no: EXTERNAL, trade_no: null, waffo_session_id: "session-test", waffo_order_id: null,
        months: 3, total_amount: "45.00", status: "created", created_at: NOW, expires_at: FUTURE,
        paid_at: null, fulfilled_at: null, closed_at: null, refunded_at: null, refund_request_no: null,
        last_notify_id: null, last_queried_at: null,
      });
      const cookie = await buildSessionCookie(ACCOUNT, { secret: SECRET, ttlMs: 3600_000, now: Date.parse(NOW) });
      const insertEntitlement = vi.spyOn(db, "insertEntitlement");
      const compareAndSet = db.compareAndSetPaymentOrder.bind(db);
      let firstFulfillment: { reached: ReturnType<typeof deferred>; resume: ReturnType<typeof deferred> } | undefined;
      vi.spyOn(db, "compareAndSetPaymentOrder").mockImplementation(async (...args) => {
        if (firstFulfillment && args[2].status === "fulfilled") {
          const gate = firstFulfillment;
          firstFulfillment = undefined;
          gate.reached.resolve();
          await gate.resume.promise;
        }
        return compareAndSet(...args);
      });
      const payment = {
        id: "payment-test", orderId: "provider-order", status: "succeeded", orderMerchantExternalId: EXTERNAL,
        amount: { amount: "4500", currency: "CNY", display: "45.00" }, testMode: true,
      };
      const waffoApi: WaffoApi = {
        config: {
          merchantId: "merchant-test", storeId: STORE, environment: "test", privateKey: "not-a-real-key",
          productQuarter: "q", productYear: "y", productTwoYears: "yy",
        },
        createSession: async () => { throw new Error("Not a checkout request"); },
        queryPayments: async () => [payment],
        // Inject at the verified SDK-event boundary; exercise the actual routing,
        // evidence validation, ledger and order CAS below it.
        verifyWebhook: async (raw, signature) => {
          if (signature !== "test-verified") throw new Error("invalid test signature");
          return raw === "refund" ? {
            id: "evt-refund", eventType: "refund.succeeded", mode: "test", storeId: STORE,
            data: { orderMerchantExternalId: EXTERNAL, refundedAmount: "45.00" },
          } : {
            id: "evt-payment", eventType: "order.completed", mode: "test", storeId: STORE,
            data: {
              orderId: payment.orderId, paymentId: payment.id, orderMerchantExternalId: EXTERNAL,
              currency: "CNY", listPrice: { total: "45.00" }, paymentStatus: "succeeded",
            },
          };
        },
      };
      let ticks = Date.parse(NOW);
      let nextId = 0;
      const identifier = () => `id-${++nextId}`;
      const deps: RouteDeps = {
        db, cf: testCf(), adminToken: "test", rootDomain: "hosted.example.test", tokenWrapKeyHex: "0".repeat(64),
        now: () => new Date(ticks).toISOString(), newInviteId: identifier, newEndpointId: identifier,
        newAuditId: identifier, newInviteCode: identifier, newAccountId: identifier, newEntitlementId: identifier,
        sessionSecret: SECRET, sendMagicLink: async () => {}, sendInstanceLinkEmail: async () => {},
        waffoApi, waffoEnvironment: "test", waffoStoreId: STORE,
      };
      const deliver = (event: Delivery) => handleRequest(event === "poll"
        ? new Request(`https://dev.example.test/api/orders/${ORDER}/status`, { headers: { cookie } })
        : new Request("https://dev.example.test/api/waffo/webhook", {
          method: "POST", headers: { "x-waffo-signature": "test-verified" }, body: event,
        }), deps);

      let expected: PaymentOrderRow["status"] = "created";
      let grantId: string | undefined;
      for (const { event, duplicateConcurrently } of events) {
        ticks += 3_000; // clear the query throttle without real time or sleeps
        const previouslyRefunded = expected === "refunded";
        const insertAttempts = insertEntitlement.mock.calls.length;
        let responses: { event: Delivery; response: Response }[];
        if (duplicateConcurrently && expected === "created" && event !== "refund") {
          // Force the webhook and poll to contend for fulfillment: park the
          // first after inserting its grant but before committing `fulfilled`.
          const gate = { reached: deferred(), resume: deferred() };
          firstFulfillment = gate;
          const first = deliver(event);
          const second = event === "payment" ? "poll" : "payment";
          try {
            await Promise.race([first, gate.reached.promise]);
            const response = await deliver(second);
            gate.resume.resolve();
            responses = [{ event, response: await first }, { event: second, response }];
          } finally {
            firstFulfillment = undefined;
            gate.resume.resolve();
            await first;
          }
        } else {
          const batch = duplicateConcurrently ? [event, event] : [event];
          responses = await Promise.all(batch.map(async (delivery) => ({ event: delivery, response: await deliver(delivery) })));
        }
        if (event === "refund") {
          // Acknowledging a refund against a still-unpaid order is not a processed refund.
          if (expected === "fulfilled") expected = "refunded";
        } else if (expected === "created") expected = "fulfilled";

        const order = await db.getPaymentOrderById(ORDER);
        expect(order?.status).toBe(expected);
        const ledger = await db.listEntitlements(ACCOUNT);
        expect(ledger).toHaveLength(expected === "created" ? 0 : 1);
        if (ledger[0]) {
          grantId ??= ledger[0].id;
          expect(ledger[0]).toMatchObject({ id: grantId, payment_provider: "waffo", payment_transaction_id: EXTERNAL, months: 3 });
          expect(ledger[0].refunded_at !== null).toBe(expected === "refunded");
        }
        if (previouslyRefunded) expect(insertEntitlement).toHaveBeenCalledTimes(insertAttempts);
        for (const delivery of responses) {
          expect(delivery.response.status).toBe(previouslyRefunded && delivery.event === "payment" ? 400 : 200);
        }
      }
    }), options);
  } finally {
    log.mockRestore();
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

type Handoff = "snapshot" | "old-cleanup" | "dns" | "cas";
const restoreRace = fc.record({
  suffix: fc.nat(999), reason: fc.constantFrom("expired", "refunded"), winner: fc.integer({ min: 0, max: 1 }),
  failedRevoke: fc.boolean(), oldAccess: fc.boolean(),
  handoff: fc.constantFrom<Handoff>("snapshot", "old-cleanup", "dns", "cas"),
});

it("restores the same slug once and can only clean captured old resources or its own losing allocation", async () => {
  await fc.assert(fc.asyncProperty(restoreRace, async ({ suffix, reason, winner, failedRevoke, oldAccess, handoff }) => {
    const db = createMemoryConnectDb();
    await seedAccount(db);
    await db.insertEntitlement({
      id: "existing-entitlement", account_id: ACCOUNT, expires_at: FUTURE, source: "manual",
      paddle_transaction_id: null, payment_provider: null, payment_transaction_id: null,
      refunded_at: null, months: 12, created_at: NOW,
    });
    const slug = `restore-${suffix}`;
    const row: EndpointRow = {
      id: "existing-endpoint", account_id: ACCOUNT, invite_id: null, slug, hostname: `${slug}.hosted.example.test`,
      cf_tunnel_id: "old-tunnel", cf_dns_record_id: "old-dns", cf_access_app_id: oldAccess ? "old-access" : null,
      cf_access_policy_id: null, status: failedRevoke ? "revoke_failed" : "revoked", token_sha256: "old-token-sha",
      token_ciphertext: null, token_shown_at: null, last_seen_at: null, created_at: NOW, revoked_at: NOW,
      grace_until: null, suspended_at: null, purge_after: null, revoke_reason: reason,
    };
    await db.insertEndpoint(row);
    const loser = 1 - winner;
    const pauseAt = handoff === "old-cleanup" && !failedRevoke ? "snapshot" : handoff;
    const reached = deferred();
    const resume = deferred();
    const deleted: { actor: number; id: string }[] = [];
    const createdTunnels = new Set<string>();
    const createdDns = new Set<string>();
    const casWins: number[] = [];
    const tunnel = (actor: number) => `new-tunnel-${actor}`;
    const dns = (actor: number) => `new-dns-${actor}`;
    const oldIds = [row.cf_tunnel_id, row.cf_dns_record_id, ...(row.cf_access_app_id ? [row.cf_access_app_id] : [])];

    function contender(actor: number) {
      const pause = async (at: Handoff) => {
        if (actor !== loser || at !== pauseAt) return;
        reached.resolve();
        await resume.promise;
      };
      const remove = async (id: string) => {
        deleted.push({ actor, id });
        createdTunnels.delete(id);
        createdDns.delete(id);
      };
      const deps: RestoreDeps = {
        db: {
          ...db,
          async getRestorableEndpointByAccountId(id) {
            const snapshot = await db.getRestorableEndpointByAccountId(id);
            await pause("snapshot");
            return snapshot;
          },
          async reactivateEndpoint(input) {
            await pause("cas");
            const won = await db.reactivateEndpoint(input);
            if (won) casWins.push(actor);
            return won;
          },
        },
        cf: testCf({
          async createTunnel() {
            createdTunnels.add(tunnel(actor));
            return { tunnelId: tunnel(actor), token: `test-token-${actor}` };
          },
          async putTunnelIngress() {},
          async createDnsCname(requestedSlug, tunnelId) {
            if (requestedSlug !== slug || tunnelId !== tunnel(actor)) throw new Error("Unexpected allocation");
            await pause("dns");
            // Normally the shared name rejects a competing allocation. At the
            // CAS boundary also exercise a late writer that already has distinct
            // provisional resources (its rollback must not touch the winner).
            if (pauseAt !== "cas" && createdDns.size > 0) throw new Error("duplicate CNAME");
            createdDns.add(dns(actor));
            return { recordId: dns(actor) };
          },
          deleteDnsRecord: remove,
          deleteAccessApp: remove,
          async deleteTunnel(id) {
            if (id === row.cf_tunnel_id) await pause("old-cleanup");
            await remove(id);
          },
        }),
        now: () => NOW, newAuditId: () => `audit-${actor}`, sleep: async () => {},
      };
      return restoreEndpoint({ accountId: ACCOUNT, deps });
    }

    const slow = contender(loser).then((value) => ({ value }), (error: unknown) => ({ error }));
    try {
      // If a regression skips the intended checkpoint, fail instead of hanging.
      await Promise.race([reached.promise, slow.then(() => { throw new Error(`restore skipped ${pauseAt}`); })]);
      await expect(contender(winner)).resolves.toEqual({ endpointId: row.id, hostname: row.hostname });
    } finally {
      resume.resolve();
      await slow;
    }
    expect(await slow).toEqual({ error: expect.objectContaining({ message: "already provisioned" }) });
    expect(casWins).toEqual([winner]);
    expect(await db.listEndpoints()).toMatchObject([{
      id: row.id, slug, hostname: row.hostname, status: "active", cf_tunnel_id: tunnel(winner), cf_dns_record_id: dns(winner),
    }]);
    expect(createdTunnels).toEqual(new Set([tunnel(winner)]));
    expect(createdDns).toEqual(new Set([dns(winner)]));
    expect(deleted.filter((entry) => entry.actor === winner).map((entry) => entry.id).sort())
      .toEqual(failedRevoke && (pauseAt === "snapshot" || pauseAt === "old-cleanup") ? [...oldIds].sort() : []);
    for (const entry of deleted) {
      expect([...(failedRevoke ? oldIds : []), ...(entry.actor === loser ? [tunnel(loser), dns(loser)] : [])]).toContain(entry.id);
    }
    expect((await db.listAudits()).filter((entry) => entry.action === "endpoint.restore")).toHaveLength(1);
  }), options);
});
