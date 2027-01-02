import { createHash } from "node:crypto";
import { renderAdminPage } from "./admin-html.js";
import { verifyAdminBearer } from "./auth.js";
import { createD1PulseDb, type D1Database } from "./db.js";
import {
  DAILY_CAP_SENTINEL_DIGEST,
  IsolateMinuteWriteFuse,
  IsolateRateLimiter,
  IsolateSnapshotDeduper,
  PULSE_IP_RATE_LIMIT_MAX,
  PULSE_IP_RATE_LIMIT_WINDOW_MS,
} from "./rate-limit.js";
import {
  addUtcDays,
  canonicalizePulsePayload,
  formatUtcDay,
  PULSE_MAX_BODY_BYTES,
  PULSE_RETENTION_DAYS,
  validatePulsePayload,
} from "./schema.js";

export interface PulseWorkerEnv {
  DB: D1Database;
  PULSE_ADMIN_TOKEN?: string;
  /** Hard emergency kill switch: when `"1"`, `POST /v1/pulse` returns `202` with 0 D1 calls. */
  PULSE_INGEST_DISABLED?: string;
}

export interface PulseExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface PulseHandlerOptions {
  now?: () => Date;
  rateLimiter?: IsolateRateLimiter;
  deduper?: IsolateSnapshotDeduper;
  writeFuse?: IsolateMinuteWriteFuse;
}

const defaultRateLimiter = new IsolateRateLimiter();
const defaultDeduper = new IsolateSnapshotDeduper();
const defaultWriteFuse = new IsolateMinuteWriteFuse();

const JSON_NO_STORE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
} as const;

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
  pretty = false,
): Response {
  return new Response(pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body), {
    status,
    headers: extraHeaders
      ? { ...JSON_NO_STORE_HEADERS, ...extraHeaders }
      : JSON_NO_STORE_HEADERS,
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    },
  });
}

class PayloadTooLargeError extends Error {
  override name = "PayloadTooLargeError";
}

async function readBoundedUtf8Body(request: Request, maxBytes: number): Promise<string> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null && rawLength.trim() !== "") {
    const parsedLength = Number(rawLength);
    if (!Number.isFinite(parsedLength) || parsedLength < 0 || parsedLength > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new PayloadTooLargeError();
    }
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new PayloadTooLargeError();
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

function parseWindowDays(url: URL): 7 | 30 | null {
  const raw = url.searchParams.get("days");
  if (raw === null || raw === "" || raw === "7") return 7;
  if (raw === "30") return 30;
  return null;
}

function wantsHtml(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("text/html");
}

export async function handlePulseRequest(
  request: Request,
  env: PulseWorkerEnv,
  options?: PulseHandlerOptions,
): Promise<Response> {
  const now = options?.now ? options.now() : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const url = new URL(request.url);
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

  if (pathname === "/robots.txt" && request.method === "GET") {
    return new Response("User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (pathname === "/v1/pulse") {
    if (request.method !== "POST") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    }

    // Circuit Breaker #1: Emergency hard kill switch (0 D1 calls, 0 body read).
    if (env.PULSE_INGEST_DISABLED?.trim() === "1") {
      await request.body?.cancel().catch(() => undefined);
      return jsonResponse({ ok: true, disabled: true }, 202);
    }

    // Circuit Breaker #2: Per-IP isolate memory rate limit (6 POSTs / 60 min / IP, max 5,000 buckets, 0 IP stored in D1).
    const clientIp = request.headers.get("CF-Connecting-IP")?.trim();
    if (clientIp) {
      const rateLimiter = options?.rateLimiter ?? defaultRateLimiter;
      const verdict = rateLimiter.check(
        clientIp,
        nowMs,
        PULSE_IP_RATE_LIMIT_MAX,
        PULSE_IP_RATE_LIMIT_WINDOW_MS,
      );
      if (!verdict.allowed) {
        await request.body?.cancel().catch(() => undefined);
        return jsonResponse(
          { error: "rate_limited", retryAfterSec: verdict.retryAfterSec },
          429,
          { "Retry-After": String(verdict.retryAfterSec) },
        );
      }
    }

    // Circuit Breaker #3: Strict 4 KiB streaming body cap (PULSE_MAX_BODY_BYTES = 4096).
    let rawBody: string;
    try {
      rawBody = await readBoundedUtf8Body(request, PULSE_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return jsonResponse({ error: "payload_too_large" }, 413);
      }
      return jsonResponse({ error: "invalid_encoding" }, 400);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    const validated = validatePulsePayload(parsedJson, {
      allowPreviewPlaceholder: false,
      referenceNow: now,
    });
    if (!validated.ok) {
      return jsonResponse({ error: "invalid_payload", reason: validated.reason }, 400);
    }

    // Circuit Breaker #4a: Per-isolate (installId, day) -> latestAcceptedDigest LRU dedup (max 5,000 entries -> 0 D1 calls).
    const canonical = canonicalizePulsePayload(validated.payload);
    const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
    const installDayKey = `${validated.payload.installId}:${validated.payload.day}`;
    const deduper = options?.deduper ?? defaultDeduper;
    const cachedDigest = deduper.get(installDayKey);
    if (cachedDigest === DAILY_CAP_SENTINEL_DIGEST) {
      return jsonResponse({ ok: true, throttled: true }, 202);
    }
    if (cachedDigest === digest) {
      return jsonResponse({ ok: true, deduped: true }, 202);
    }

    // Circuit Breaker #4b: Multi-tier per-isolate write fuse (30 D1 batches/min & 3,000/UTC day -> 0 D1 calls).
    const writeFuse = options?.writeFuse ?? defaultWriteFuse;
    if (!writeFuse.tryAcquire(nowMs)) {
      return jsonResponse({ ok: true, throttled: true }, 202);
    }

    const db = createD1PulseDb(env.DB);
    const { throttledByDailyCap } = await db.upsertDailyPulseBatch(validated.payload, nowIso);
    if (throttledByDailyCap) {
      deduper.record(installDayKey, DAILY_CAP_SENTINEL_DIGEST);
      return jsonResponse({ ok: true, throttled: true }, 202);
    }
    deduper.record(installDayKey, digest);
    return jsonResponse({ ok: true }, 202);
  }

  if (pathname === "/v1/admin/overview") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
    }
    if (!verifyAdminBearer(request, env.PULSE_ADMIN_TOKEN)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    const days = parseWindowDays(url);
    if (days === null) {
      return jsonResponse({ error: "invalid_days" }, 400);
    }
    const db = createD1PulseDb(env.DB);
    const report = await db.queryAdminOverview(days, formatUtcDay(now), nowIso);
    return jsonResponse(report, 200);
  }

  if (pathname === "/" || pathname === "/admin") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET" });
    }
    const hasAuthHeader = request.headers.has("authorization");
    if (hasAuthHeader) {
      if (!verifyAdminBearer(request, env.PULSE_ADMIN_TOKEN)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const days = parseWindowDays(url);
      if (days === null) {
        return jsonResponse({ error: "invalid_days" }, 400);
      }
      const db = createD1PulseDb(env.DB);
      const report = await db.queryAdminOverview(days, formatUtcDay(now), nowIso);
      if (wantsHtml(request)) {
        return htmlResponse(renderAdminPage(report));
      }
      return jsonResponse(report, 200, undefined, true);
    }

    if (wantsHtml(request)) {
      return htmlResponse(renderAdminPage(null));
    }
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  return jsonResponse({ error: "not_found" }, 404);
}

export async function runPulseRetentionSweep(
  env: PulseWorkerEnv,
  now: Date = new Date(),
): Promise<{ cutoffDay: string; deletedPulses: number; deletedDrives: number; deletedErrors: number }> {
  const cutoffDay = addUtcDays(formatUtcDay(now), -PULSE_RETENTION_DAYS);
  const db = createD1PulseDb(env.DB);
  const deleted = await db.pruneBeforeDay(cutoffDay);
  return { cutoffDay, ...deleted };
}

export default {
  async fetch(request: Request, env: PulseWorkerEnv, _ctx?: PulseExecutionContext): Promise<Response> {
    return handlePulseRequest(request, env);
  },
  async scheduled(
    _controller: { scheduledTime?: number },
    env: PulseWorkerEnv,
    ctx?: PulseExecutionContext,
  ): Promise<void> {
    const now =
      typeof _controller?.scheduledTime === "number"
        ? new Date(_controller.scheduledTime)
        : new Date();
    const task = runPulseRetentionSweep(env, now);
    if (ctx) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
