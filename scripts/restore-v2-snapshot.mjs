// Stop web/worker first. Run with the 2.0 image and its existing data volume:
// docker compose run --rm --no-deps web node scripts/restore-v2-snapshot.mjs --latest --dry-run
// Repeat without --dry-run, then start the matching 1.x image, not 2.0.
// Self-contained: the standalone runner contains pg but no workflow package.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import pg from "pg";

const WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_141;
// Only remove tables created by the 2.0 initializer or explicitly listed
// in this snapshot. Never DROP SCHEMA/CASCADE into other users' objects.
const workflowTables = [
  "media_titles", "tracked_seasons", "workflow_runs", "episode_states", "resource_snapshots",
  "agent_decisions", "agent_steps", "transfer_attempts", "notifications", "app_settings",
  "dead_links", "accounts", "sessions", "connected_storages", "agent_memories", "user_messages",
  "pending_replacements", "rejected_resources", "episode_sources", "account_settings", "drive_space_cache",
  "episode_copies", "playback_progress", "playback_writers", "playback_writer_sessions", "sync_state", "local_subtitles", "tmdb_enrichment_cache", "tmdb_search_cache",
  "muse_messages", "muse_threads", "muse_spaces", "user_memories",
];
const workflowTableSet = new Set(workflowTables);
const types = new Set(["boolean", "integer", "bigint", "text", "jsonb", "timestamp with time zone"]);
function check(ok, message = "快照格式无效") {
  if (!ok) throw new Error(message);
}
function ident(name) {
  check(typeof name === "string" && name.length > 0 && Buffer.byteLength(name) <= 63 && !name.includes("\0"));
  return '"' + name.replaceAll('"', '""') + '"';
}
function schemaName(name) {
  check(typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name) &&
    !/^(pg_|information_schema$)/i.test(name), "无效的 schema");
  return ident(name);
}

function columnDefault({ type, defaultValue }) {
  if (defaultValue === null) return "";
  if ((type === "bigint" || type === "integer") && /^-?\d+$/.test(defaultValue) ||
      type === "boolean" && /^(true|false)$/.test(defaultValue)) return " DEFAULT " + defaultValue;
  return " DEFAULT '" + defaultValue.replaceAll("'", "''") + "'";
}

function validateHeader(header) {
  check(header.version === 1 && typeof header.createdAt === "string" && Number.isFinite(Date.parse(header.createdAt)),
    "不支持的快照版本或时间");
  schemaName(header.schema);
  check(Array.isArray(header.tables) && Array.isArray(header.rows) && !header.rows.length);
  const names = new Set();
  for (const table of header.tables) {
    ident(table.name);
    check(workflowTableSet.has(table.name), "快照包含非 Mediary 表: " + table.name);
    check(!table.unsupported && !names.has(table.name) && Array.isArray(table.columns) && table.columns.length > 0);
    names.add(table.name);
    const cols = new Set();
    for (const c of table.columns) {
      ident(c.name);
      check(!cols.has(c.name) && types.has(c.type) && typeof c.notNull === "boolean" &&
        (c.defaultValue === null || typeof c.defaultValue === "string" && !c.defaultValue.includes("\0")));
      cols.add(c.name);
    }
    check(Array.isArray(table.indexes));
    for (const index of table.indexes) {
      ident(index.name);
      check(!names.has(index.name) && ["primary", "unique", "uniqueIndex", "index"].includes(index.kind));
      names.add(index.name);
      check(Array.isArray(index.columns) && index.columns.length > 0 && index.columns.every(c =>
        cols.has(c.name) && typeof c.desc === "boolean" && typeof c.nullsFirst === "boolean"));
    }
  }
  check(header.tables.some(t => t.name === "media_titles" || t.name === "accounts") &&
    !header.tables.some(t => t.name === "sync_state"), "快照表清单不属于 1.x");
}

// First pass: verify all bytes, even the gzip trailer, before connecting.
// Second pass: bounded inserts using only the first pass's validated layout.
// Any substitution between passes rolls back the entire transaction.
async function scan(file, onRow) {
  const hash = createHash("sha256");
  let header, sha256, counts, first = true;
  await pipeline(createReadStream(file), createGunzip(), async source => {
    const lines = createInterface({ input: source, crlfDelay: Infinity });
    for await (const line of lines) {
      check(!sha256, "快照末尾有多余内容");
      if (!header) {
        check(line.endsWith(',"rows":['));
        header = JSON.parse(line + "]}");
        validateHeader(header);
        counts = header.tables.map(() => 0);
      } else if (line.startsWith("]")) {
        const footer = JSON.parse('{"rows":[' + line);
        const expected = '],"rowCounts":' + JSON.stringify(counts);
        check(JSON.stringify(footer.rowCounts) === JSON.stringify(counts), "快照行数不匹配");
        sha256 = hash.update(expected).digest("hex");
        check(line === expected + ',"sha256":"' + sha256 + '"}', "快照 SHA-256 不匹配");
        continue;
      } else {
        check(line.startsWith(first ? "[" : ",["));
        const [i, ...row] = JSON.parse(first ? line : line.slice(1));
        first = false;
        const table = header.tables[i];
        check(Number.isInteger(i) && table && table.columns.length === row.length &&
          row.every((v, j) => v === null ? !table.columns[j].notNull : typeof v === "string" && !v.includes("\0")));
        counts[i]++;
        if (onRow) await onRow(i, row);
      }
      hash.update(line + "\n");
    }
  });
  check(header && sha256, "快照不完整");
  return { header, sha256, counts };
}

async function restore(file, snapshot, schema) {
  const connectionString = process.env.MEDIA_TRACK_POSTGRES_URL?.trim();
  check(connectionString, "缺少 MEDIA_TRACK_POSTGRES_URL");
  const client = new pg.Client({ connectionString });
  const tables = snapshot.header.tables;
  const qualified = name => schema + "." + ident(name);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [WORKFLOW_SCHEMA_ADVISORY_LOCK_KEY]);
    await client.query("SET LOCAL search_path TO pg_catalog; SET LOCAL standard_conforming_strings TO on; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL TimeZone = 'UTC'");
    await client.query("DROP TABLE IF EXISTS " + workflowTables.map(qualified).join(","));
    const indexes = [];
    for (const table of tables) {
      const target = qualified(table.name);
      const fields = table.columns.map(c => ident(c.name) + " " + c.type + (c.notNull ? " NOT NULL" : "") + columnDefault(c));
      for (const index of table.indexes) {
        if (index.kind === "primary" || index.kind === "unique") {
          fields.push("CONSTRAINT " + ident(index.name) + (index.kind === "primary" ? " PRIMARY KEY" : " UNIQUE") +
            " (" + index.columns.map(c => ident(c.name)).join(",") + ")");
        } else {
          const cols = index.columns.map(c => ident(c.name) + (c.desc ? " DESC" : " ASC") +
            (c.nullsFirst ? " NULLS FIRST" : " NULLS LAST"));
          indexes.push("CREATE " + (index.kind === "uniqueIndex" ? "UNIQUE " : "") +
            "INDEX " + ident(index.name) + " ON " + target + " (" + cols.join(",") + ")");
        }
      }
      await client.query("CREATE TABLE " + target + " (" + fields.join(",") + ")");
    }
    let batch = [], current;
    async function flush() {
      if (!batch.length) return;
      let param = 0;
      const tuples = batch.map(row => "(" + row.map(() => "$" + ++param).join(",") + ")");
      const result = await client.query("INSERT INTO " + qualified(tables[current].name) +
        " VALUES " + tuples.join(","), batch.flat());
      check(result.rowCount === batch.length, "恢复行数不匹配");
      batch = [];
    }
    const replay = await scan(file, async (i, row) => {
      if (current !== i || batch.length >= 64) await flush();
      current = i;
      batch.push(row);
    });
    check(replay.sha256 === snapshot.sha256, "快照在恢复过程中被替换");
    await flush();
    for (const sql of indexes) await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

function parseSnapshotFilename(name) {
  const match = /^pre-v2-([A-Za-z_][A-Za-z0-9_]{0,62})-(\d+)\.snapshot\.json\.gz$/.exec(name);
  if (!match) return null;
  return { schema: match[1], ts: Number(match[2]) };
}

async function main() {
  const { values } = parseArgs({ options: {
    file: { type: "string" }, latest: { type: "boolean" }, schema: { type: "string" }, "dry-run": { type: "boolean" },
  } });
  check(Boolean(values.file) !== Boolean(values.latest), "请指定 --file <快照文件> 或 --latest");
  if (values.schema !== undefined) schemaName(values.schema);
  let file = values.file;
  if (values.latest) {
    const dir = join(process.env.MEDIA_TRACK_DATA_DIR || "/app/data", "backups");
    const newest = (await readdir(dir, { withFileTypes: true }))
      .filter(f => f.isFile())
      .map(f => ({ name: f.name, parsed: parseSnapshotFilename(f.name) }))
      .filter(entry => entry.parsed && (!values.schema || entry.parsed.schema === values.schema))
      .sort((a, b) => b.parsed.ts - a.parsed.ts)[0]?.name;
    check(newest, "未找到升级前快照");
    file = join(dir, newest);
  }
  const snapshot = await scan(file);
  if (values.latest && values.schema !== undefined) {
    check(snapshot.header.schema === values.schema, "快照 schema 与 --schema 不匹配，跨 schema 恢复请显式指定 --file");
  }
  const schema = schemaName(values.schema ?? snapshot.header.schema);
  if (!values["dry-run"]) await restore(file, snapshot, schema);
  console.log(`${values["dry-run"] ? "校验通过，未改库" : "已恢复"} · ${schema} · ${snapshot.counts.length} 张表 · ${snapshot.counts.reduce((a, b) => a+b, 0)} 行 · SHA-256 ${snapshot.sha256}`);
}
main().catch(error => {
  console.error("恢复失败", error instanceof SyntaxError ? "快照 JSON 无效" : error.message);
  process.exitCode = 1;
});
