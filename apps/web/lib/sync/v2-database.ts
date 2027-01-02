import { lstat, mkdir, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import {
  createSqliteWorkflowRepository, PostgresWorkflowRepository, type WorkflowRepository, type ConnectedStorage, type ConnectedStorageRow,
  type SyncProjection, type SyncProjectionCommit, type SyncProjectionRow, type SyncStateRow, type SyncStateWrite,
} from "@media-track/workflow";
import { seal, unseal, type ProtectedKeys } from "./v2-protection";
import { openPrimaryVault, PRIMARY_MARKER, sensitiveSetting, type PrimaryVault } from "./primary-vault";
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
    repo: protectedRepository(raw, partitionProtection(key, state)),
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

/** Keep the existing partition format and key lifecycle completely independent
 * of the primary database, including when importing a standalone library. */
function partitionProtection(key: Buffer, state: { closed: boolean }) {
  function assertOpen() {
    if (state.closed) throw new CinemaError("partition_changed", 403);
  }
  return {
    assertOpen,
    drive(write: boolean, row: ConnectedStorageRow, payload: unknown) {
      assertOpen();
      const purpose = "drive:" + row.id;
      return write ? { sealed: seal(key, purpose, objectValue(payload)) }
        : unseal(key, purpose, String(objectValue(payload).sealed));
    },
    state(write: boolean, row: SyncStateRow) {
      assertOpen();
      const purpose = row.coll + ":" + row.logicalKey;
      return write ? seal(key, purpose, row.envelopeJson) : unseal<string>(key, purpose, row.envelopeJson);
    },
    setting(write: boolean, _account: string | null, name: string, value: string) {
      assertOpen();
      return write ? seal(key, name, value) : unseal<string>(key, name, value);
    },
  };
}

/** The factory is synchronous, whereas Electron's private pipe and schema
 * initialization are async. All callers await the same startup check, even
 * app settings accessed before ManagedCinema.start(). Retry transient SQL errors. */
export function primaryRepository(raw: WorkflowRepository, keys: ProtectedKeys): WorkflowRepository {
  let ready: Promise<WorkflowRepository> | undefined;
  let vault: PrimaryVault | undefined;
  const initialize = async () => {
    vault = await openPrimaryVault(raw, keys);
    return protectedRepository(raw, vault);
  };
  return new Proxy(raw, { get(target, prop) {
    if (prop === "migrateCredentials") return undefined;
    const fn = Reflect.get(target, prop, target);
    if (typeof fn !== "function" || prop === "constructor") return fn;
    if (prop === "close") return async () => {
      await ready?.catch(() => {});
      vault?.close();
      await Reflect.apply(fn, target, []);
    };
    return async (...args: unknown[]) => {
      ready ??= initialize().catch(error => { ready = undefined; throw error; });
      const repo = await ready;
      return Reflect.apply(Reflect.get(repo, prop), repo, args);
    };
  } });
}

/** SQL equality checks compare the original ciphertext snapshot, not a re-seal. */
function protectedRepository(raw: WorkflowRepository, codec: PrimaryVault | ReturnType<typeof partitionProtection>): WorkflowRepository {
  const primary = "lookup" in codec ? codec : null;
  const isPg = raw instanceof PostgresWorkflowRepository;
  const sensitive = primary ? sensitiveSetting : (name: string) => name.startsWith("discovery:v1:secret:");
  const originals = new WeakMap<SyncProjection, SyncProjection>();
  const drive = (r: ConnectedStorage): ConnectedStorage => ({ ...r, payload: codec.drive(false, r, r.payload) });
  // Projection columns are serialized JSON text in SQLite and in primary
  // projection snapshots/edits; raw PostgreSQL reads already decode JSONB.
  const projectionDrive = (write: boolean, row: SyncProjectionRow) => codec.drive(write, {
    id: String(row.id), accountId: String(row.account_id), provider: String(row.provider), providerUid: String(row.provider_uid),
  }, primary && (write ? typeof row.payload === "string" : !isPg && typeof row.payload === "string")
    ? JSON.parse(row.payload as string) : row.payload);
  const protect = (r: SyncStateRow) => r.coll === "drive" || r.coll === "connector_secret" || r.coll === "setting";
  const encodeState = (r: SyncStateWrite) => protect(r) ? { ...r, envelopeJson: codec.state(true, r) } : r;
  const decodeState = (r: SyncStateRow) => protect(r) ? { ...r, envelopeJson: codec.state(false, r) } : r;
  const setting = (write: boolean, profile: string, name: string, value: string) =>
    sensitive(name) ? codec.setting(write, profile, name, value) : value;
  const encryptSetting = (profile: string) => (item: { key: string; value: string }) =>
    ({ key: item.key, value: setting(true, profile, item.key, item.value) });
  // Compare plaintext locally, then let SQL arbitrate against those exact
  // bytes. A change between this read and the transaction loses the CAS.
  async function guard(profile: string, name: string, expected: string | null) {
    if (expected === null || !sensitive(name)) return expected;
    if (!primary) throw new CinemaError("unsupported_sensitive_cas", 403);
    const stored = await raw.getAccountSetting(profile, name);
    return stored !== null && setting(false, profile, name, stored) === expected ? stored : undefined;
  }
  function read(rows: SyncProjection) {
    const plain: SyncProjection = { ...rows,
      account_settings: rows.account_settings.map(r => sensitive(String(r.key))
        ? { ...r, value: setting(false, String(r.account_id), String(r.key), String(r.value)) } : r),
      connected_storages: rows.connected_storages.map(r => {
        const data = projectionDrive(false, r);
        return { ...r, payload: primary || typeof r.payload === "string" ? JSON.stringify(data) : data };
      }),
    };
    originals.set(plain, rows);
    return plain;
  }
  function encode(table: string, row: SyncProjectionRow) {
    if (table === "connected_storages") return { ...row, payload: JSON.stringify(projectionDrive(true, row)) };
    if (table === "account_settings" && sensitive(String(row.key))) {
      return { ...row, value: setting(true, String(row.account_id), String(row.key), String(row.value)) };
    }
    return row;
  }
  const overrides: Partial<WorkflowRepository> = {
    readSyncProjection: async profile => read(await raw.readSyncProjection!(profile)),
    async commitSyncProjection(batch: SyncProjectionCommit) {
      const expected = originals.get(batch.expected);
      if (!expected) throw new CinemaError("missing_projection");
      if (batch.guard && sensitive(batch.guard.key)) {
        const value = await guard(batch.accountId, batch.guard.key, batch.guard.value);
        if (value == null) return null;
        batch = { ...batch, guard: { key: batch.guard.key, value } };
      }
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
    upsertConnectedStorage: row => raw.upsertConnectedStorage({ ...row, payload: codec.drive(true, row, row.payload) }),
    async getSyncStateRecord(input) {
      const row = await raw.getSyncStateRecord!(input);
      return row && decodeState(row);
    },
    listSyncStateRecords: async profile => (await raw.listSyncStateRecords!(profile)).map(decodeState),
    upsertSyncStateRecord: row => raw.upsertSyncStateRecord!(encodeState(row)),
    clearSyncState: (profile, config, reset) => raw.clearSyncState!(profile, config, reset?.settings
      ? { ...reset, settings: reset.settings.map(encryptSetting(profile)) } : reset),
    async getAccountSetting(profile, name) {
      if ("assertOpen" in codec && sensitive(name)) codec.assertOpen();
      const value = await raw.getAccountSetting(profile, name);
      return value && setting(false, profile, name, value);
    },
    setAccountSetting: (profile, name, value) => raw.setAccountSetting(profile, name, setting(true, profile, name, value)),
    async compareAndSetAccountSetting(profile, name, expected, next) {
      const original = await guard(profile, name, expected);
      if (original === undefined || expected === next) return false;
      return raw.compareAndSetAccountSetting(profile, name, original, setting(true, profile, name, next));
    },
    async setAccountSettingIfAbsent(profile, name, value) {
      if (!raw.setAccountSettingIfAbsent) throw new CinemaError("missing_repository_method");
      const stored = await raw.setAccountSettingIfAbsent(profile, name, setting(true, profile, name, value));
      return setting(false, profile, name, stored);
    },
    setAccountSettingsBatch: (profile, entries) => raw.setAccountSettingsBatch!(profile, entries.map(encryptSetting(profile))),
    async compareAndSetAccountSettingsBatch(profile, name, expected, entries) {
      const original = await guard(profile, name, expected);
      return original !== undefined && raw.compareAndSetAccountSettingsBatch!(profile, name, original, entries.map(encryptSetting(profile)));
    },
    async compareAndSetAccountSettingsGuarded(profile, guards, entries) {
      const originals = [];
      for (const { key, expectedValue } of guards) {
        const original = await guard(profile, key, expectedValue);
        if (original === undefined) return false;
        originals.push({ key, expectedValue: original });
      }
      return raw.compareAndSetAccountSettingsGuarded!(profile, originals, entries.map(encryptSetting(profile)));
    },
  };
  if (primary) {
    const writable = (name: string) => {
      if (name === PRIMARY_MARKER) throw new CinemaError("reserved_setting", 403);
    };
    overrides.getSetting = async name => {
      const value = await raw.getSetting(name);
      return value && primary.setting(false, null, name, value);
    };
    overrides.setSetting = async (name, value, revision) => {
      writable(name);
      return raw.setSetting(name, primary.setting(true, null, name, value), revision);
    };
    overrides.deleteSetting = async name => { writable(name); return raw.deleteSetting(name); };
    overrides.setSettingIfAbsent = async (name, value) => {
      writable(name);
      const stored = await raw.setSettingIfAbsent!(name, primary.setting(true, null, name, value));
      return primary.setting(false, null, name, stored);
    };
    overrides.findAccountBySetting = async (name, value) => {
      const index = primary.lookup(name, value);
      const candidate = await raw.findAccountBySetting!(name, value, index);
      if (!candidate || !index) return candidate;
      return await overrides.getAccountSetting!(candidate.id, name) === value ? candidate : null;
    };
  }
  return new Proxy(raw, { get(target, prop) {
    if (prop === "migrateCredentials") return undefined;
    const owner = Object.hasOwn(overrides, prop) ? overrides : target;
    const value = Reflect.get(owner, prop, owner);
    return typeof value === "function" ? value.bind(owner) : value;
  } });
}
