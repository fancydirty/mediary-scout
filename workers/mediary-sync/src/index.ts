import { handleAccount } from "./account.js";
import type { Background } from "./account-deletion.js";
import { billingConfig, hasStorageMaintenanceConfig, PORTAL_PATHS, type BillingBindings, type BillingConfig } from "./billing-env.js";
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
const PORTAL_PATH_SET = new Set<string>(Object.values(PORTAL_PATHS));

async function detectBillingSchema(db: D1Database): Promise<boolean> {
  if (billingSchemaCache.get(db)) return true;
  const present = await hasBillingSchema(db);
  if (present) billingSchemaCache.set(db, true);
  return present;
}

async function scheduledMaintenance(env: Env, now: number, cron?: string) {
  const managed = env.MEDIARY_SYNC_ENV !== undefined;
  let config: BillingConfig | undefined;
  let configError: unknown;
  if (managed) {
    try { config = billingConfig(env); } catch (error) { configError = error; }
  }
  const schema = await detectBillingSchema(env.DB);
  if (managed && !schema && configError === undefined) configError = new Error("Missing billing schema");
  const runStorageManaged = managed && schema && hasStorageMaintenanceConfig(env);
  const runFullManaged = managed && schema && config !== undefined;
  const clock = () => Math.max(now, Date.now());
  const work: Promise<unknown>[] = [];
  if (cron !== "*/5 * * * *") {
    work.push(maintain(createD1Store(env.DB, schema), env.BLOBS, now, { managed: runStorageManaged, clock }));
  } else if (runStorageManaged) {
    work.push(sweepPendingErases(env.DB, env.BLOBS, clock));
  }
  if (runStorageManaged && env.WAFFO_ENVIRONMENT !== undefined) work.push(reconcileDue(env, now, clock));
  if (runFullManaged && config) work.push(maintainReviews(env, config, now, clock));
  const results = await Promise.allSettled(work);
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map(r => r.reason);
  if (rejected.length > 0) {
    const cause = rejected.length === 1 ? rejected[0] : new AggregateError(rejected, "Maintenance tasks failed");
    throw new Error("Maintenance incomplete", { cause });
  }
  if (configError !== undefined) throw new Error("Maintenance configuration invalid", { cause: configError });
}

export default {
  async fetch(request: Request, env: Env, ctx?: Background): Promise<Response> {
    const requestStartedAt = Date.now();
    const path = new URL(request.url).pathname;
    if (PORTAL_PATH_SET.has(path)) return servePortal(request, env);
    if (path.startsWith("/v2/")) return handleAccount(request, env, ctx);
    const storageFree = request.method === "OPTIONS" || path === "/v1/hello";
    const managed = env.MEDIARY_SYNC_ENV !== undefined;
    const needsProbe = !storageFree && path.startsWith("/v1/") && !managed;
    let billing = storageFree || managed;
    if (needsProbe) {
      try {
        billing = await detectBillingSchema(env.DB);
      } catch {
        return Response.json({ error: "unavailable" }, {
          status: 503,
          headers: { ...HEADERS, "Retry-After": "5", "X-Mediary-Sync-Error": "unavailable" },
        });
      }
    }
    return handleSync(request, createD1Store(env.DB, billing), env.BLOBS, undefined, {
      requestStartedAt, requireDeviceHeader: env.MEDIARY_SYNC_REQUIRE_DEVICE !== "0",
      ...(managed && { entitlement: async ({ op }) => op === "create_vault" ? "payment_required" : "ok" }),
    });
  },
  scheduled(event: { scheduledTime: number; cron?: string }, env: Env, ctx: Background): void {
    ctx.waitUntil(scheduledMaintenance(env, event.scheduledTime, event.cron).catch(error => {
      throw new Error("Mediary Sync maintenance incomplete", { cause: error });
    }));
  },
};
