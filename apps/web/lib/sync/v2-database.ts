import { lstat, mkdir, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import {
  createSqliteWorkflowRepository, PostgresWorkflowRepository, type WorkflowRepository, type ConnectedStorage,
  type SyncProjection, type SyncProjectionCommit, type SyncProjectionRow, type SyncStateRow, type SyncStateWrite,
} from "@media-track/workflow";
import { seal, unseal } from "./v2-protection";
import { objectValue } from "./drive-policy";
import { CinemaError } from "./v2-access";

type Location = { dataDir: string; connectionString?: string };
const schema = (id: string) => {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new CinemaError("invalid_partition");
  return "cinema_" + id;
};
export const partitionDir = (where: Location, id: string) => join(where.dataDir, "cinemas", schema(id));

async function postgresSchema(connectionString: string, name: string, create: boolean) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    // This is always an installation-generated, validated private schema. The
    // host profile and all of its run history live outside this namespace.
    await client.query(create ? "CREATE SCHEMA IF NOT EXISTS " + name : "DROP SCHEMA IF EXISTS " + name + " CASCADE");
  } finally { await client.end(); }
}

export async function erasePartition(where: Location, id: string) {
  if (where.connectionString) await postgresSchema(where.connectionString, schema(id), false);
  await rm(partitionDir(where, id), { recursive: true, force: true });
}

export function postgresPartitionPoolConfig(connectionString: string, schemaName: string): { connectionString: string; options: string } {
  const target = `-c search_path=${schemaName}`;
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    if (/(?:^|\s)options\s*=/i.test(connectionString) || /search_path/i.test(connectionString)) {
      throw new CinemaError("invalid_connection_string");
    }
    return { connectionString, options: target };
  }
  const existingOptions = parsed.searchParams.get("options")?.trim() ?? "";
  parsed.searchParams.delete("options");
  if (/search_path/i.test(existingOptions)) {
    throw new CinemaError("conflicting_search_path");
  }
  const options = existingOptions ? `${existingOptions} ${target}` : target;
  return { connectionString: parsed.toString(), options };
}

export async function openPartition(where: Location, id: string, key: Buffer, create: boolean) {
  const directory = partitionDir(where, id);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.platform !== "win32" && ((info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())))) {
    throw new CinemaError("unprotected_partition");
  }
  const { bavail, bsize } = await statfs(directory);
  if (bavail * bsize < 1024 * 1024) throw new CinemaError("insufficient_space");
  const file = join(directory, "cinema.sqlite");
  let raw: WorkflowRepository & { close(): void | Promise<void> };
  if (where.connectionString) {
    const schemaName = schema(id);
    if (create) await postgresSchema(where.connectionString, schemaName, true);
    const pool = new pg.Pool(postgresPartitionPoolConfig(where.connectionString, schemaName));
    try {
      const check = await pool.query<{ schema: string | null }>("SELECT current_schema() AS schema");
      if (check.rows[0]?.schema !== schemaName) throw new CinemaError("invalid_partition_schema");
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    }
    raw = new PostgresWorkflowRepository(pool);
  } else {
    if (!create) await stat(file);
    raw = createSqliteWorkflowRepository({ path: file });
  }
  const state = { closed: false };
  return {
    repo: protectedRepository(raw, key, state),
    async close() {
      state.closed = true;
      try {
        await raw.close();
      } finally {
        key.fill(0);
      }
    },
  };
}

/** Keep the SQL engine's guarded projection and receipt operations. SQL
 * equality checks compare the original ciphertext snapshot, not a re-seal. */
function protectedRepository(raw: WorkflowRepository, key: Buffer, state: { closed: boolean }): WorkflowRepository {
  const assertOpen = () => {
    if (state.closed) throw new CinemaError("partition_changed", 403);
  };
  const originals = new WeakMap<SyncProjection, SyncProjection>();
  const encodeDrive = (id: string, payload: unknown) => {
    assertOpen();
    return { sealed: seal(key, "drive:" + id, objectValue(payload)) };
  };
  const decodeDrive = (id: string, payload: unknown) => {
    assertOpen();
    return unseal(key, "drive:" + id, String(objectValue(payload).sealed));
  };
  const drive = (r: ConnectedStorage): ConnectedStorage => ({ ...r, payload: decodeDrive(r.id, r.payload) });
  const sensitive = (name: unknown) => String(name).startsWith("discovery:v1:secret:");
  const protect = (r: SyncStateRow) => r.coll === "drive" || r.coll === "connector_secret" || r.coll === "setting";
  const encodeState = (r: SyncStateWrite) => {
    if (!protect(r)) return r;
    assertOpen();
    return { ...r, envelopeJson: seal(key, r.coll + ":" + r.logicalKey, r.envelopeJson) };
  };
  const decodeState = (r: SyncStateRow) => {
    if (!protect(r)) return r;
    assertOpen();
    return { ...r, envelopeJson: unseal<string>(key, r.coll + ":" + r.logicalKey, r.envelopeJson) };
  };
  function read(rows: SyncProjection) {
    const plain: SyncProjection = { ...rows,
      account_settings: rows.account_settings.map(r => {
        if (!sensitive(r.key)) return r;
        assertOpen();
        return { ...r, value: unseal<string>(key, String(r.key), String(r.value)) };
      }),
      connected_storages: rows.connected_storages.map(r => {
        const data = decodeDrive(String(r.id), r.payload);
        return { ...r, payload: typeof r.payload === "string" ? JSON.stringify(data) : data };
      }),
    };
    originals.set(plain, rows);
    return plain;
  }
  function encode(table: string, row: SyncProjectionRow) {
    if (table === "connected_storages") return { ...row, payload: JSON.stringify(encodeDrive(String(row.id), row.payload)) };
    if (table === "account_settings" && sensitive(row.key)) {
      assertOpen();
      return { ...row, value: seal(key, String(row.key), row.value) };
    }
    return row;
  }
  const overrides: Partial<WorkflowRepository> = {
    readSyncProjection: async profile => read(await raw.readSyncProjection!(profile)),
    async commitSyncProjection(batch: SyncProjectionCommit) {
      const expected = originals.get(batch.expected);
      if (!expected) throw new CinemaError("missing_projection");
      const result = await raw.commitSyncProjection!({ ...batch, expected, states: batch.states.map(encodeState),
        changes: batch.changes.map(change => change.after ? { ...change, after: encode(change.table, change.after) } : change),
      });
      return result && read(result);
    },
    async listConnectedStorages(profile) { return (await raw.listConnectedStorages(profile)).map(drive); },
    async findConnectedStorageByUid(provider, uid) {
      const row = await raw.findConnectedStorageByUid(provider, uid);
      return row && drive(row);
    },
    async tryUnbindConnectedStorage(account, id) {
      const result = await raw.tryUnbindConnectedStorage(account, id);
      return result.ok ? { ok: true, storage: drive(result.storage) } : result;
    },
    upsertConnectedStorage: row => raw.upsertConnectedStorage({ ...row, payload: encodeDrive(row.id, row.payload) }),
    async getSyncStateRecord(input) {
      const row = await raw.getSyncStateRecord!(input);
      return row && decodeState(row);
    },
    listSyncStateRecords: async profile => (await raw.listSyncStateRecords!(profile)).map(decodeState),
    upsertSyncStateRecord: row => raw.upsertSyncStateRecord!(encodeState(row)),
    async getAccountSetting(profile, name) {
      if (sensitive(name)) assertOpen();
      const value = await raw.getAccountSetting(profile, name);
      if (!value || !sensitive(name)) return value;
      assertOpen();
      return unseal<string>(key, name, value);
    },
    setAccountSetting: (profile, name, value) => {
      if (sensitive(name)) assertOpen();
      return raw.setAccountSetting(profile, name, sensitive(name) ? seal(key, name, value) : value);
    },
    async compareAndSetAccountSetting(profile, name, expected, next) {
      if (sensitive(name)) {
        if (expected !== null) throw new CinemaError("unsupported_sensitive_cas", 403);
        assertOpen();
        return raw.compareAndSetAccountSetting(profile, name, null, seal(key, name, next));
      }
      return raw.compareAndSetAccountSetting(profile, name, expected, next);
    },
    async setAccountSettingIfAbsent(profile, name, value) {
      if (!raw.setAccountSettingIfAbsent) throw new CinemaError("missing_repository_method");
      if (!sensitive(name)) return raw.setAccountSettingIfAbsent(profile, name, value);
      assertOpen();
      const stored = await raw.setAccountSettingIfAbsent(profile, name, seal(key, name, value));
      assertOpen();
      return unseal<string>(key, name, stored);
    },
    setAccountSettingsBatch: (profile, entries) => raw.setAccountSettingsBatch!(profile, entries.map(encryptSetting)),
    compareAndSetAccountSettingsBatch: async (profile, name, value, entries) => {
      if (sensitive(name) && value !== null) throw new CinemaError("unsupported_sensitive_cas", 403);
      return raw.compareAndSetAccountSettingsBatch!(profile, name, value, entries.map(encryptSetting));
    },
  };
  function encryptSetting(item: { key: string; value: string }) {
    if (!sensitive(item.key)) return item;
    assertOpen();
    return { key: item.key, value: seal(key, item.key, item.value) };
  }
  return new Proxy(raw, { get(target, prop) {
    const owner = Object.hasOwn(overrides, prop) ? overrides : target;
    const value = Reflect.get(owner, prop, owner);
    return typeof value === "function" ? value.bind(owner) : value;
  } });
}
