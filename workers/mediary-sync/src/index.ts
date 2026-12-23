import { handleAccount } from "./account.js";
import type { Background } from "./account-deletion.js";
import { billingConfig, type BillingBindings } from "./billing-env.js";
import { maintain } from "./blobs.js";
import { createD1Store, hasBillingSchema, type D1Database } from "./d1-store.js";
import { sweepPendingErases } from "./erase.js";
import { handleSync, HEADERS } from "./handler.js";
import { reconcileDue } from "./pass-reconcile.js";
import { servePortal } from "./portal.js";
import { maintainReviews } from "./review-tenant.js";
import type { BlobBucket } from "./store.js";

export interface Env extends BillingBindings {
  DB: D1Database;
  BLOBS: BlobBucket;
}

const billingSchemaCache = new WeakMap<D1Database, true>();

async function detectBillingSchema(db: D1Database): Promise<boolean> {
  if (billingSchemaCache.get(db)) return true;
  const present = await hasBillingSchema(db);
  if (present) billingSchemaCache.set(db, true);
  return present;
}

async function scheduledMaintenance(env: Env, now: number, cron?: string) {
  const managed = env.MEDIARY_SYNC_ENV !== undefined;
  let configError: unknown;
  if (managed) {
    try { billingConfig(env); } catch (error) { configError = error; }
  }
  const schema = await detectBillingSchema(env.DB);
  if (managed && !schema && configError === undefined) configError = new Error("Missing billing schema");
  const runManaged = managed && configError === undefined;
  const clock = () => Math.max(now, Date.now());
  const work: Promise<unknown>[] = [];
  if (cron !== "*/5 * * * *") {
    work.push(maintain(createD1Store(env.DB, schema), env.BLOBS, now, { managed: runManaged, clock }));
  } else if (runManaged) {
    work.push(sweepPendingErases(env.DB, env.BLOBS, clock));
  }
  if (runManaged && env.WAFFO_ENVIRONMENT !== undefined) work.push(reconcileDue(env, now, clock));
  if (runManaged) work.push(maintainReviews(env, billingConfig(env), now, clock));
  const results = await Promise.allSettled(work);
  if (results.some(r => r.status === "rejected")) throw new Error("Maintenance incomplete");
  if (configError !== undefined) throw configError;
}

export default {
  async fetch(request: Request, env: Env, ctx?: Background): Promise<Response> {
    const requestStartedAt = Date.now();
    const path = new URL(request.url).pathname;
    if (path === "/checkout" || path === "/orders" || path === "/delete-account") return servePortal(request, env);
    if (path.startsWith("/v2/")) return handleAccount(request, env, ctx);
    const storageFree = request.method === "OPTIONS" || path === "/v1/hello";
    const managed = env.MEDIARY_SYNC_ENV !== undefined;
    const needsProbe = !storageFree && path.startsWith("/v1/") && !managed;
    try {
      const billing = storageFree || managed || (needsProbe && await detectBillingSchema(env.DB));
      return await handleSync(request, createD1Store(env.DB, billing), env.BLOBS, undefined, {
        requestStartedAt, requireDeviceHeader: env.MEDIARY_SYNC_REQUIRE_DEVICE !== "0",
        ...(managed && { entitlement: async ({ op }) => op === "create_vault" ? "payment_required" : "ok" }),
      });
    } catch {
      return Response.json({ error: "unavailable" }, {
        status: 503,
        headers: { ...HEADERS, "Retry-After": "5", "X-Mediary-Sync-Error": "unavailable" },
      });
    }
  },
  scheduled(event: { scheduledTime: number; cron?: string }, env: Env, ctx: Background): void {
    ctx.waitUntil(scheduledMaintenance(env, event.scheduledTime, event.cron).catch(() => {
      throw new Error("Mediary Sync maintenance incomplete");
    }));
  },
};
