import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import Database from "better-sqlite3";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calibrationInventory,
  createSqliteWorkflowRepository, DEFAULT_ACCOUNT_ID as accountId, PostgresWorkflowRepository,
  type WorkflowRepository,
} from "@media-track/workflow";
import { managedFor } from "./v2-access";
import * as protection from "./v2-protection";
import { createProfile } from "./v2-runtime";
import { openPartition } from "./v2-database";
import { importLocal } from "./partition";
import { managedFixture } from "./test-worker";

vi.mock("server-only", () => ({}));

const url = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const key = randomBytes(32).toString("hex");
const marker = "primary_vault:v1";
const token = "virtual_emby_token";
const qr = "channel:wx_qr_sessions";
const secret = "discovery:v1:secret:example";
const cookie = "UID=123_A1_1; CID=live-secret; SEID=private";
const createdAt = "2026-01-01T00:00:00.000Z";
const drive = { id: "old", accountId, provider: "pan115", providerUid: "123", payload: { cookie }, createdAt };
const keys = [
  "pan115.cookie", "pan115_cookie", secret, "discovery:v1:ticket_hmac_secret", "session_secret", "agent_api_token",
  "assrt_token", "subdl_api_key", "tmdb_api_key", "jev_api_key", "prowlarr_api_key", "haisou_api_key", "llm_api_key",
  "push_bark", "push_serverchan", "push_wecom", "push_webhook", "channel_tg_bot_token", "channel_tg_pairing_pending",
  "channel_wx_credentials", "channel_wx_sync_buf", "channel_wx_context_tokens", qr, token, "virtual_emby_image_secret",
  "media_server_emby_api_key", "media_server_jellyfin_api_key", "media_server_plex_token", "media_server_webhook_url",
];
const cleanups: (() => void | Promise<void>)[] = [];
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "primary-vault-"));
  vi.stubEnv("MEDIARY_MASTER_KEY", key);
  vi.stubEnv("MEDIARY_MASTER_KEY_FILE", undefined);
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dir);
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
  await rm(dir, { recursive: true, force: true });
});

async function database(engine: string) {
  if (engine === "sqlite") {
    const raw = createSqliteWorkflowRepository({ path: join(dir, "mediary.db") });
    cleanups.push(() => raw.close());
    return raw;
  }
  const schema = "vault_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Pool({ connectionString: url! });
  await admin.query("CREATE SCHEMA " + schema);
  const raw = new PostgresWorkflowRepository(new pg.Pool({ connectionString: url!, options: "-c search_path=" + schema }));
  cleanups.push(async () => {
    await raw.close();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  });
  return raw;
}

const start = (repo: WorkflowRepository) => managedFor(repo)!.start();
const profile = (raw: WorkflowRepository) => createProfile(() => raw);

for (const engine of ["sqlite", "postgres"]) describe.skipIf(engine === "postgres" && !url)(engine, () => {
  it("seals legacy rows including other accounts, the cookie mirror and Sync receipts exactly once", async () => {
    const raw = await database(engine);
    await raw.upsertConnectedStorage(drive);
    await raw.setConnectedStorageStatus(drive.id, "frozen", "expired", createdAt);
    await raw.setSetting("pan115.cookie", cookie);
    await raw.setAccountSetting("other", secret, "connector-token");
    await raw.upsertSyncStateRecord({ accountId, coll: "drive", logicalKey: "115:123", remoteRev: 1,
      localHash: "hash", pushedHash: null, updatedAt: createdAt, envelopeJson: JSON.stringify({ cookie }) });
    const repo = profile(raw);
    await Promise.all([start(repo), start(profile(raw))]);
    const stored = await raw.listConnectedStorages(accountId);
    expect(stored[0]!.payload).toEqual({ sealed: expect.stringMatching(/^mediary:vault:v1:/) });
    expect(await raw.getSetting("pan115.cookie")).not.toContain(cookie);
    expect(await raw.getAccountSetting("other", secret)).not.toContain("connector-token");
    expect((await raw.listSyncStateRecords(accountId))[0]!.envelopeJson).not.toContain("live-secret");
    expect((await repo.listSyncStateRecords!(accountId))[0]!.envelopeJson).toBe(JSON.stringify({ cookie }));
    expect(await repo.getSetting("pan115.cookie")).toBe(cookie);
    expect(await repo.getAccountSetting("other", secret)).toBe("connector-token");
    expect(await repo.listConnectedStorages(accountId)).toMatchObject([{ ...drive, status: "frozen" }]);
    await start(profile(raw));
    expect(await raw.listConnectedStorages(accountId)).toEqual(stored);
    // A rolling upgrade can still encounter plaintext from a previous writer.
    await raw.setSetting("pan115.cookie", "legacy");
    expect(await repo.getSetting("pan115.cookie")).toEqual("legacy");
    if (engine === "sqlite") expect((await readFile(join(dir, "mediary.db"))).includes("live-secret")).toBe(false);
  });

  it("round-trips six providers across uid conflicts, refresh, list, find and atomic unbind", async () => {
    const raw = await database(engine), repo = profile(raw);
    await fc.assert(fc.asyncProperty(fc.string({ minLength: 1, maxLength: 32 }), async value => {
      for (const provider of ["pan115", "quark", "uc", "pan123", "tianyi", "guangya"]) {
        const payload = { accessToken: value, refreshToken: "rotated-secret", sessionKey: value, cookie, token: value };
        await repo.upsertConnectedStorage({ ...drive, provider });
        await repo.upsertConnectedStorage({ ...drive, provider, id: "new", payload });
        const row = await raw.findConnectedStorageByUid(provider, drive.providerUid);
        expect(JSON.stringify(row)).not.toContain("rotated-secret");
        expect(await repo.findConnectedStorageByUid(provider, drive.providerUid)).toMatchObject({ id: "old", payload });
        expect(await repo.tryUnbindConnectedStorage(accountId, drive.id)).toMatchObject({ ok: true, storage: { payload } });
      }
    }), { numRuns: 5 });
  }, 20_000);

  it("preserves opaque JSON values, including legacy null payloads on disconnected drives", async () => {
    const raw = await database(engine), repo = profile(raw);
    await raw.upsertConnectedStorage({ ...drive, payload: null });
    expect((await repo.listConnectedStorages(accountId))[0]!.payload).toBeNull();
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async payload => {
      await repo.upsertConnectedStorage({ ...drive, payload });
      expect((await repo.findConnectedStorageByUid(drive.provider, drive.providerUid))!.payload).toEqual(JSON.parse(JSON.stringify(payload)));
      expect((await raw.listConnectedStorages(accountId))[0]!.payload).toEqual({ sealed: expect.any(String) });
    }), { numRuns: 20, examples: [["opaque-token"]] });
  });

  it("seals settings at both scopes and maintains CAS, blank initialization and multi-key guards", async () => {
    const raw = await database(engine), repo = profile(raw);
    await repo.setAccountSettingsBatch!(accountId, keys.map(key => ({ key, value: "long-secret" })));
    for (const name of keys) {
      await repo.setSetting(name, "global-secret");
      expect(await raw.getSetting(name), name).not.toContain("global-secret");
      expect(await raw.getAccountSetting(accountId, name), name).not.toContain("long-secret");
      expect(await repo.getSetting(name)).toBe("global-secret");
      expect(await repo.getAccountSetting(accountId, name)).toBe("long-secret");
    }
    for (const name of ["llm_vault:v1:abc", "sync:v2:mount:0", "preferred_language"]) {
      const local = await managedFor(repo)!.currentRepository();
      await local.setAccountSetting(accountId, name, "unchanged");
      expect(await raw.getAccountSetting(accountId, name)).toBe("unchanged");
    }
    const large = randomBytes(8192).toString("base64");
    expect(await repo.compareAndSetAccountSetting(accountId, qr, "long-secret", "long-secret")).toBe(false);
    const winners = await Promise.all(["one", "two"].map(next =>
      repo.compareAndSetAccountSetting(accountId, qr, "long-secret", next)));
    expect(winners.filter(Boolean)).toHaveLength(1);
    const current = await repo.getAccountSetting(accountId, qr);
    expect(await repo.compareAndSetAccountSettingsBatch!(accountId, qr, "long-secret", [{ key: qr, value: "stale" }])).toBe(false);
    expect(await repo.compareAndSetAccountSettingsBatch!(accountId, qr, current, [{ key: qr, value: large }])).toBe(true);
    expect(await repo.compareAndSetAccountSettingsGuarded!(accountId, [{ key: qr, expectedValue: large },
      { key: "media_server_plex_token", expectedValue: "long-secret" }], [{ key: secret, value: "next-token" }])).toBe(true);
    expect(await raw.getAccountSetting(accountId, secret)).not.toContain("next-token");
    expect(await repo.getAccountSetting(accountId, secret)).toBe("next-token");
    await repo.setAccountSetting(accountId, token, "");
    expect(await repo.setAccountSettingIfAbsent!(accountId, token, "new-token")).toBe("new-token");
    expect(await repo.setSettingIfAbsent!("session_secret", "ignored")).toBe("global-secret");
    expect(await repo.setAccountSettingIfAbsent!(accountId, token, "ignored")).toBe("new-token");
  });

  it("resolves both Emby formats through the index and refuses duplicates without listing accounts", async () => {
    const raw = await database(engine), repo = profile(raw);
    await raw.createAccount({ id: "other", username: "other", passwordHash: "", groupId: null, isOwner: false, createdAt });
    await start(repo);
    const scan = vi.spyOn(raw, "listAccounts");
    await raw.setAccountSetting(accountId, token, "abc");
    expect((await repo.findAccountBySetting!(token, "abc"))?.id).toBe(accountId);
    await repo.setAccountSetting("other", token, "abc");
    expect(await repo.findAccountBySetting!(token, "abc")).toBeNull();
    await repo.setAccountSetting(accountId, token, "xyz");
    expect((await repo.findAccountBySetting!(token, "abc"))?.id).toBe("other");
    expect((await repo.findAccountBySetting!(token, "xyz"))?.id).toBe(accountId);
    expect(await repo.findAccountBySetting!(token, "bad")).toBeNull();
    expect(scan).not.toHaveBeenCalled();
    expect(await raw.getAccountSetting(accountId, token)).not.toBe("xyz");
  });

  it("seals host keepalive writebacks for both rotating-token providers", async () => {
    const { keepaliveRotatingDriveTokens } = await import("../workflow-runtime");
    const raw = await database(engine), repo = profile(raw);
    for (const provider of ["guangya", "tianyi"]) {
      await repo.upsertConnectedStorage({ ...drive, id: provider, provider, payload: {
        accessToken: "first", refreshToken: "initial", deviceId: "pinned", sessionKey: "old-session",
      } });
    }
    const results = await keepaliveRotatingDriveTokens(accountId, {
      repository: repo, force: true,
      probe: async (_row, _credential, refresh) => refresh({
        accessToken: "rotated-access", refreshToken: "rotated-refresh", sessionKey: "rotated-session",
      }),
    });
    expect(results.map(r => r.outcome)).toEqual(["ok", "ok"]);
    expect(JSON.stringify(await raw.listConnectedStorages(accountId))).not.toContain("rotated-");
    for (const row of await repo.listConnectedStorages(accountId)) {
      expect(row.payload).toMatchObject({ accessToken: "rotated-access", refreshToken: "rotated-refresh" });
    }
  }, 20_000);

  it("commits encrypted snapshots, rejects stale writes and imports into a separately sealed cinema", async () => {
    const raw = await database(engine), repo = profile(raw);
    await repo.upsertConnectedStorage(drive);
    await repo.setAccountSetting(accountId, secret, "old");
    const expected = await repo.readSyncProjection!(accountId);
    const before = expected.connected_storages[0]!, setting = expected.account_settings[0]!;
    const batch = { accountId, expected, states: [], changes: [
      { table: "connected_storages" as const, before, after: { ...before, payload: JSON.stringify({ cookie: "fresh-cookie" }) } },
      { table: "account_settings" as const, before: setting, after: { ...setting, value: "fresh-connector" } },
    ] };
    const next = await repo.commitSyncProjection!(batch);
    expect(next).toBeTruthy();
    expect(await repo.commitSyncProjection!(batch)).toBeNull();
    expect(JSON.stringify(await raw.readSyncProjection(accountId))).not.toContain("fresh-");
    expect(await repo.getAccountSetting(accountId, secret)).toBe("fresh-connector");
    const cinema = await openPartition({ dataDir: dir }, "a".repeat(32), randomBytes(32), true);
    cleanups.push(() => cinema.close());
    await importLocal({ local: next!, repo: cinema.repo, accountId, device: "dev_a", now: Date.now(),
      dataDir: dir, directory: dir, modes: { old: "synced" }, start: true, revision: "rev" });
    expect((await cinema.repo.listConnectedStorages(accountId))[0]!.payload).toMatchObject({ cookie: "fresh-cookie" });
  });

  it("preserves string and primitive JSON payload types across readSyncProjection and label-only projection commits", async () => {
    const raw = await database(engine), repo = profile(raw);
    for (const payload of ["opaque-token", "null", "123", null, 42, false, ["a", 1], { cookie }]) {
      await repo.upsertConnectedStorage({ ...drive, label: "before", payload });
      const expected = await repo.readSyncProjection!(accountId);
      const before = expected.connected_storages[0]!;
      expect(typeof before.payload).toBe("string");
      expect(JSON.parse(before.payload as string)).toEqual(payload);
      expect(calibrationInventory(expected, accountId).storages[0]!.payload).toEqual(payload);
      const next = await repo.commitSyncProjection!({
        accountId,
        expected,
        states: [],
        changes: [{ table: "connected_storages", before, after: { ...before, label: "renamed" } }],
      });
      expect(next).toBeTruthy();
      expect(JSON.parse(next!.connected_storages[0]!.payload as string)).toEqual(payload);
      const stored = (await repo.listConnectedStorages(accountId))[0]!;
      expect(stored.label).toBe("renamed");
      expect(stored.payload).toEqual(payload);
      expect(typeof stored.payload).toBe(typeof payload);
    }
    // Also verify rolling-upgrade unsealed string payloads in raw storage survive readSyncProjection.
    await raw.upsertConnectedStorage({ ...drive, label: "legacy", payload: "opaque-unsealed" });
    const legacyProj = await repo.readSyncProjection!(accountId);
    expect(JSON.parse(legacyProj.connected_storages[0]!.payload as string)).toBe("opaque-unsealed");
  });

  it("refuses a mismatched key or missing marker before any overwrite", async () => {
    const raw = await database(engine), repo = profile(raw);
    await repo.upsertConnectedStorage(drive);
    const snapshot = await raw.listConnectedStorages(accountId);
    vi.stubEnv("MEDIARY_MASTER_KEY", randomBytes(32).toString("hex"));
    await expect(profile(raw).upsertConnectedStorage({ ...drive, payload: {} })).rejects.toThrow(/MEDIARY_MASTER_KEY/);
    await raw.deleteSetting(marker);
    await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
    expect(await raw.getSetting(marker)).toBeNull();
    expect(await raw.listConnectedStorages(accountId)).toEqual(snapshot);
  });

  it("does not overwrite a concurrent credential refresh during backfill", async () => {
    const raw = await database(engine), repo = profile(raw);
    await start(repo);
    await raw.upsertConnectedStorage(drive);
    await raw.setSetting("pan115.cookie", cookie);
    await raw.setAccountSetting(accountId, qr, "prior");
    const migrate = raw.migrateCredentials.bind(raw);
    // Force a newer committed value to win between snapshot and guarded UPDATE.
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const paused = new Promise<void>(resolve => {
      vi.spyOn(raw, "migrateCredentials").mockImplementationOnce(async (names, transform) => {
        const snapshot = new Map<string, string>();
        await migrate(names, row => { snapshot.set(row.scope, row.value); return null; });
        resolve();
        await barrier;
        await migrate(names, row => {
          row.value = snapshot.get(row.scope)!;
          return transform(row);
        });
      });
    });
    const backfill = start(profile(raw));
    await paused;
    await repo.upsertConnectedStorage({ ...drive, payload: { cookie: "new-login" } });
    await repo.setSetting("pan115.cookie", "new-login");
    await repo.setAccountSetting(accountId, qr, "new-session");
    release();
    await backfill;
    expect((await repo.listConnectedStorages(accountId))[0]!.payload).toEqual({ cookie: "new-login" });
    expect(await repo.getSetting("pan115.cookie")).toBe("new-login");
    expect(await repo.getAccountSetting(accountId, qr)).toBe("new-session");
  });

  it("authenticates the provider uid, account and setting name, even with the correct master key", async () => {
    const raw = await database(engine), repo = profile(raw);
    await repo.upsertConnectedStorage(drive);
    await repo.setAccountSetting(accountId, secret, "cannot-move");
    const box = (await raw.listConnectedStorages(accountId))[0]!.payload;
    await raw.upsertConnectedStorage({ ...drive, id: "wrong", providerUid: "other", payload: box });
    await raw.setAccountSetting("other", secret, (await raw.getAccountSetting(accountId, secret))!);
    await raw.setAccountSetting(accountId, qr, (await raw.getAccountSetting(accountId, secret))!);
    await expect(repo.getAccountSetting("other", secret)).rejects.toThrow(/MEDIARY_MASTER_KEY/);
    await expect(repo.getAccountSetting(accountId, qr)).rejects.toThrow(/MEDIARY_MASTER_KEY/);
    await expect(repo.listConnectedStorages(accountId)).rejects.toThrow(/MEDIARY_MASTER_KEY/);
    await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  });
});

it("migrates the desktop file including the retired full-value index and old WAL frames", async () => {
  const path = join(dir, "mediary.db");
  const legacy = new Database(path);
  legacy.exec("CREATE TABLE account_settings(account_id TEXT, key TEXT, value TEXT, PRIMARY KEY(account_id, key));" +
    "CREATE INDEX account_settings_key_value ON account_settings(key, value)");
  for (let i = 0; i < 50; i++) legacy.prepare("INSERT INTO account_settings VALUES (?, ?, ?)").run("user" + i, token, cookie + i);
  legacy.close();
  const repo = profile(await database("sqlite"));
  await start(repo);
  expect(await repo.getAccountSetting("user1", token)).toBe(cookie + "1");
  expect((await readFile(path)).includes("live-secret")).toBe(false);
  expect((await readFile(path + "-wal")).includes("live-secret")).toBe(false);
});

it("retries WAL truncation across busy read transactions even after rows are already encrypted", async () => {
  const path = join(dir, "mediary.db");
  const writer = new Database(path);
  cleanups.push(() => { if (writer.open) writer.close(); });
  writer.pragma("journal_mode = WAL");
  writer.exec("CREATE TABLE account_settings(account_id TEXT, key TEXT, value TEXT, PRIMARY KEY(account_id, key));");
  writer.prepare("INSERT INTO account_settings VALUES (?, ?, ?)").run(accountId, token, cookie);

  const raw = await database("sqlite");
  writer.close();
  // Hold an active WAL read snapshot on a separate connection so TRUNCATE returns busy=1.
  const reader = new Database(path, { readonly: true });
  cleanups.push(() => { if (reader.open) reader.close(); });
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM account_settings").get();

  const repo1 = profile(raw);
  await expect(start(repo1)).rejects.toThrow(/WAL checkpoint busy/);
  expect(await raw.getSetting("primary_vault:v1:wal_cleaned")).toBeNull();
  expect((await readFile(path + "-wal")).includes("live-secret")).toBe(true);

  // Even though all credential rows are now encrypted (updates.length === 0),
  // a fresh initialization still attempts WAL truncation and refuses to complete while busy.
  const repo2 = profile(raw);
  await expect(start(repo2)).rejects.toThrow(/WAL checkpoint busy/);

  // Once the reader releases its snapshot, initialization completes and scrubs the WAL.
  reader.exec("COMMIT");
  reader.close();

  await start(repo2);
  expect(await raw.getSetting("primary_vault:v1:wal_cleaned")).toBe("1");
  expect(await repo2.getAccountSetting(accountId, token)).toBe(cookie);
  expect((await readFile(path)).includes("live-secret")).toBe(false);
  expect((await readFile(path + "-wal")).includes("live-secret")).toBe(false);
}, 25_000);

it("truncates pre-upgrade WAL plaintext frames and scrubs checkpointed deleted credentials from mediary.db", async () => {
  const path = join(dir, "mediary.db");
  const writer = new Database(path);
  cleanups.push(() => { if (writer.open) writer.close(); });
  writer.pragma("journal_mode = WAL");
  writer.pragma("secure_delete = OFF");
  writer.exec("CREATE TABLE account_settings(account_id TEXT, key TEXT, value TEXT, PRIMARY KEY(account_id, key));");
  writer.prepare("INSERT INTO account_settings VALUES (?, ?, ?)").run(accountId, token, cookie);
  writer.pragma("wal_checkpoint(FULL)");
  writer.prepare("DELETE FROM account_settings WHERE account_id = ? AND key = ?").run(accountId, token);
  writer.pragma("wal_checkpoint(TRUNCATE)");
  writer.prepare("INSERT INTO account_settings VALUES (?, ?, ?)").run("wal-only", token, "wal-plaintext-secret");
  writer.prepare("DELETE FROM account_settings WHERE account_id = ? AND key = ?").run("wal-only", token);

  // Confirm pre-upgrade freed cell bytes exist in mediary.db AND WAL frames exist in mediary.db-wal
  expect((await readFile(path)).includes("live-secret")).toBe(true);
  const raw = await database("sqlite");
  writer.close();
  expect((await readFile(path + "-wal")).includes("wal-plaintext-secret")).toBe(true);

  const repo = profile(raw);
  await start(repo);
  expect(await raw.getSetting("primary_vault:v1:wal_cleaned")).toBe("1");
  expect((await readFile(path)).includes("live-secret")).toBe(false);
  expect((await readFile(path)).includes("wal-plaintext-secret")).toBe(false);
  expect((await readFile(path + "-wal")).includes("live-secret")).toBe(false);
  expect((await readFile(path + "-wal")).includes("wal-plaintext-secret")).toBe(false);
});

it("imports the protected standalone drive, registers a mounted login and shares it with a viewer", async () => {
  const raw = await database("sqlite"), repo = profile(raw);
  await repo.upsertConnectedStorage(drive);
  const local = await managedFor(repo)!.currentRepository();
  const t = await managedFixture();
  cleanups.push(() => t.close());
  const host = t.device("desktop", accountId, local), viewer = t.device();
  await host.start();
  expect((await host.repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({ cookie });
  const fresh = { ...drive, id: "new", providerUid: "456", payload: { cookie: "UID=456; SEID=first-login" } };
  await host.s.registerLogin(fresh);
  const stored = (await host.s.accountView()).drives.find(d => d.storageId === fresh.id)!;
  await host.s.action({ op: "drive", mode: "synced", storageId: stored.storageId });
  await viewer.joinCinema();
  for (const db of [local, host.repo, viewer.repo]) {
    expect((await db.findConnectedStorageByUid("pan115", "456"))?.payload).toMatchObject(fresh.payload);
  }
  expect(JSON.stringify(await raw.listConnectedStorages(accountId))).not.toContain("first-login");
}, 20_000);

it("loads the exact same external key from a mounted file and fails closed when it disappears", async () => {
  const raw = await database("sqlite");
  await profile(raw).setSetting("pan115.cookie", cookie);
  expect(await raw.getSetting(marker)).not.toBeNull();
  const file = join(dir, "operator-key");
  await writeFile(file, Buffer.from(key, "hex").toString("base64") + "\n");
  vi.stubEnv("MEDIARY_MASTER_KEY", undefined);
  vi.stubEnv("MEDIARY_MASTER_KEY_FILE", file);
  expect(await profile(raw).getSetting("pan115.cookie")).toBe(cookie);
  await unlink(file);
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  vi.stubEnv("MEDIARY_MASTER_KEY_FILE", undefined);
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  expect(await readdir(dir)).not.toContain(".vault-keys");
});

it("refuses invalid external configuration without generating a fallback key", async () => {
  const raw = await database("sqlite");
  vi.stubEnv("MEDIARY_MASTER_KEY", "not-a-master-key");
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  vi.stubEnv("MEDIARY_MASTER_KEY", key);
  vi.stubEnv("MEDIARY_MASTER_KEY_FILE", join(dir, "missing"));
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  expect(await raw.getSetting(marker)).toBeNull();
  expect(await readdir(dir)).not.toContain(".vault-keys");
});

it("uses the private desktop key service across restarts and never falls back when it is locked", async () => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  vi.stubEnv("MEDIARY_MASTER_KEY", undefined);
  const desktop = vi.spyOn(protection, "desktopKeys").mockImplementation(async () => Buffer.from(key, "hex"));
  const raw = await database("sqlite");
  await profile(raw).upsertConnectedStorage(drive);
  const { id } = JSON.parse((await raw.getSetting(marker))!);
  expect(desktop).toHaveBeenCalledWith("create", id);
  expect(await profile(raw).listConnectedStorages(accountId)).toMatchObject([drive]);
  expect(desktop).toHaveBeenLastCalledWith("get", id);
  desktop.mockRejectedValue(new Error("locked"));
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  expect(desktop).toHaveBeenCalledTimes(3);
  vi.stubEnv("MEDIARY_MASTER_KEY", key);
  expect(await profile(raw).listConnectedStorages(accountId)).toMatchObject([drive]);
  expect(desktop).toHaveBeenCalledTimes(3);
  expect(await readdir(dir)).not.toContain(".vault-keys");
});

it.skipIf(!process.getuid)("stores a single private NAS key and never replaces a lost file", async () => {
  vi.stubEnv("MEDIARY_MASTER_KEY", undefined);
  const raw = await database("sqlite");
  await Promise.all([start(profile(raw)), start(profile(raw))]);
  const root = join(dir, ".vault-keys");
  const names = await readdir(root);
  expect(names).toHaveLength(1);
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  const file = join(root, names[0]!);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await profile(raw).setSetting("pan115.cookie", cookie);
  expect(await profile(raw).getSetting("pan115.cookie")).toBe(cookie);
  await unlink(file);
  await expect(start(profile(raw))).rejects.toThrow(/MEDIARY_MASTER_KEY/);
  expect(await readdir(root)).toEqual([]);
});
