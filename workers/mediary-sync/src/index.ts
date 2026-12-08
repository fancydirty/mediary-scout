import { maintain } from "./blobs.js";
import { createD1Store, type D1Database } from "./d1-store.js";
import { handleSync } from "./handler.js";
import type { BlobBucket } from "./store.js";

export interface Env {
  DB: D1Database;
  BLOBS: BlobBucket;
  MEDIARY_SYNC_REQUIRE_DEVICE?: string;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleSync(request, createD1Store(env.DB), env.BLOBS, undefined, {
      requireDeviceHeader: env.MEDIARY_SYNC_REQUIRE_DEVICE !== "0",
    });
  },
  scheduled(event: { scheduledTime: number }, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): void {
    ctx.waitUntil(maintain(createD1Store(env.DB), env.BLOBS, event.scheduledTime).catch(() => {
      throw new Error("Mediary Sync maintenance incomplete");
    }));
  },
};
