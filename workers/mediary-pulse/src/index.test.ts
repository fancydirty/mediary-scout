import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  MAX_DAILY_PULSE_UPDATES_PER_INSTALL,
  type AdminOverviewReport,
  type D1Database,
  type D1PreparedStatement,
} from "./db.js";
import workerDefault, {
  handlePulseRequest,
  runPulseRetentionSweep,
  type PulseWorkerEnv,
} from "./index.js";
import {
  IsolateMinuteWriteFuse,
  IsolateRateLimiter,
  IsolateSnapshotDeduper,
  MAX_D1_BATCHES_PER_ISOLATE_DAY,
  MAX_D1_BATCHES_PER_ISOLATE_MINUTE,
} from "./rate-limit.js";
import {
  PULSE_MAX_BODY_BYTES,
  PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID,
  type PulsePayloadV1,
} from "./schema.js";

const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const WRANGLER_JSONC = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

interface SqlSpyStats {
  totalCalls: number;
  batchCalls: number;
  standaloneReadQueries: string[];
  allQueries: string[];
}

interface BoundStatement extends D1PreparedStatement {
  readonly __sql: string;
  readonly __executeBatchItem: () => { results?: unknown[]; meta: { changes: number } };
}

function createSqliteD1(sqlite: Database.Database): {
  d1: D1Database;
  stats: SqlSpyStats;
  resetStats: () => void;
} {
  const stats: SqlSpyStats = {
    totalCalls: 0,
    batchCalls: 0,
    standaloneReadQueries: [],
    allQueries: [],
  };

  const d1: D1Database = {
    prepare(query: string): D1PreparedStatement {
      const stmt = sqlite.prepare(query);
      let bound: unknown[] = [];
      const api: BoundStatement = {
        __sql: query,
        __executeBatchItem() {
          stats.totalCalls += 1;
          stats.allQueries.push(query);
          if (stmt.reader) {
            return { results: stmt.all(...bound), meta: { changes: 0 } };
          }
          const info = stmt.run(...bound);
          return { results: [], meta: { changes: info.changes } };
        },
        bind(...values: unknown[]) {
          bound = values;
          return api;
        },
        async first<T>() {
          stats.totalCalls += 1;
          stats.allQueries.push(query);
          stats.standaloneReadQueries.push(query);
          return (stmt.get(...bound) as T | undefined) ?? null;
        },
        async all<T>() {
          stats.totalCalls += 1;
          stats.allQueries.push(query);
          stats.standaloneReadQueries.push(query);
          return { results: stmt.all(...bound) as T[] };
        },
        async run() {
          stats.totalCalls += 1;
          stats.allQueries.push(query);
          const info = stmt.run(...bound);
          return { meta: { changes: info.changes } };
        },
      };
      return api;
    },
    async batch(statements: D1PreparedStatement[]) {
      stats.batchCalls += 1;
      const runTx = sqlite.transaction((stmts: BoundStatement[]) =>
        stmts.map((s) => s.__executeBatchItem()),
      );
      return runTx(statements as BoundStatement[]);
    },
  };

  return {
    d1,
    stats,
    resetStats() {
      stats.totalCalls = 0;
      stats.batchCalls = 0;
      stats.standaloneReadQueries.length = 0;
      stats.allQueries.length = 0;
    },
  };
}

function freshFixture(adminToken = "super-secret-pulse-token") {
  const sqlite = new Database(":memory:");
  sqlite.exec(SCHEMA_SQL);
  const { d1, stats, resetStats } = createSqliteD1(sqlite);
  const env: PulseWorkerEnv = {
    DB: d1,
    PULSE_ADMIN_TOKEN: adminToken,
  };
  const rateLimiter = new IsolateRateLimiter();
  const deduper = new IsolateSnapshotDeduper();
  const writeFuse = new IsolateMinuteWriteFuse();
  let now = new Date("2027-01-02T08:00:00.000Z");

  const send = (req: Request) =>
    handlePulseRequest(req, env, {
      now: () => now,
      rateLimiter,
      deduper,
      writeFuse,
    });

  return {
    sqlite,
    env,
    stats,
    resetStats,
    rateLimiter,
    deduper,
    writeFuse,
    setNow(iso: string) {
      now = new Date(iso);
    },
    send,
  };
}

function validPayload(overrides: Partial<PulsePayloadV1> = {}): PulsePayloadV1 {
  return {
    schemaVersion: 1,
    installId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    day: "2027-01-02",
    appVersion: "v2027.01.02",
    platform: "docker-pg",
    arch: "x64",
    funnel: {
      driveProviders: ["pan115", "pikpak", "quark"],
      hasSearchConnector: true,
      hasLlmConfigured: true,
      hasSubtitleKey: false,
      libraryTitlesBucket: "21-100",
      trackedSeasonsBucket: "6-20",
      virtualEmbyEnabled: true,
      remoteAccessMode: "opentunnel",
      lanAuthEnabled: true,
      syncRole: "host",
      playbackSucceeded24h: true,
      acquisitionSucceeded24h: true,
      ...(overrides.funnel ?? {}),
    },
    errors: overrides.errors ?? [
      { subsystem: "drive_auth", code: "storage_frozen", count: 2 },
      { subsystem: "llm_agent", code: "rate_limited", count: 3 },
    ],
    ...overrides,
  };
}

function postPulse(body: unknown, ip = "203.0.113.10", extraHeaders?: Record<string, string>): Request {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://pulse.mediaryscout.app/v1/pulse", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": ip,
      ...extraHeaders,
    },
    body: text,
  });
}

describe("workers/mediary-pulse schema.sql & wrangler.jsonc invariants", () => {
  it("pins the real Cloudflare D1 UUID, cpu_ms=10 limit, workers_dev=false, and custom domain", () => {
    expect(WRANGLER_JSONC).toContain('"database_id": "6e5831c7-4178-468d-a897-94f9afca789c"');
    expect(WRANGLER_JSONC).toContain('"database_name": "mediary-pulse"');
    expect(WRANGLER_JSONC).toContain('"binding": "DB"');
    expect(WRANGLER_JSONC).toContain('"cpu_ms": 10');
    expect(WRANGLER_JSONC).toContain('"workers_dev": false');
    expect(WRANGLER_JSONC).toContain('"pattern": "pulse.mediaryscout.app"');
  });

  it("never stores any IP, User-Agent, CF-Ray, or free-text column in any SQLite table and keeps GLOB <= 50 bytes", () => {
    const { sqlite } = freshFixture();
    const tables = ["daily_pulses", "daily_pulse_drives", "daily_error_counts"];
    for (const table of tables) {
      const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      const names = cols.map((c) => c.name.toLowerCase());
      for (const forbidden of ["ip", "client_ip", "request_ip", "user_agent", "cf_ray", "message", "json", "payload"]) {
        expect(names, `${table} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
    expect(SCHEMA_SQL).not.toMatch(/BEGIN\s+TRANSACTION/i);
    expect(SCHEMA_SQL).not.toMatch(/^\s*SAVEPOINT\b/im);

    // Cloudflare D1 enforces SQLITE_MAX_LIKE_PATTERN_LENGTH = 50 bytes on GLOB / LIKE patterns.
    const globLiterals = [...SCHEMA_SQL.matchAll(/\b(?:GLOB|LIKE)\s+'([^']*)'/gi)].map((m) => m[1]!);
    expect(globLiterals.length).toBeGreaterThan(0);
    for (const pat of globLiterals) {
      expect(Buffer.byteLength(pat, "utf8"), `D1 50-byte GLOB limit exceeded: ${pat}`).toBeLessThanOrEqual(50);
    }
  });

  it("serves /robots.txt with Disallow: /", async () => {
    const fx = freshFixture();
    const res = await fx.send(new Request("https://pulse.mediaryscout.app/robots.txt"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("User-agent: *\nDisallow: /\n");
  });
});

describe("POST /v1/pulse — idempotent D1 upserts, atomic child gating, A->B->A rollback, and 4 billing circuit breakers", () => {
  it("executes 0 standalone first()/all() read RTTs (single d1.batch) and keeps DAU=1 + monotonic flags across updates", async () => {
    const fx = freshFixture();

    const p1 = validPayload({
      errors: [{ subsystem: "llm_agent", code: "rate_limited", count: 3 }],
    });
    const res1 = await fx.send(postPulse(p1, "198.51.100.1"));
    expect(res1.status).toBe(202);
    expect(await res1.json()).toEqual({ ok: true });
    expect(fx.stats.standaloneReadQueries).toEqual([]);
    expect(fx.stats.batchCalls).toBe(1);

    // Exact retry of identical snapshot -> short-circuited by in-memory LRU dedup with 0 D1 calls!
    fx.resetStats();
    for (let retry = 0; retry < 4; retry += 1) {
      const dupRes = await fx.send(postPulse(p1, `198.51.100.${10 + retry}`));
      expect(dupRes.status).toBe(202);
      expect(await dupRes.json()).toEqual({ ok: true, deduped: true });
    }
    expect(fx.stats.totalCalls).toBe(0);
    expect(fx.stats.batchCalls).toBe(0);

    // Evolved snapshot on the same day
    const p2 = validPayload({
      funnel: {
        ...p1.funnel,
        driveProviders: ["pan115", "pikpak", "uc"],
        playbackSucceeded24h: false,
      },
      errors: [{ subsystem: "llm_agent", code: "rate_limited", count: 5 }],
    });
    const res2 = await fx.send(postPulse(p2, "198.51.100.2"));
    expect(res2.status).toBe(202);
    expect(fx.stats.standaloneReadQueries).toEqual([]);
    expect(fx.stats.batchCalls).toBe(1);

    const storedPulse = fx.sqlite
      .prepare(`SELECT * FROM daily_pulses WHERE install_id = ? AND day = ?`)
      .get(p1.installId, p1.day) as Record<string, unknown>;
    expect(storedPulse.playback_succeeded_24h).toBe(1);
    expect(storedPulse.flush_count).toBe(2);

    const storedDrives = fx.sqlite
      .prepare(`SELECT provider FROM daily_pulse_drives WHERE day = ? AND install_id = ? ORDER BY provider ASC`)
      .all(p1.day, p1.installId) as Array<{ provider: string }>;
    expect(storedDrives.map((d) => d.provider)).toEqual(["pan115", "pikpak", "uc"]);

    const storedError = fx.sqlite
      .prepare(`SELECT count FROM daily_error_counts WHERE day = ? AND install_id = ? AND subsystem = 'llm_agent' AND code = 'rate_limited'`)
      .get(p1.day, p1.installId) as { count: number };
    expect(storedError.count).toBe(5);
  });

  it("supports same-day A -> B -> A state rollback without misclassifying the second A as deduped", async () => {
    const fx = freshFixture();

    const snapA = validPayload({
      funnel: {
        ...validPayload().funnel,
        driveProviders: ["pan115", "quark"],
        virtualEmbyEnabled: true,
      },
    });
    const snapB = validPayload({
      funnel: {
        ...validPayload().funnel,
        driveProviders: ["pikpak"],
        virtualEmbyEnabled: false,
      },
    });

    // 1. Send A
    const rA1 = await fx.send(postPulse(snapA, "198.51.100.31"));
    expect(await rA1.json()).toEqual({ ok: true });

    // 2. Send B (user toggled Virtual Emby off & changed drives)
    const rB = await fx.send(postPulse(snapB, "198.51.100.32"));
    expect(await rB.json()).toEqual({ ok: true });

    const afterB = fx.sqlite
      .prepare(`SELECT virtual_emby_enabled FROM daily_pulses WHERE install_id = ? AND day = ?`)
      .get(snapA.installId, snapA.day) as { virtual_emby_enabled: number };
    expect(afterB.virtual_emby_enabled).toBe(0);

    // 3. Send A again (user reverted back to A on the same day) -> MUST write back A, NOT return deduped!
    const rA2 = await fx.send(postPulse(snapA, "198.51.100.33"));
    expect(await rA2.json()).toEqual({ ok: true });

    const afterA2 = fx.sqlite
      .prepare(`SELECT virtual_emby_enabled, flush_count FROM daily_pulses WHERE install_id = ? AND day = ?`)
      .get(snapA.installId, snapA.day) as { virtual_emby_enabled: number; flush_count: number };
    expect(afterA2.virtual_emby_enabled).toBe(1);
    expect(afterA2.flush_count).toBe(3);

    const drivesAfterA2 = fx.sqlite
      .prepare(`SELECT provider FROM daily_pulse_drives WHERE day = ? AND install_id = ? ORDER BY provider ASC`)
      .all(snapA.day, snapA.installId) as Array<{ provider: string }>;
    expect(drivesAfterA2.map((d) => d.provider)).toEqual(["pan115", "quark"]);

    // 4. Consecutive duplicate A -> now deduped with 0 D1 calls
    fx.resetStats();
    const rA3 = await fx.send(postPulse(snapA, "198.51.100.34"));
    expect(await rA3.json()).toEqual({ ok: true, deduped: true });
    expect(fx.stats.batchCalls).toBe(0);
  });

  it("atomically freezes daily_pulses, daily_pulse_drives, and daily_error_counts at flush #24 across 26+ distinct snapshots (even across cold isolates)", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const { d1, stats, resetStats } = createSqliteD1(sqlite);
    const env: PulseWorkerEnv = { DB: d1, PULSE_ADMIN_TOKEN: "tok" };
    // Allow high fuse cap so we directly exercise the per-(install_id, day) 24-flush DB cap
    const fuse = new IsolateMinuteWriteFuse(100, 1000);
    const now = new Date("2027-01-02T10:00:00.000Z");

    expect(MAX_DAILY_PULSE_UPDATES_PER_INSTALL).toBe(24);

    // Send 24 distinct snapshots (1..24) -> all accepted
    for (let i = 1; i <= 24; i += 1) {
      const res = await handlePulseRequest(
        postPulse(
          validPayload({
            appVersion: i === 24 ? "v2027.01.02.24" : "v2027.01.02",
            funnel: {
              ...validPayload().funnel,
              driveProviders: i === 24 ? ["pan115", "quark"] : ["pan115"],
              virtualEmbyEnabled: i === 24,
            },
            errors: [{ subsystem: "updater", code: "timeout", count: i }],
          }),
          `198.51.101.${i}`,
        ),
        env,
        { now: () => now, deduper: new IsolateSnapshotDeduper(), writeFuse: fuse },
      );
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true });
    }

    // Snapshot #25 & #26 from fresh cold-isolate dedupers try to mutate appVersion, drives, and errors!
    for (const attempt of [25, 26, 27]) {
      resetStats();
      const res = await handlePulseRequest(
        postPulse(
          validPayload({
            appVersion: "dev",
            funnel: {
              ...validPayload().funnel,
              driveProviders: ["pikpak", "tianyi", "uc"],
              virtualEmbyEnabled: false,
            },
            errors: [
              { subsystem: "drive_auth", code: "storage_frozen", count: 999 },
              { subsystem: "updater", code: "timeout", count: 999 },
            ],
          }),
          `198.51.101.${attempt}`,
        ),
        env,
        { now: () => now, deduper: new IsolateSnapshotDeduper(), writeFuse: fuse },
      );
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, throttled: true });
      expect(stats.standaloneReadQueries).toEqual([]);
      expect(stats.batchCalls).toBe(1);
    }

    // Parent table business columns remain strictly frozen at flush #24 (with sentinel flush_count = 25)
    const parentRow = sqlite
      .prepare(`SELECT app_version, drive_count, virtual_emby_enabled, flush_count FROM daily_pulses`)
      .get() as Record<string, unknown>;
    expect(parentRow).toEqual({
      app_version: "v2027.01.02.24",
      drive_count: 2,
      virtual_emby_enabled: 1,
      flush_count: 25,
    });

    // Child drives remain strictly frozen at flush #24 (["pan115", "quark"], NOT overwritten by ["pikpak", "tianyi", "uc"])
    const childDrives = (
      sqlite.prepare(`SELECT provider FROM daily_pulse_drives ORDER BY provider ASC`).all() as Array<{
        provider: string;
      }>
    ).map((r) => r.provider);
    expect(childDrives).toEqual(["pan115", "quark"]);

    // Child errors remain strictly frozen at flush #24 (count = 24, zero drive_auth:storage_frozen row added!)
    const childErrors = sqlite
      .prepare(`SELECT subsystem, code, count FROM daily_error_counts ORDER BY subsystem ASC, code ASC`)
      .all();
    expect(childErrors).toEqual([{ subsystem: "updater", code: "timeout", count: 24 }]);
  });

  it("Circuit Breaker #1: PULSE_INGEST_DISABLED='1' returns 202 { ok: true, disabled: true } with 0 D1 calls", async () => {
    const fx = freshFixture();
    fx.env.PULSE_INGEST_DISABLED = "1";
    const res = await fx.send(postPulse(validPayload(), "203.0.113.99"));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, disabled: true });
    expect(fx.stats.totalCalls).toBe(0);
    expect(fx.stats.batchCalls).toBe(0);
  });

  it("Circuit Breaker #2: enforces 6 POSTs per 60 minutes per IP in memory with Retry-After and 0 D1 calls on 429", async () => {
    const fx = freshFixture();
    const ip = "203.0.113.55";
    for (let i = 1; i <= 6; i += 1) {
      const res = await fx.send(
        postPulse(
          validPayload({
            errors: [{ subsystem: "updater", code: "timeout", count: i }],
          }),
          ip,
        ),
      );
      expect(res.status).toBe(202);
    }

    fx.resetStats();
    const blocked = await fx.send(
      postPulse(
        validPayload({
          errors: [{ subsystem: "updater", code: "timeout", count: 99 }],
        }),
        ip,
      ),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(fx.stats.totalCalls).toBe(0);
    expect(fx.stats.batchCalls).toBe(0);

    const dump = JSON.stringify(
      fx.sqlite.prepare(`SELECT * FROM daily_pulses`).all(),
    );
    expect(dump).not.toContain(ip);

    // Advance 60 minutes + 1s -> allowed again
    fx.setNow("2027-01-02T09:00:01.000Z");
    const afterWindow = await fx.send(
      postPulse(
        validPayload({
          errors: [{ subsystem: "updater", code: "timeout", count: 7 }],
        }),
        ip,
      ),
    );
    expect(afterWindow.status).toBe(202);
  });

  it("Circuit Breaker #3: enforces strict 4096-byte (4 KiB) streaming body cap -> 413 with 0 D1 calls", async () => {
    const fx = freshFixture();
    expect(PULSE_MAX_BODY_BYTES).toBe(4096);

    const oversizedChunk = new TextEncoder().encode("{" + " ".repeat(4100) + "}");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk.subarray(0, 2000));
        controller.enqueue(oversizedChunk.subarray(2000));
        controller.close();
      },
    });
    const req = new Request("https://pulse.mediaryscout.app/v1/pulse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await fx.send(req);
    expect(res.status).toBe(413);
    expect(fx.stats.totalCalls).toBe(0);
  });

  it("Circuit Breaker #4: enforces multi-tier isolate write fuse (30 batches/min & 3,000 batches/UTC day) with 0 D1 calls when tripped", async () => {
    expect(MAX_D1_BATCHES_PER_ISOLATE_MINUTE).toBe(30);
    expect(MAX_D1_BATCHES_PER_ISOLATE_DAY).toBe(3_000);
    const defaultFuse = new IsolateMinuteWriteFuse();
    expect(defaultFuse["maxBatchesPerMinute"]).toBe(30);
    expect(defaultFuse["maxBatchesPerDay"]).toBe(3_000);

    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const { d1, stats, resetStats } = createSqliteD1(sqlite);
    // Test minute cap = 2 and daily cap = 3 across minute rollover + UTC day rollover
    const fuse = new IsolateMinuteWriteFuse(2, 3);
    const env: PulseWorkerEnv = { DB: d1, PULSE_ADMIN_TOKEN: "tok" };
    let now = new Date("2027-01-02T08:00:00.000Z");

    for (let i = 1; i <= 2; i += 1) {
      const r = await handlePulseRequest(
        postPulse(
          validPayload({ installId: `f47ac10b-58cc-4372-a567-0e02b2c3d40${i}` }),
          `192.0.2.${i}`,
        ),
        env,
        { now: () => now, writeFuse: fuse },
      );
      expect(await r.json()).toEqual({ ok: true });
    }

    // 3rd request in same minute -> tripped by minute fuse (0 D1 calls)
    resetStats();
    const minThrottled = await handlePulseRequest(
      postPulse(
        validPayload({ installId: "f47ac10b-58cc-4372-a567-0e02b2c3d499" }),
        "192.0.2.99",
      ),
      env,
      { now: () => now, writeFuse: fuse },
    );
    expect(minThrottled.status).toBe(202);
    expect(await minThrottled.json()).toEqual({ ok: true, throttled: true });
    expect(stats.totalCalls).toBe(0);
    expect(stats.batchCalls).toBe(0);

    // Advance 61 seconds (next minute, same UTC day): 3rd daily write succeeds, 4th trips daily fuse!
    now = new Date("2027-01-02T08:01:01.000Z");
    const thirdDaily = await handlePulseRequest(
      postPulse(
        validPayload({ installId: "f47ac10b-58cc-4372-a567-0e02b2c3d403" }),
        "192.0.2.3",
      ),
      env,
      { now: () => now, writeFuse: fuse },
    );
    expect(await thirdDaily.json()).toEqual({ ok: true });

    // Even in another minute on the same UTC day, daily cap = 3 blocks with 0 D1 calls
    now = new Date("2027-01-02T09:05:00.000Z");
    resetStats();
    const dayThrottled = await handlePulseRequest(
      postPulse(
        validPayload({ installId: "f47ac10b-58cc-4372-a567-0e02b2c3d404" }),
        "192.0.2.4",
      ),
      env,
      { now: () => now, writeFuse: fuse },
    );
    expect(await dayThrottled.json()).toEqual({ ok: true, throttled: true });
    expect(stats.totalCalls).toBe(0);
    expect(stats.batchCalls).toBe(0);

    // Next UTC day resets daily counter
    now = new Date("2027-01-03T00:00:05.000Z");
    const nextDayOk = await handlePulseRequest(
      postPulse(
        validPayload({
          installId: "f47ac10b-58cc-4372-a567-0e02b2c3d405",
          day: "2027-01-03",
        }),
        "192.0.2.5",
      ),
      env,
      { now: () => now, writeFuse: fuse },
    );
    expect(await nextDayOk.json()).toEqual({ ok: true });
  });

  it("rejects unknown fields, preview placeholder UUID, free-text error strings, unsorted drives, and out-of-window days with 400", async () => {
    const fx = freshFixture();

    const cases: Array<[string, unknown]> = [
      ["extra top-level field", { ...validPayload(), ip: "1.2.3.4" }],
      ["extra funnel field", { ...validPayload(), funnel: { ...validPayload().funnel, movieTitle: "Inception" } }],
      ["extra error message", { ...validPayload(), errors: [{ subsystem: "playback", code: "timeout", count: 1, message: "stack trace" }] }],
      ["preview placeholder UUID", validPayload({ installId: PULSE_PREVIEW_PLACEHOLDER_INSTALL_ID })],
      ["unsorted driveProviders", validPayload({ funnel: { ...validPayload().funnel, driveProviders: ["quark", "pan115"] } })],
      ["duplicate driveProviders", validPayload({ funnel: { ...validPayload().funnel, driveProviders: ["pan115", "pan115"] } })],
      ["historical backfill day", validPayload({ day: "2026-12-20" })],
      ["future day", validPayload({ day: "2027-01-05" })],
      ["impossible calendar day", validPayload({ day: "2027-02-29" })],
      ["arbitrary appVersion string", validPayload({ appVersion: "custom-leak-string-1.0" })],
    ];

    for (const [idx, [label, bad]] of cases.entries()) {
      const res = await fx.send(postPulse(bad, `198.51.100.${50 + idx}`));
      expect(res.status, label).toBe(400);
    }
    expect(fx.stats.totalCalls).toBe(0);
  });
});

describe("Admin auth (timingSafeEqual), cumulative monotonic 7-step funnel math, and 90-day retention sweep", () => {
  it("enforces constant-time Bearer auth (empty secret, wrong length, 1-bit flip all 401) and serves unlocked shell vs JSON/SSR HTML", async () => {
    const fx = freshFixture("correct-horse-battery-staple");

    const noSecretRes = await handlePulseRequest(
      new Request("https://pulse.mediaryscout.app/v1/admin/overview", {
        headers: { Authorization: "Bearer " },
      }),
      { DB: fx.env.DB },
    );
    expect(noSecretRes.status).toBe(401);

    for (const badAuth of [
      "Bearer short",
      "Bearer correct-horse-battery-staplX",
      "Basic YWRtaW46cGFzcw==",
    ]) {
      const r1 = await fx.send(
        new Request("https://pulse.mediaryscout.app/v1/admin/overview", {
          headers: { Authorization: badAuth },
        }),
      );
      expect(r1.status).toBe(401);

      const r2 = await fx.send(
        new Request("https://pulse.mediaryscout.app/admin", {
          headers: { Authorization: badAuth, Accept: "text/html" },
        }),
      );
      expect(r2.status).toBe(401);
    }

    const shellRes = await fx.send(
      new Request("https://pulse.mediaryscout.app/admin", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('content="noindex, nofollow, noarchive"');
    expect(shellHtml).toContain("const INITIAL = null;");

    const curlUnauth = await fx.send(new Request("https://pulse.mediaryscout.app/"));
    expect(curlUnauth.status).toBe(401);
  });

  it("computes monotonically non-increasing cumulative 7-step funnel (0 <= pctOfPrevious <= 100) even with non-intersecting installs", async () => {
    const fx = freshFixture("admin-tok");

    // Seed 3 distinct opt-in installs:
    // - Install A: full 7-step funnel completed
    // - Install B: drive connected ONLY (no search, no LLM, no library)
    // - Install C: NON-INTERSECTING install (configured custom LLM & library via factory free-preset without search connector,
    //              and played an existing file without 24h acquisition!). Under independent sums this used to make
    //              llm_configured > search_configured (pctOfPrevious > 100%), which cumulative intersection prevents!
    const installA = "11111111-1111-4111-8111-111111111111";
    const installB = "22222222-2222-4222-8222-222222222222";
    const installC = "44444444-4444-4444-8444-444444444444";

    fx.setNow("2027-01-01T12:00:00.000Z");
    await fx.send(
      postPulse(
        validPayload({
          installId: installA,
          day: "2027-01-01",
          funnel: {
            driveProviders: ["pan115", "pikpak"],
            hasSearchConnector: true,
            hasLlmConfigured: true,
            hasSubtitleKey: true,
            libraryTitlesBucket: "6-20",
            trackedSeasonsBucket: "1-5",
            virtualEmbyEnabled: true,
            remoteAccessMode: "tailscale",
            lanAuthEnabled: true,
            syncRole: "host",
            playbackSucceeded24h: true,
            acquisitionSucceeded24h: true,
          },
          errors: [{ subsystem: "search_connector", code: "timeout", count: 4 }],
        }),
        "198.51.100.21",
      ),
    );

    fx.setNow("2027-01-02T12:00:00.000Z");
    await fx.send(
      postPulse(
        validPayload({
          installId: installB,
          day: "2027-01-02",
          appVersion: "2026.1228.0",
          platform: "windows",
          arch: "x64",
          funnel: {
            driveProviders: ["pikpak"],
            hasSearchConnector: false,
            hasLlmConfigured: false,
            hasSubtitleKey: false,
            libraryTitlesBucket: "0",
            trackedSeasonsBucket: "0",
            virtualEmbyEnabled: false,
            remoteAccessMode: "none",
            lanAuthEnabled: false,
            syncRole: "standalone",
            playbackSucceeded24h: false,
            acquisitionSucceeded24h: false,
          },
          errors: [{ subsystem: "search_connector", code: "timeout", count: 1 }],
        }),
        "198.51.100.22",
      ),
    );

    await fx.send(
      postPulse(
        validPayload({
          installId: installC,
          day: "2027-01-02",
          appVersion: "v2027.01.02",
          platform: "macos",
          arch: "arm64",
          funnel: {
            driveProviders: ["quark"],
            hasSearchConnector: false, // skipped step 3!
            hasLlmConfigured: true,
            hasSubtitleKey: true,
            libraryTitlesBucket: "1-5",
            trackedSeasonsBucket: "1-5",
            virtualEmbyEnabled: false,
            remoteAccessMode: "none",
            lanAuthEnabled: false,
            syncRole: "viewer",
            playbackSucceeded24h: true,
            acquisitionSucceeded24h: false,
          },
          errors: [],
        }),
        "198.51.100.23",
      ),
    );

    const overviewRes = await fx.send(
      new Request("https://pulse.mediaryscout.app/v1/admin/overview?days=7", {
        headers: { Authorization: "Bearer admin-tok" },
      }),
    );
    expect(overviewRes.status).toBe(200);
    const report = (await overviewRes.json()) as AdminOverviewReport;

    expect(report.summary).toEqual({
      activeInstalls: 3,
      dauToday: 2,
      dauYesterday: 1,
    });
    expect(
      report.funnel.map((f) => [f.step, f.installs, f.pctOfTotal, f.pctOfPrevious]),
    ).toEqual([
      ["active_opt_in", 3, 100, 100],
      ["drive_connected", 3, 100, 100],
      ["search_configured", 1, 33.3, 33.3],
      ["llm_configured", 1, 33.3, 100],
      ["library_populated", 1, 33.3, 100],
      ["acquisition_succeeded", 1, 33.3, 100],
      ["playback_succeeded", 1, 33.3, 100],
    ]);
    for (let idx = 1; idx < report.funnel.length; idx += 1) {
      expect(report.funnel[idx]!.installs).toBeLessThanOrEqual(report.funnel[idx - 1]!.installs);
      expect(report.funnel[idx]!.pctOfPrevious).toBeGreaterThanOrEqual(0);
      expect(report.funnel[idx]!.pctOfPrevious).toBeLessThanOrEqual(100);
    }

    // Independent feature adoption still reflects Install C's subtitle key & tracked seasons!
    expect(report.featureAdoption.subtitleKeyConfigured).toEqual({ installs: 2, pct: 66.7 });
    expect(report.featureAdoption.trackedSeasonsActive).toEqual({ installs: 2, pct: 66.7 });

    expect(report.drives).toEqual([
      { provider: "pikpak", installs: 2, pct: 66.7 },
      { provider: "pan115", installs: 1, pct: 33.3 },
      { provider: "quark", installs: 1, pct: 33.3 },
    ]);
    expect(report.topErrors).toEqual([
      {
        subsystem: "search_connector",
        code: "timeout",
        totalCount: 5,
        affectedInstalls: 2,
      },
    ]);

    const rootCurl = await fx.send(
      new Request("https://pulse.mediaryscout.app/?days=30", {
        headers: { Authorization: "Bearer admin-tok", Accept: "*/*" },
      }),
    );
    expect(rootCurl.status).toBe(200);
    expect(((await rootCurl.json()) as AdminOverviewReport).windowDays).toBe(30);
  });

  it("prunes rows strictly older than 90 UTC days during scheduled() retention sweep", async () => {
    const fx = freshFixture();
    const id = "33333333-3333-4333-8333-333333333333";
    for (const day of ["2026-10-03", "2026-10-04"]) {
      fx.sqlite
        .prepare(
          `INSERT INTO daily_pulses (
            install_id, day, schema_version, app_version, platform, arch,
            drive_count, has_search_connector, has_llm_configured, has_subtitle_key,
            library_titles_bucket, tracked_seasons_bucket, virtual_emby_enabled,
            remote_access_mode, lan_auth_enabled, sync_role,
            playback_succeeded_24h, acquisition_succeeded_24h,
            flush_count, first_seen_at, updated_at
          ) VALUES (?, ?, 1, 'v2026.10.02', 'macos', 'arm64', 1, 0, 0, 0, '0', '0', 0, 'none', 0, 'standalone', 0, 0, 1, ?, ?)`,
        )
        .run(id, day, `${day}T00:00:00Z`, `${day}T00:00:00Z`);
      fx.sqlite
        .prepare(`INSERT INTO daily_pulse_drives (day, install_id, provider) VALUES (?, ?, 'pikpak')`)
        .run(day, id);
      fx.sqlite
        .prepare(
          `INSERT INTO daily_error_counts (day, subsystem, code, install_id, count, updated_at) VALUES (?, 'updater', 'timeout', ?, 1, ?)`,
        )
        .run(day, id, `${day}T00:00:00Z`);
    }

    const waited: Array<Promise<unknown>> = [];
    await workerDefault.scheduled(
      { scheduledTime: Date.parse("2027-01-02T04:15:00.000Z") },
      fx.env,
      { waitUntil: (p) => waited.push(p) },
    );
    await Promise.all(waited);

    const remainingDays = (
      fx.sqlite.prepare(`SELECT day FROM daily_pulses ORDER BY day ASC`).all() as Array<{ day: string }>
    ).map((r) => r.day);
    expect(remainingDays).toEqual(["2026-10-04"]);

    const remainingDriveDays = (
      fx.sqlite.prepare(`SELECT day FROM daily_pulse_drives`).all() as Array<{ day: string }>
    ).map((r) => r.day);
    expect(remainingDriveDays).toEqual(["2026-10-04"]);

    const remainingErrorDays = (
      fx.sqlite.prepare(`SELECT day FROM daily_error_counts`).all() as Array<{ day: string }>
    ).map((r) => r.day);
    expect(remainingErrorDays).toEqual(["2026-10-04"]);

    const sweep2 = await runPulseRetentionSweep(fx.env, new Date("2027-01-03T04:15:00.000Z"));
    expect(sweep2).toEqual({
      cutoffDay: "2026-10-05",
      deletedPulses: 1,
      deletedDrives: 1,
      deletedErrors: 1,
    });
  });
});
