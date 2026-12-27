import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import fc from "fast-check";
import pg, { type Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeWorkflowPostgresSchema, WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY } from "./postgres.js";
import { MEDIARY_WORKFLOW_TABLES } from "./postgres-v1-snapshot.js";

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL("../../../scripts/restore-v2-snapshot.mjs", import.meta.url));
const restore = (...args: string[]) => execFile(process.execPath, [cli, ...args]);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mediary-pre-v2-"));
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dir);
  vi.stubEnv("MEDIA_TRACK_V2_MIGRATION_BACKUP", "1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function legacyPool(
  body: string[][],
  opts?: { mediaSchema?: string | null; accountsSchema?: string | null; currentSchema?: string | null },
) {
  const commands: string[] = [];
  const mediaSchema = opts && "mediaSchema" in opts ? opts.mediaSchema : "public";
  const accountsSchema = opts && "accountsSchema" in opts ? opts.accountsSchema : "public";
  const currentSchema = opts && "currentSchema" in opts ? opts.currentSchema : "public";
  let legacy = true, position = 0;
  const client = {
    async query(query: string | { text: string }, args?: unknown[]) {
      const text = typeof query === "string" ? query : query.text;
      commands.push(text.trim());
      if (text.includes("pg_advisory_xact_lock")) expect(args).toEqual([WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY]);
      if (text.includes("to_regclass('media_titles')")) {
        return {
          rows: legacy
            ? [{ mediaTitlesSchema: mediaSchema, accountsSchema, currentSchema }]
            : [{ mediaTitlesSchema: null, accountsSchema: null, currentSchema }],
        };
      }
      if (text.includes("relname = 'sync_state'")) return { rows: legacy ? [] : [{ "?column?": 1 }] };
      if (text.includes("FROM pg_class") && !text.includes("pg_attribute")) {
        expect(text).toContain("ANY($2::text[])");
        expect(args?.[1]).toEqual(MEDIARY_WORKFLOW_TABLES);
        return { rows: [{ name: "media_titles" }] };
      }
      if (text.includes("pg_attribute") && !text.includes("CREATE TABLE")) {
        expect(text).toContain("to_jsonb(i)->>'indnullsnotdistinct'");
        expect(text).not.toContain("i.indnullsnotdistinct");
        expect(text).toContain("ANY($2::text[])");
        return { rows: [{
          name: "media_titles", unsupported: false,
          columns: ["id", "payload"].map((name, i) => ({ name, type: i ? "jsonb" : "text", notNull: true, defaultValue: null })),
          indexes: [{ name: "media_titles_pkey", kind: "primary", columns: [{ name: "id", desc: false, nullsFirst: false }] }],
        }] };
      }
      if (text.startsWith("FETCH")) {
        const rows = body.slice(position, position + 64);
        position += rows.length;
        return { rows };
      }
      if (text === "COMMIT") legacy = false;
      return { rows: [] };
    },
    release: vi.fn(),
  };
  return { pool: { connect: async () => client } as unknown as Pool, commands, client };
}

describe("pre-v2 snapshot boundary", () => {
  it("takes the lock, writes a private verifiable file before DDL and marks only the first upgrade", async () => {
    const { pool, commands, client } = legacyPool([["t", '{"n":9223372036854775807}']]);
    await initializeWorkflowPostgresSchema(pool);
    await initializeWorkflowPostgresSchema(pool);
    expect(commands.slice(0, 2)).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock($1)"]);
    const ddl = commands.findIndex(c => c.startsWith("CREATE TABLE"));
    const lock = commands.findIndex(c => c.startsWith("LOCK TABLE"));
    const fetch = commands.findIndex(c => c.startsWith("FETCH"));
    expect(lock).toBeGreaterThan(1);
    expect(fetch).toBeGreaterThan(lock);
    expect(ddl).toBeGreaterThan(fetch);
    const marker = commands.filter(c => c.includes("mediary_v2_upgraded_from_v1"));
    expect(marker).toHaveLength(1);
    expect(commands.indexOf(marker[0]!)).toBe(ddl + 1);
    expect(commands[ddl + 2]).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(2);
    const folder = join(dir, "backups");
    const files = await readdir(folder);
    expect(files).toEqual([expect.stringMatching(/^pre-v2-public-.+\.snapshot\.json\.gz$/)]);
    const folderStat = await stat(folder);
    const snapshotStat = await stat(join(folder, files[0]!));
    expect(folderStat.isDirectory()).toBe(true);
    expect(snapshotStat.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(folderStat.mode & 0o777).toBe(0o700);
      expect(snapshotStat.mode & 0o777).toBe(0o600);
    }
    await restore("--latest", "--dry-run");
    await expect(restore("--latest", "--schema", 'public"; DROP SCHEMA public; --', "--dry-run")).rejects.toThrow();
  });

  it("rolls back without DDL if backup cannot be persisted, with an explicit opt-out still recording the upgrade", async () => {
    const { pool, commands } = legacyPool([]);
    await writeFile(join(dir, "backups"), "not a directory");
    await expect(initializeWorkflowPostgresSchema(pool)).rejects.toThrow(/快照/);
    expect(commands.at(-1)).toBe("ROLLBACK");
    expect(commands.some(c => /CREATE TABLE|mediary_v2_upgraded_from_v1/.test(c))).toBe(false);
    vi.stubEnv("MEDIA_TRACK_V2_MIGRATION_BACKUP", "0");
    await initializeWorkflowPostgresSchema(pool);
    expect(commands.at(-1)).toBe("COMMIT");
    expect(commands.at(-2)).toContain("mediary_v2_upgraded_from_v1");
  });

  it("round trips Unicode, embedded newlines and int64 text across cursor pages, refusing tampered content", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.string({ unit: "grapheme" }), { maxLength: 100 }),
      fc.bigInt({ min: 9007199254740992n, max: 9223372036854775807n }), async (values, n) => {
        const rows = [...values, "片名\n\"\\\t"].map((value, i) => [String(i), `{"name":${JSON.stringify(value)},"id":${n}}`]);
        const { pool } = legacyPool(rows);
        await initializeWorkflowPostgresSchema(pool);
        const folder = join(dir, "backups");
        const files = (await readdir(folder)).sort();
        expect(files.length).toBeLessThanOrEqual(5);
        const data = gunzipSync(await readFile(join(folder, files.at(-1)!))).toString();
        const parsed = JSON.parse(data);
        expect(parsed.rowCounts).toEqual([rows.length]);
        expect(parsed.rows).toEqual(rows.map(row => [0, ...row]));
        await restore("--latest", "--dry-run");
        const invalid = join(dir, "invalid.gz");
        await writeFile(invalid, gzipSync(data.replace(n.toString(), "123")));
        await expect(restore("--file", invalid, "--dry-run")).rejects.toThrow(/SHA-256/);
        await writeFile(invalid, gzipSync(data.replace(/"rowCounts":\[\d+\]/, '"rowCounts":[0]')));
        await expect(restore("--file", invalid, "--dry-run")).rejects.toThrow(/行数/);
      }), { numRuns: 8, examples: [[Array.from({ length: 129 }, (_, i) => String(i)), 9223372036854775807n]] });
    expect(await readdir(join(dir, "backups"))).toHaveLength(5);
  }, 30_000);

  it("pins search_path to legacy schema when current_schema() differs, rejects split schemas, and isolates retention/latest per schema", async () => {
    const mismatched = legacyPool([["1", "{}"]], { mediaSchema: "legacy_v1", accountsSchema: "legacy_v1", currentSchema: "empty_first" });
    await initializeWorkflowPostgresSchema(mismatched.pool);
    const setPath = mismatched.commands.findIndex(c => c === 'SET LOCAL search_path TO "legacy_v1", pg_catalog');
    const setDate = mismatched.commands.findIndex(c => c === "SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL TimeZone = 'UTC'");
    const ddl = mismatched.commands.findIndex(c => c.startsWith("CREATE TABLE"));
    expect(setPath).toBeGreaterThan(0);
    expect(setDate).toBeGreaterThan(setPath);
    expect(ddl).toBeGreaterThan(setDate);

    const split = legacyPool([], { mediaSchema: "schema_a", accountsSchema: "schema_b", currentSchema: "schema_a" });
    await expect(initializeWorkflowPostgresSchema(split.pool)).rejects.toThrow(/快照/);
    expect(split.commands.at(-1)).toBe("ROLLBACK");

    const resign = (text: string) => {
      const marker = ',"sha256":"';
      const idx = text.lastIndexOf(marker);
      const body = text.slice(0, idx);
      const digest = createHash("sha256").update(body).digest("hex");
      return `${body}${marker}${digest}"}\n`;
    };
    const folder = join(dir, "backups");
    const [seed] = (await readdir(folder)).filter(name => name.startsWith("pre-v2-legacy_v1-"));
    const seedBytes = await readFile(join(folder, seed!));
    for (const ts of [999_999_999_999, 1_000_000_000_000, 1_000_000_000_001, 1_000_000_000_002, 1_000_000_000_003]) {
      const otherText = resign(gunzipSync(seedBytes).toString().replace('"schema":"legacy_v1"', '"schema":"other_app"'));
      await writeFile(join(folder, `pre-v2-other_app-${ts}.snapshot.json.gz`), gzipSync(otherText));
    }
    // New legacy_v1 snapshot must not prune other_app snapshots, and --latest --schema must pick the matching schema.
    const nextLegacy = legacyPool([["2", "{}"]], { mediaSchema: "legacy_v1", accountsSchema: "legacy_v1", currentSchema: "legacy_v1" });
    await initializeWorkflowPostgresSchema(nextLegacy.pool);
    const all = await readdir(folder);
    expect(all.filter(name => name.startsWith("pre-v2-other_app-"))).toHaveLength(5);
    expect(all.filter(name => name.startsWith("pre-v2-legacy_v1-")).length).toBeGreaterThanOrEqual(2);
    const { stdout } = await restore("--latest", "--schema", "other_app", "--dry-run");
    expect(stdout).toContain('"other_app"');

    // Numeric ordering: rewrite a spoofed file header with a wrong schema and reject on --latest --schema.
    const spoofText = resign(gunzipSync(seedBytes).toString().replace('"schema":"legacy_v1"', '"schema":"wrong_schema"'));
    await writeFile(join(folder, "pre-v2-spoof-9999999999999.snapshot.json.gz"), gzipSync(spoofText));
    await expect(restore("--latest", "--schema", "spoof", "--dry-run")).rejects.toThrow(/不匹配/);

    // Also verify numeric (not lexicographic) timestamp ordering picks 1000000000003 over 999999999999.
    const wrongOld = resign(gunzipSync(seedBytes).toString().replace('"schema":"legacy_v1"', '"schema":"num_sort"'));
    const rightNew = resign(gunzipSync(seedBytes).toString().replace('"schema":"legacy_v1"', '"schema":"num_sort"').replace('["0","1","{}"]', '["0","2","{}"]'));
    await writeFile(join(folder, "pre-v2-num_sort-999999999999.snapshot.json.gz"), gzipSync(wrongOld));
    await writeFile(join(folder, "pre-v2-num_sort-1000000000003.snapshot.json.gz"), gzipSync(rightNew));
    const expectedNumDigest = createHash("sha256").update(rightNew.slice(0, rightNew.lastIndexOf(',"sha256":"'))).digest("hex");
    const numOut = await restore("--latest", "--schema", "num_sort", "--dry-run");
    expect(numOut.stdout).toContain(expectedNumDigest);

    // Reject snapshots containing unrelated third-party tables.
    const foreign = join(dir, "foreign.gz");
    const foreignText = resign(gunzipSync(seedBytes).toString().replace('"name":"media_titles"', '"name":"unrelated_app_users"'));
    await writeFile(foreign, gzipSync(foreignText));
    await expect(restore("--file", foreign, "--dry-run")).rejects.toThrow(/非 Mediary 表/);
  });

  it("includes playback_writers and playback_writer_sessions in exact table list parity with restore-v2-snapshot.mjs", async () => {
    const restoreSource = await readFile(cli, "utf8");
    const match = /const workflowTables = \[([\s\S]*?)\];/.exec(restoreSource);
    expect(match).not.toBeNull();
    const restoreTables = [...match![1]!.matchAll(/"([a-z0-9_]+)"/g)].map(m => m[1]);
    expect(restoreTables).toEqual([...MEDIARY_WORKFLOW_TABLES]);
    expect(MEDIARY_WORKFLOW_TABLES).toContain("playback_writers");
    expect(MEDIARY_WORKFLOW_TABLES).toContain("playback_writer_sessions");
  });

  it("rejects corrupt or truncated gzip snapshots before connecting to PostgreSQL", async () => {
    const corrupt = join(dir, "corrupt.snapshot.json.gz");
    await writeFile(corrupt, Buffer.from("not-a-gzip-stream"));
    await expect(restore("--file", corrupt, "--dry-run")).rejects.toThrow();
    const { pool } = legacyPool([["t1", "{}"]]);
    await initializeWorkflowPostgresSchema(pool);
    const [file] = await readdir(join(dir, "backups"));
    const good = await readFile(join(dir, "backups", file!));
    const truncated = join(dir, "truncated.snapshot.json.gz");
    await writeFile(truncated, good.subarray(0, Math.floor(good.length / 2)));
    await expect(restore("--file", truncated, "--dry-run")).rejects.toThrow();
  });

  it("skips directory fsync on win32 to avoid NTFS EPERM while keeping strict directory fsync on non-win32", async () => {
    const folder = join(dir, "backups");
    let dirOpenCalls = 0;
    vi.resetModules();
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        open: async (path: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1], mode?: Parameters<typeof actual.open>[2]) => {
          if (String(path) === folder && flags === "r") {
            dirOpenCalls += 1;
            const handle = await actual.open(path, flags, mode);
            return new Proxy(handle, {
              get(target, prop, receiver) {
                if (prop === "sync") {
                  return async () => {
                    const err = new Error("EPERM: operation not permitted, fsync") as NodeJS.ErrnoException;
                    err.code = "EPERM";
                    throw err;
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          }
          return actual.open(path, flags, mode);
        },
      };
    });

    const platformSpy = vi.spyOn(process, "platform", "get");
    try {
      const { initializeWorkflowPostgresSchema: initWithMock } = await import("./postgres.js");

      platformSpy.mockReturnValue("win32");
      const win = legacyPool([["w1", '{"ok":true}']]);
      await initWithMock(win.pool);
      expect(dirOpenCalls).toBe(0);
      expect(win.commands.at(-1)).toBe("COMMIT");
      expect(await readdir(folder)).toEqual([expect.stringMatching(/^pre-v2-public-.+\.snapshot\.json\.gz$/)]);
      await restore("--latest", "--dry-run");

      platformSpy.mockReturnValue("linux");
      const posix = legacyPool([["p1", '{"ok":true}']]);
      await expect(initWithMock(posix.pool)).rejects.toThrow(/快照/);
      expect(dirOpenCalls).toBe(1);
      expect(posix.commands.at(-1)).toBe("ROLLBACK");
    } finally {
      platformSpy.mockRestore();
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });
});

// Opt into destructive testing only in a private, uniquely named test schema.
const admin = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
it.skipIf(!admin)("migrates and rolls back real PostgreSQL data, keys, indexes and column layouts under concurrent boot", async () => {
  const schema = "stage7_" + randomUUID().replaceAll("-", "");
  const pool = new pg.Pool({ connectionString: admin!, options: "-c search_path=" + schema });
  vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", admin!);
  try {
    await pool.query("CREATE SCHEMA " + schema);
    await pool.query(`
      CREATE TABLE accounts (id text PRIMARY KEY, username text UNIQUE NOT NULL, password_hash text NOT NULL DEFAULT '',
        group_id text, is_owner boolean NOT NULL DEFAULT false, created_at text NOT NULL);
      INSERT INTO accounts VALUES ('acct_default','default','scrypt:keep',NULL,true,'2026');
      CREATE TABLE media_titles (id text PRIMARY KEY, payload jsonb NOT NULL);
      INSERT INTO media_titles VALUES ('01','{"id":9223372036854775807,"name":"电影"}');
      CREATE TABLE app_settings (key text PRIMARY KEY, value text NOT NULL);
      INSERT INTO app_settings VALUES ('v1','keep');
      CREATE TABLE playback_progress (account_id text NOT NULL, tmdb_id int NOT NULL, media_type text NOT NULL,
        season_number int NOT NULL, episode_number int NOT NULL, position_ticks bigint NOT NULL DEFAULT 0,
        duration_ticks bigint NOT NULL DEFAULT 0, played boolean NOT NULL DEFAULT false, play_count int NOT NULL DEFAULT 0,
        last_played_at text NOT NULL, PRIMARY KEY(account_id,tmdb_id,media_type,season_number,episode_number));
      CREATE INDEX playback_progress_account ON playback_progress (account_id,last_played_at DESC);
      INSERT INTO playback_progress VALUES ('acct_default',1,'movie',0,0,9223372036854775806,9223372036854775807,false,3,'2026');
    `);
    const contents = async () => (await pool.query(`
      SELECT a.password_hash, m.payload::text, p.position_ticks::text, p.duration_ticks::text, s.value
      FROM accounts a, media_titles m, playback_progress p, app_settings s WHERE s.key='v1'
    `)).rows;
    const layout = async () => (await pool.query(`
      SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema=current_schema()
      UNION ALL SELECT tablename, indexname, indexdef, NULL, NULL FROM pg_indexes WHERE schemaname=current_schema()
      ORDER BY 1,2
    `)).rows;
    const before = await contents(), columns = await layout();
    await writeFile(join(dir, "backups"), "locked");
    await expect(initializeWorkflowPostgresSchema(pool)).rejects.toThrow(/快照/);
    expect(await layout()).toEqual(columns);
    await rm(join(dir, "backups"));
    await Promise.all(Array.from({ length: 6 }, () => initializeWorkflowPostgresSchema(pool)));
    expect(await contents()).toEqual(before);
    const [file] = await readdir(join(dir, "backups"));
    expect(await readdir(join(dir, "backups"))).toHaveLength(1);
    const marker = await pool.query("SELECT value FROM app_settings WHERE key='mediary_v2_upgraded_from_v1'");
    expect(JSON.parse(marker.rows[0].value).file).toBe(file);
    await pool.query("UPDATE accounts SET password_hash='changed'");
    const invalid = join(dir, "invalid.gz");
    const data = gunzipSync(await readFile(join(dir, "backups", file!))).toString();
    await writeFile(invalid, gzipSync(data.replace("scrypt:keep", "scrypt:evil")));
    await expect(restore("--file", invalid, "--schema", schema)).rejects.toThrow(/SHA-256/);
    await expect(restore("--file", join(dir, "backups", file!), "--schema", schema, "--dry-run")).resolves.toBeDefined();
    expect((await contents())[0]?.password_hash).toBe("changed");
    // Swap the snapshot file between pass 1 (validation) and pass 2 (replay): must roll back entire tx.
    const validSnapPath = join(dir, "backups", file!);
    const swappedSnapPath = join(dir, "swap-target.gz");
    const altData = data.replace("scrypt:keep", "scrypt:swapped");
    const shaMarker = ',"sha256":"';
    const altBody = altData.slice(0, altData.lastIndexOf(shaMarker));
    const altSigned = `${altBody}${shaMarker}${createHash("sha256").update(altBody).digest("hex")}"}\n`;
    await writeFile(swappedSnapPath, gzipSync(altSigned));
    const raceLoader = join(dir, "swap-between-passes.mjs");
    await writeFile(raceLoader, `
      import fs from "node:fs";
      import { copyFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const orig = fs.createReadStream;
      let calls = 0;
      fs.createReadStream = function(...args) {
        calls++;
        if (calls === 2) copyFileSync(${JSON.stringify(swappedSnapPath)}, ${JSON.stringify(validSnapPath)});
        return orig.apply(this, args);
      };
      syncBuiltinESMExports();
      await import(${JSON.stringify("file://" + cli)});
    `);
    const validCopy = join(dir, "valid-backup-copy.gz");
    await writeFile(validCopy, await readFile(validSnapPath));
    await expect(execFile(process.execPath, [raceLoader, "--file", validSnapPath, "--schema", schema])).rejects.toThrow(/被替换/);
    // Full transaction rollback: password_hash stays 'changed', NOT 'scrypt:swapped' or 'scrypt:keep'.
    expect((await contents())[0]?.password_hash).toBe("changed");
    await writeFile(validSnapPath, await readFile(validCopy));
    await restore("--latest", "--schema", schema, "--dry-run");
    expect((await contents())[0]?.password_hash).toBe("changed");
    // Unreachable DB fails cleanly without mutating live schema.
    await expect(execFile(process.execPath, [cli, "--latest", "--schema", schema], {
      env: { ...process.env, MEDIA_TRACK_POSTGRES_URL: "postgres://127.0.0.1:1/nonexistent" },
    })).rejects.toThrow();
    expect((await contents())[0]?.password_hash).toBe("changed");
    await restore("--latest", "--schema", schema);
    expect(await contents()).toEqual(before);
    expect(await layout()).toEqual(columns);
    // Confirm 2.0-only playback_writers / playback_writer_sessions exist after migration and disappear on 1.x restore.
    await initializeWorkflowPostgresSchema(pool);
    const postMigrateTables = (await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema()")).rows.map(r => r.table_name);
    expect(postMigrateTables).toContain("playback_writers");
    expect(postMigrateTables).toContain("playback_writer_sessions");
  } finally {
    await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await pool.end();
  }
}, 30_000);
