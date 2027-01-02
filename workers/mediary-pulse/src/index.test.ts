import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { AdminOverviewReport, D1Database, D1PreparedStatement } from "./db.js";
import workerDefault, {
  handlePulseRequest,
  runPulseRetentionSweep,
  type PulseWorkerEnv,
} from "./index.js";
import {
  IsolateMinuteWriteFuse,
  IsolateRateLimiter,
  IsolateSnapshotDeduper,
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
  selectQueries: string[];
  allQueries: string[];
}

interface BoundStatement extends D1PreparedStatement {
  readonly __sql: string;
  readonly __executeRun: () => { meta: { changes: number } };
}

function createSqliteD1(sqlite: Database.Database): { d1: D1Database; stats: SqlSpyStats; resetStats: () => void } {
  const stats: SqlSpyStats = {
    totalCalls: 0,
    batchCalls: 0,
    selectQueries: [],
    allQueries: [],
  };
  const recordSql = (sql: string) => {
    stats.totalCalls += 1;
    stats.allQueries.push(sql);
    if (/\bSELECT\b/i.test(sql)) {
      stats.selectQueries.push(sql);
    }
  };

  const d1: D1Database = {
    prepare(query: string): D1PreparedStatement {
      const stmt = sqlite.prepare(query);
      let bound: unknown[] = [];
      const api: BoundStatement = {
        __sql: query,
        __executeRun() {
          recordSql(query);
          const info = stmt.run(...bound);
          return { meta: { changes: info.changes } };
        },
        bind(...values: unknown[]) {
          bound = values;
          return api;
        },
        async first<T>() {
          recordSql(query);
          return (stmt.get(...bound) as T | undefined) ?? null;
        },
        async all<T>() {
          recordSql(query);
          return { results: stmt.all(...bound) as T[] };
        },
        async run() {
          return api.__executeRun();
        },
      };
      return api;
    },
    async batch(statements: D1PreparedStatement[]) {
      stats.batchCalls += 1;
      const runTx = sqlite.transaction((stmts: BoundStatement[]) =>
        stmts.map((s) => s.__executeRun()),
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
      stats.selectQueries.length = 0;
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

  it("never stores any IP, User-Agent, CF-Ray, or free-text column in any SQLite table", () => {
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
});

describe("POST /v1/pulse — idempotent D1 upserts, zero SELECTs, and 4 billing circuit breakers", () => {
  it("executes ZERO SELECT queries on D1 during POST /v1/pulse and keeps DAU=1 + monotonic flags across updates", async () => {
    const fx = freshFixture();

    // Flush 1: initial day snapshot with playbackSucceeded24h=true, errors count=3
    const p1 = validPayload({
      errors: [{ subsystem: "llm_agent", code: "rate_limited", count: 3 }],
    });
    const res1 = await fx.send(postPulse(p1, "198.51.100.1"));
    expect(res1.status).toBe(202);
    expect(await res1.json()).toEqual({ ok: true });
    expect(fx.stats.selectQueries).toEqual([]);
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

    // Evolved snapshot on the same day: playbackSucceeded24h false in payload must NOT regress stored 1 -> 0,
    // error count=2 must NOT overwrite 3 -> 2 (MAX semantics), error count=5 advances 3 -> 5, drives updated to include pikpak+uc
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
    expect(fx.stats.selectQueries).toEqual([]);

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

    // Ensure IP string is nowhere in SQLite dump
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

    // Oversized stream without Content-Length header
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

  it("Circuit Breaker #4: global per-isolate minute write fuse (120 D1 batches/min) returns 202 throttled with 0 D1 calls", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const { d1, stats, resetStats } = createSqliteD1(sqlite);
    const fuse = new IsolateMinuteWriteFuse(3); // test with cap=3, default verified separately
    expect(new IsolateMinuteWriteFuse()["maxBatchesPerMinute"]).toBe(120);

    const env: PulseWorkerEnv = { DB: d1, PULSE_ADMIN_TOKEN: "tok" };
    const now = new Date("2027-01-02T08:00:00.000Z");

    for (let i = 1; i <= 3; i += 1) {
      const r = await handlePulseRequest(
        postPulse(
          validPayload({
            installId: `f47ac10b-58cc-4372-a567-0e02b2c3d40${i}`,
          }),
          `192.0.2.${i}`,
        ),
        env,
        { now: () => now, writeFuse: fuse },
      );
      expect(r.status).toBe(202);
      expect(await r.json()).toEqual({ ok: true });
    }

    resetStats();
    const throttled = await handlePulseRequest(
      postPulse(
        validPayload({
          installId: "f47ac10b-58cc-4372-a567-0e02b2c3d499",
        }),
        "192.0.2.99",
      ),
      env,
      { now: () => now, writeFuse: fuse },
    );
    expect(throttled.status).toBe(202);
    expect(await throttled.json()).toEqual({ ok: true, throttled: true });
    expect(stats.totalCalls).toBe(0);
    expect(stats.batchCalls).toBe(0);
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

describe("Admin auth (timingSafeEqual), 7-step funnel math, and 90-day retention sweep", () => {
  it("enforces constant-time Bearer auth (empty secret, wrong length, 1-bit flip all 401) and serves unlocked shell vs JSON/SSR HTML", async () => {
    const fx = freshFixture("correct-horse-battery-staple");

    // Empty secret fails closed
    const noSecretRes = await handlePulseRequest(
      new Request("https://pulse.mediaryscout.app/v1/admin/overview", {
        headers: { Authorization: "Bearer " },
      }),
      { DB: fx.env.DB },
    );
    expect(noSecretRes.status).toBe(401);

    // Wrong length & 1-char flip fail with 401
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

    // Browser visiting /admin without Authorization gets zero-data unlock shell with noindex
    const shellRes = await fx.send(
      new Request("https://pulse.mediaryscout.app/admin", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('content="noindex, nofollow, noarchive"');
    expect(shellHtml).toContain("const INITIAL = null;");

    // Non-HTML request to / without Authorization gets 401
    const curlUnauth = await fx.send(new Request("https://pulse.mediaryscout.app/"));
    expect(curlUnauth.status).toBe(401);
  });

  it("computes accurate 7-step activation funnel percentages, pikpak drive penetration, and error blast radius", async () => {
    const fx = freshFixture("admin-tok");

    // Seed 2 distinct opt-in installs across yesterday & today
    const installA = "11111111-1111-4111-8111-111111111111"; // full funnel including pikpak
    const installB = "22222222-2222-4222-8222-222222222222"; // fresh install: drive connected only, no search/llm/library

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

    const overviewRes = await fx.send(
      new Request("https://pulse.mediaryscout.app/v1/admin/overview?days=7", {
        headers: { Authorization: "Bearer admin-tok" },
      }),
    );
    expect(overviewRes.status).toBe(200);
    const report = (await overviewRes.json()) as AdminOverviewReport;

    expect(report.summary).toEqual({
      activeInstalls: 2,
      dauToday: 1,
      dauYesterday: 1,
    });
    expect(report.funnel.map((f: { step: string; installs: number; pctOfTotal: number }) => [
      f.step,
      f.installs,
      f.pctOfTotal,
    ])).toEqual([
      ["active_opt_in", 2, 100],
      ["drive_connected", 2, 100],
      ["search_configured", 1, 50],
      ["llm_configured", 1, 50],
      ["library_populated", 1, 50],
      ["acquisition_succeeded", 1, 50],
      ["playback_succeeded", 1, 50],
    ]);
    expect(report.drives).toEqual([
      { provider: "pikpak", installs: 2, pct: 100 },
      { provider: "pan115", installs: 1, pct: 50 },
    ]);
    expect(report.topErrors).toEqual([
      {
        subsystem: "search_connector",
        code: "timeout",
        totalCount: 5,
        affectedInstalls: 2,
      },
    ]);

    // Curl on root `/` with Bearer token returns the same JSON directly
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
    // Insert an old row directly at 91 days before 2027-01-02 -> 2026-10-03, and a boundary row at 90 days -> 2026-10-04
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

    // Verify runPulseRetentionSweep return metrics too
    const sweep2 = await runPulseRetentionSweep(fx.env, new Date("2027-01-03T04:15:00.000Z"));
    expect(sweep2).toEqual({
      cutoffDay: "2026-10-05",
      deletedPulses: 1,
      deletedDrives: 1,
      deletedErrors: 1,
    });
  });
});
