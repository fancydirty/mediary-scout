import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { PoolClient } from "pg";

export class MigrationSnapshotError extends Error {
  constructor(cause: unknown) {
    super("无法创建升级前快照，已中止数据库迁移。请检查数据卷权限、剩余空间与旧表结构。", { cause });
  }
}

type Column = { name: string; type: string; notNull: boolean; defaultValue: string | null };
type Table = {
  name: string;
  columns: Column[];
  indexes: { name: string; kind: string; columns: { name: string; desc: boolean; nullsFirst: boolean }[] }[];
  unsupported: boolean;
};
const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const SCHEMA_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
function assertValidSchema(schema: string) {
  if (!SCHEMA_NAME_RE.test(schema) || /^(pg_|information_schema$)/i.test(schema)) {
    throw new Error("Invalid migration schema");
  }
}

// Keep snapshot/restore strictly scoped to Mediary's own tables so unrelated
// apps sharing the same schema (e.g. `public`) are never locked, exported or dropped.
export const MEDIARY_WORKFLOW_TABLES = [
  "media_titles", "tracked_seasons", "workflow_runs", "episode_states", "resource_snapshots",
  "agent_decisions", "agent_steps", "transfer_attempts", "notifications", "app_settings",
  "dead_links", "accounts", "sessions", "connected_storages", "agent_memories", "user_messages",
  "pending_replacements", "rejected_resources", "episode_sources", "account_settings", "drive_space_cache",
  "episode_copies", "playback_progress", "playback_writers", "playback_writer_sessions", "sync_state", "local_subtitles", "tmdb_enrichment_cache", "tmdb_search_cache",
  "muse_messages", "muse_threads", "muse_spaces", "user_memories",
] as const;

// Keep the schema as data, never as executable DDL from a snapshot. 1.x uses
// scalar defaults, primary/unique constraints and ordinary btree indexes.
const metadata = `
  SELECT c.relname AS name,
    (SELECT json_agg(json_build_object(
       'name',a.attname, 'type',format_type(a.atttypid,a.atttypmod), 'notNull',a.attnotnull,
       'defaultValue',pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
     WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
    COALESCE((SELECT json_agg(json_build_object(
       'name',idx.relname, 'kind',CASE WHEN i.indisprimary THEN 'primary' WHEN k.contype='u' THEN 'unique'
         WHEN i.indisunique THEN 'uniqueIndex' ELSE 'index' END,
       'columns',(SELECT json_agg(json_build_object('name',a.attname,
          'desc',(i.indoption[n] & 1)<>0, 'nullsFirst',(i.indoption[n] & 2)<>0) ORDER BY n)
          FROM generate_series(0,i.indnkeyatts-1) n
          JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=i.indkey[n])
       ) ORDER BY idx.relname)
     FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
       LEFT JOIN pg_constraint k ON k.conindid=idx.oid AND k.conrelid=c.oid AND k.contype IN ('p','u')
     WHERE i.indrelid=c.oid), '[]') AS indexes,
    (c.relkind <> 'r' OR c.relispartition OR c.relrowsecurity OR
     EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=c.oid AND (contype NOT IN ('p','u','n') OR condeferrable)) OR
     EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal) OR
     EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND (attidentity<>'' OR attgenerated<>'')) OR
     EXISTS (SELECT 1 FROM pg_index i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_am am ON am.oid=x.relam
       WHERE i.indrelid=c.oid AND (am.amname<>'btree' OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
         OR i.indnkeyatts<>i.indnatts OR COALESCE((to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)))) AS unsupported
  FROM pg_class c
  WHERE c.relnamespace=$1::regnamespace AND c.relkind IN ('r','p') AND c.relname = ANY($2::text[])
  ORDER BY c.relname`;

function literal(value: string | null) {
  if (value === null || /^(?:true|false|-?\d+)$/.test(value)) return value;
  const match = /^'((?:[^']|'')*)'::(?:text|jsonb|bigint|integer|boolean)$/.exec(value);
  if (!match) throw new Error("Unsupported column default in legacy schema");
  return match[1]!.replaceAll("''", "'");
}

async function tablesForSnapshot(client: PoolClient, schema: string) {
  const names = (await client.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind IN ('r','p') AND relname = ANY($2::text[]) ORDER BY relname",
    [ident(schema), MEDIARY_WORKFLOW_TABLES],
  )).rows.map(row => row.name);
  if (!names.length) throw new Error("No Mediary legacy tables found in schema: " + schema);
  // READ COMMITTED lets waiters observe a previous upgrader's COMMIT. Take all
  // table locks before reading any rows and keep them until *after* the DDL,
  // including against 1.x writers that do not participate in the advisory lock.
  await client.query("LOCK TABLE " + names.map(name => ident(schema) + "." + ident(name)).join(",") + " IN SHARE ROW EXCLUSIVE MODE");
  const { rows } = await client.query<Table>(metadata, [ident(schema), MEDIARY_WORKFLOW_TABLES]);
  if (rows.length !== names.length) throw new Error("Legacy table list changed");
  for (const [i, table] of rows.entries()) {
    if (table.name !== names[i] || table.unsupported || !table.columns?.length) throw new Error("Unsupported legacy table: " + table.name);
    for (const column of table.columns) {
      if (!["boolean", "integer", "bigint", "text", "jsonb", "timestamp with time zone"].includes(column.type)) {
        throw new Error("Unsupported legacy column type: " + column.type);
      }
      column.defaultValue = literal(column.defaultValue);
    }
  }
  return rows;
}

// A single JSON document, one record per line so both passes of restore can
// stream it. Text casts bypass pg's JSON/Date/number parsers (including nested
// int64 values in JSONB). The digest covers metadata, row order and counts.
async function* snapshot(client: PoolClient, schema: string, createdAt: string, tables: Table[]) {
  await client.query("SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL TimeZone = 'UTC'");
  const hash = createHash("sha256");
  const header = JSON.stringify({ version: 1, schema, createdAt, tables }).slice(0, -1) + ',"rows":[\n';
  hash.update(header);
  yield header;
  let prefix = "";
  const rowCounts: number[] = [];
  for (const [i, table] of tables.entries()) {
    const order = table.indexes.find(index => index.kind === "primary")?.columns.map(c => ident(c.name)).join(",") ?? "ctid";
    const columns = table.columns.map(c => ident(c.name) + "::text").join(",");
    await client.query(`DECLARE pre_v2 NO SCROLL CURSOR FOR SELECT ${columns} FROM ${ident(schema)}.${ident(table.name)} ORDER BY ${order}`);
    let count = 0;
    for (;;) {
      const { rows } = await client.query({ text: "FETCH FORWARD 64 FROM pre_v2", rowMode: "array" });
      for (const row of rows) {
        const line = prefix + JSON.stringify([i, ...row]) + "\n";
        hash.update(line);
        yield line;
        prefix = ",";
        count++;
      }
      if (rows.length < 64) break;
    }
    await client.query("CLOSE pre_v2");
    rowCounts.push(count);
  }
  const footer = '],"rowCounts":' + JSON.stringify(rowCounts);
  yield footer + ',"sha256":"' + hash.update(footer).digest("hex") + '"}\n';
}

function snapshotTimestampForSchema(name: string, schema: string): number | null {
  const prefix = `pre-v2-${schema}-`;
  const suffix = ".snapshot.json.gz";
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return null;
  const raw = name.slice(prefix.length, -suffix.length);
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

async function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const directory = await open(dir, "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

async function writeSnapshot(client: PoolClient, schema: string, createdAt: string) {
  assertValidSchema(schema);
  const dir = join(process.env.MEDIA_TRACK_DATA_DIR || "/app/data", "backups");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid backup directory");
  await chmod(dir, 0o700);
  const file = `pre-v2-${schema}-${Date.parse(createdAt)}.snapshot.json.gz`;
  const temp = join(dir, "." + file + "." + randomUUID());
  const tables = await tablesForSnapshot(client, schema);
  try {
    await pipeline(snapshot(client, schema, createdAt, tables), createGzip(),
      createWriteStream(temp, { flags: "wx", mode: 0o600, flush: true }));
    await rename(temp, join(dir, file));
    await syncDirectory(dir);
  } finally {
    await rm(temp, { force: true });
  }
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter(f => f.isFile() && f.name !== file && snapshotTimestampForSchema(f.name, schema) !== null)
    .map(f => f.name)
    .sort((a, b) => snapshotTimestampForSchema(b, schema)! - snapshotTimestampForSchema(a, schema)!);
  for (const old of files.slice(4)) await rm(join(dir, old));
  return file;
}

export async function prepareV1Upgrade(client: PoolClient) {
  const { rows } = await client.query<{
    mediaTitlesSchema: string | null;
    accountsSchema: string | null;
    currentSchema: string | null;
  }>(`
    SELECT
      (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = to_regclass('media_titles') AND c.relkind = 'r') AS "mediaTitlesSchema",
      (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = to_regclass('accounts') AND c.relkind = 'r') AS "accountsSchema",
      current_schema() AS "currentSchema"`);
  const probe = rows[0];
  const mediaSchema = probe?.mediaTitlesSchema ?? null;
  const accountsSchema = probe?.accountsSchema ?? null;
  if (!mediaSchema && !accountsSchema) return null;
  if (mediaSchema && accountsSchema && mediaSchema !== accountsSchema) {
    throw new MigrationSnapshotError(
      new Error(`Legacy tables span multiple schemas: ${mediaSchema} vs ${accountsSchema}`),
    );
  }
  const legacySchema = mediaSchema ?? accountsSchema!;
  const syncState = await client.query(
    "SELECT 1 FROM pg_class WHERE relnamespace = $1::regnamespace AND relname = 'sync_state' LIMIT 1",
    [ident(legacySchema)],
  );
  if (syncState.rows[0]) return null;
  const upgradedAt = new Date().toISOString();
  try {
    assertValidSchema(legacySchema);
    if (probe?.currentSchema !== legacySchema) {
      await client.query(`SET LOCAL search_path TO ${ident(legacySchema)}, pg_catalog`);
    }
    const file = process.env.MEDIA_TRACK_V2_MIGRATION_BACKUP === "0" ? null : await writeSnapshot(client, legacySchema, upgradedAt);
    return JSON.stringify({ upgradedAt, file });
  } catch (cause) {
    throw new MigrationSnapshotError(cause);
  }
}
