import { workerCinema } from "../../../../packages/workflow/tests/fixtures/v2-wire.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commitCalibration, DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository, PostgresWorkflowRepository, SqliteWorkflowRepository, saveLocalSubtitleFile, readLocalSubtitleFile,
  deleteLocalSubtitleFileAndRecord, writePlaybackReport, PLAYBACK_TICKS_PER_SECOND, type WorkflowRepository,
} from "@media-track/workflow";
import { advanceHlcLocal, canonicalJsonStringify, deriveEntityKey, openSyncRecord, runSyncCycle, sealSyncRecord, type SyncApplyBatch } from "@media-track/workflow/sync";
import { Projection, entity, wireHash } from "./projection";
import { RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";
import { defaultWorkspace, loadCueWorkspace, loadCueWorkspacePrefix, readTokenFor } from "../cue/cue-workspace";
import { computeCueEditionPreferenceFingerprint, computeCueEditionStateFingerprint, CUE_FEED_EDITION_SETTING_KEY, loadOrGenerateCueEdition,
  regenerateCueEditionIfDirty, toShanghaiIssueDate, type StoredCueEdition } from "../feed/edition";

vi.mock("server-only", () => ({}));

const accountId = DEFAULT_ACCOUNT_ID;
const configKey = "sync:v1:local_config";
const now = "2026-03-11T12:00:00.000Z";
const cueEdition: StoredCueEdition = { generatedAt: now, issueDate: toShanghaiIssueDate(now), source: "llm", stateFingerprint: "fingerprint",
  units: [{ tmdbId: 42, mediaType: "movie", title: "今日看片 🎬", year: 2026, posterPath: null, anchorLabel: "本期精选", reason: "今晚下班后看。" }] };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function sqlite() {
  const sql = new Database(":memory:");
  cleanups.push(() => { sql.close(); });
  return { sql, repo: new SqliteWorkflowRepository(sql) };
}

const syncPgUrl = process.env.MEDIA_TRACK_TEST_SYNC_POSTGRES_URL ||
  (process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES === "1" ? process.env.MEDIA_TRACK_POSTGRES_URL : undefined);

async function postgresReplica() {
  const connectionString = syncPgUrl!;
  const schema = `sync_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Pool({ connectionString });
  cleanups.push(() => admin.end());
  await admin.query(`CREATE SCHEMA ${schema}`);
  cleanups.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); });
  const postgres = new PostgresWorkflowRepository(new pg.Pool({ connectionString, options: `-c search_path=${schema}` }));
  cleanups.push(() => postgres.close());
  return postgres;
}

const title = { id: "tmdb_tv_701", type: "anime" as const, tmdbId: 701, title: "Sync Show", originalTitle: "Sync Show", year: 2025, aliases: ["one"] };
const longestId = "987654321234567890";
const watch = { accountId, tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 1, episodeNumber: 1,
  positionTicks: 15_000_000, durationTicks: 20_000_000, played: true, playCount: 1, lastPlayedAt: now };
const pikpakAccess = (version: number) => "header." + Buffer.from(JSON.stringify({ sub: "pikpak-uid", version })).toString("base64url") + ".test";
const driveList = [
  ["pikpak", { accessToken: pikpakAccess(2), refreshToken: "pikpak-second", deviceCode: "private-login" }],
  ["pan115", { cookie: "UID=one" }], ["quark", { cookie: "UID=two; __puus=local-only", streamHeaders: { Authorization: "private" } }],
  ["uc", { cookie: "UID=three; __puus=other" }], ["guangya", { accessToken: "AT", refreshToken: "RT", deviceId: "phone" }],
  ["pan123", { token: "123-source" }], ["tianyi", { accessToken: "TAT", refreshToken: "TRT", sson: "SSO", sessionKey: "local-session", sessionSecret: "local-secret", familySessionKey: "local-family" }],
] as const;

async function setupSync() {
  const worker = await workerCinema();
  cleanups.push(worker.close);
  const { keys, client } = worker;
  const folder = await mkdtemp(join(tmpdir(), "mediary-sync-test-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const a = sqlite(), b = sqlite();
  const rootA = join(folder, "a"), rootB = join(folder, "b");
  const run = (repo: WorkflowRepository, deviceId: string, rootDir: string, pageSize = 3) => runSyncCycle({
    adapter: new RepositorySyncAdapter(repo, accountId, deviceId, { rootDir }), keys, client, deviceId: client.managedDevice, pageSize,
  });
  return { a, b, worker, rootA, rootB, run, cycleA: () => run(a.repo, "device-a", rootA), cycleB: () => run(b.repo, "device-b", rootB) };
}

function seedSeason(sql: Database.Database, id: string, storageId: string, number = 1) {
  sql.prepare("INSERT OR IGNORE INTO media_titles VALUES (?, ?)").run(title.id, JSON.stringify(title));
  sql.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?, ?, ?, ?, ?)")
    .run(id, title.id, accountId, storageId, JSON.stringify({ id, mediaTitleId: title.id, seasonNumber: number,
      status: "active", qualityPreference: "any", storageDirectoryId: "folder", totalEpisodes: 8, latestAiredEpisode: 2, latestAiredSource: "tmdb" }));
}

async function writeWorkspace(repo: SqliteWorkflowRepository, notes: Record<string, string>) {
  const files = defaultWorkspace().map(f => ({ ...f, content: notes[f.path] ?? f.content }));
  const extra = Object.entries(notes).filter(([path]) => path.startsWith("memories/")).map(([path, content]) => ({
    ...files[0]!, path, slug: path.slice(9, -3), kind: "memory" as const, title: path.slice(9, -3), subtitle: "", summary: "",
    builtin: false, resettable: false, deletable: true, content,
  }));
  const index = [...files, ...extra].map(({ content, ...meta }) => ({ ...meta, readToken: readTokenFor(content) }));
  await repo.setAccountSettingsBatch(accountId, [
    ...[...files, ...extra].map(f => ({ key: `cue:ws:${f.kind === "root" ? "root" : "mem"}:${f.slug}`, value: f.content })),
    { key: "cue:ws:index", value: JSON.stringify(index) }, { key: "cue:ws:v2_migrated", value: "1" },
  ]);
}

function workspaceEdit(repo: SqliteWorkflowRepository, name: string, content: string) {
  return repo.setAccountSetting(accountId, `cue:ws:mem:${name}`, content);
}

describe.each(["SQLite", "PostgreSQL"])("drive compatibility on %s", engine => {
  const test = it.runIf(engine === "SQLite" || !!syncPgUrl);
  const database = async () => engine === "SQLite" ? sqlite().repo : postgresReplica();
  type RecordIn = SyncApplyBatch["records"][number];
  const hlc = advanceHlcLocal(null, Date.parse(now), "peer");
  function remote(coll: RecordIn["coll"], logicalKey: string, payload: unknown, deleted = false): RecordIn {
    const envelope = { logicalKey, deviceId: "peer", hlc, payload, deleted } as RecordIn["envelope"];
    const localHash = wireHash(canonicalJsonStringify(envelope));
    return { coll, envelope, remoteRev: 8, expectedLocalHash: null, localHash, pushedHash: localHash };
  }
  const batch = (...records: RecordIn[]): SyncApplyBatch => ({
    records, checkpoint: { cursor: 8, hlc }, blobs: [], workspaceConflicts: [],
  });
  const drive = { provider: "future-disk_2", providerUid: "u:1", label: "Future", createdAt: now, credentialEpoch: 1, credential: "opaque" };
  const future = remote("drive", "future-disk_2:u:1", drive);
  const known = remote("drive", "115:1234", { ...drive, provider: "115", providerUid: "1234", credential: '{"cookie":"UID=1234"}' });
  const series = remote("title", "tv:701", title);
  const season = (driveKey: string) => remote("season", `tv:701:s1:${driveKey}`, { titleKey: "tv:701", driveKey, seasonNumber: 1, status: "active" });
  const futureSeason = season(future.envelope.logicalKey);
  const progress = remote("progress", "tv:701:s1:e1", { ...watch, positionTicks: "15000000", durationTicks: "20000000" });

  test("B01 commits known drives and progress while retaining an unknown drive and its children without echo", async () => {
    const repo = await database();
    const adapter = new RepositorySyncAdapter(repo, accountId, "viewer");
    await adapter.loadCheckpoint();
    const child = remote("episode", futureSeason.envelope.logicalKey, { episodes: { S01E01: { status: "obtained" } } });
    await adapter.applyRemoteBatch(batch(futureSeason, known, child, series, future, progress, season("115:1234")));
    const rows = await repo.readSyncProjection(accountId);
    expect(rows.connected_storages).toMatchObject([{ provider: "pan115", provider_uid: "1234" }]);
    expect(rows.tracked_seasons).toMatchObject([{ connected_storage_id: rows.connected_storages[0]!.id }]);
    expect(rows.episode_states).toEqual([]);
    expect(rows.playback_progress).toHaveLength(1);
    for (const { coll, envelope, localHash } of [future, futureSeason, child]) {
      const state = await repo.getSyncStateRecord({ accountId, coll, logicalKey: envelope.logicalKey });
      expect(state).toMatchObject({ projectionHash: null, localHash, pushedHash: localHash, remoteRev: 8 });
      expect(JSON.parse(state!.envelopeJson)).toEqual(envelope);
    }
    expect((await adapter.loadCheckpoint()).cursor).toBe(8);
    expect((await adapter.listDirtyRecords()).filter(r => r.envelope.logicalKey.includes("future-disk"))).toEqual([]);
  });

  test("B01b preserves futureOptions on an unsupported drive across runSyncCycle pull, host reconciliation, and re-export", async () => {
    const { worker } = await setupSync();
    const { keys, client } = worker;
    const repo = await database();
    const peerHlc = advanceHlcLocal(null, Date.parse(now), "future-peer");
    const logicalKey = "future-disk_2:u:1";
    const futurePayload = {
      ...drive,
      rootCid: "root-1",
      moviesCid: null,
      tvCid: null,
      animeCid: null,
      futureOptions: { endpoint: "https://dav.example", protocols: ["v3", "quic"] },
    };
    const ek = await deriveEntityKey(keys.kId, "drive", logicalKey);
    const ct = await sealSyncRecord(keys, {
      coll: "drive",
      ek,
      targetRev: 1,
      logicalKey,
      hlc: peerHlc,
      deviceId: "future-peer",
      deleted: false,
      payload: futurePayload,
    });
    await client.pushBatch([{ coll: "drive", ek, expectedRev: 0, deleted: false, hlc: peerHlc, device: "future-peer", ct }], null);

    const hostAdapter = new RepositorySyncAdapter(repo, accountId, client.managedDevice, {
      managed: { role: "host", surface: "desktop", now: () => Date.parse(now) + 1000 },
    });
    const first = await runSyncCycle({ adapter: hostAdapter, keys, client, deviceId: client.managedDevice });
    expect(first.pulled).toBe(1);
    expect(first.pushed).toBe(0);
    const state = (await repo.getSyncStateRecord({ accountId, coll: "drive", logicalKey }))!;
    expect(state.localHash).toBe(state.pushedHash);
    expect(JSON.parse(state.envelopeJson).payload).toEqual(futurePayload);

    // Even if forced to re-export (e.g. after merging), exportEnvelope keeps unknown fields intact.
    await repo.upsertSyncStateRecord({ ...state, pushedHash: "force-reexport", expectedLocalHash: state.localHash });
    const second = await runSyncCycle({ adapter: hostAdapter, keys, client, deviceId: client.managedDevice });
    expect(second.pushed).toBe(1);
    const page = await client.changes(0, 10);
    const roundTripped = await openSyncRecord(keys, { ...page.changes[0]!, coll: "drive", ek });
    expect(roundTripped.payload).toEqual(futurePayload);
  });

  test("B02 does not revive a historical alias, including when its child arrives on a later page", async () => {
    const repo = await database();
    await repo.setAccountSetting(accountId, "sync:v1:drive_aliases", JSON.stringify({ [future.envelope.logicalKey]: "cs_retired" }));
    const adapter = new RepositorySyncAdapter(repo, accountId, "viewer");
    await adapter.loadCheckpoint();
    await adapter.applyRemoteBatch(batch(future, series, progress));
    await adapter.loadCheckpoint();
    await adapter.applyRemoteBatch({ ...batch(futureSeason), checkpoint: { cursor: 9, hlc } });
    expect((await repo.readSyncProjection(accountId)).tracked_seasons).toEqual([]);
    expect((await adapter.loadCheckpoint()).cursor).toBe(9);
  });

  test("B03 accepts a future drive tombstone without creating a storage or alias", async () => {
    const repo = await database();
    const adapter = new RepositorySyncAdapter(repo, accountId, "viewer");
    await adapter.loadCheckpoint();
    await adapter.applyRemoteBatch(batch(remote("drive", "future-disk_2:u:1", null, true), progress));
    expect((await repo.readSyncProjection(accountId)).connected_storages).toEqual([]);
    expect(await repo.getAccountSetting(accountId, "sync:v1:drive_aliases")).toBeFalsy();
    expect((await adapter.loadCheckpoint()).cursor).toBe(8);
  });

  test.each([
    ["B04", "115:1", { provider: 115, providerUid: "1" }],
    ["B05", "Disk:1", { provider: "Disk", providerUid: "1" }],
    ["B05", `${"a".repeat(65)}:u:1`, { provider: "a".repeat(65) }],
    ["B06", "115:1", { provider: "115", providerUid: 1 }],
    ["B07", "future-disk_2:", { providerUid: "" }],
    ["B07", "future-disk_2:u:1", { providerUid: " u:1 " }],
    ["B08", "future-disk_2:a\nb", { providerUid: "a\nb" }],
    ["B09", "future-disk_2:not-the-uid", {}],
    ["B09", "115:wrong", { provider: "115" }],
    ["B09", "115:wrong", null],
  ] as const)("%s rejects corrupt identity %s before committing sibling rows or the cursor", async (_, key, fields) => {
    const repo = await database();
    const adapter = new RepositorySyncAdapter(repo, accountId, "viewer");
    await adapter.loadCheckpoint();
    await expect(adapter.applyRemoteBatch(batch(known, progress, remote("drive", key, fields && { ...drive, ...fields }))))
      .rejects.toThrow("Invalid synced drive identity");
    expect((await repo.readSyncProjection(accountId)).connected_storages).toEqual([]);
    expect(await repo.listSyncStateRecords(accountId)).toEqual([]);
    expect((await adapter.loadCheckpoint()).cursor).toBe(0);
  });

  test("B10 publishes all six legacy acquisition providers before PikPak, stable across reloads", async () => {
    const repo = await database();
    await repo.setAccountSetting(accountId, configKey, JSON.stringify({ enabled: true }));
    for (const [provider, payload] of driveList) await repo.upsertConnectedStorage({ id: `cs_${provider}`, accountId, provider,
      providerUid: `${provider}-uid`, payload, label: provider, rootCid: "root", createdAt: now });
    const adapter = new RepositorySyncAdapter(repo, accountId, "host", {
      managed: { role: "host", surface: "nas", now: () => Date.parse(now) }, primaryMobileSettings: async () => new Map(),
    });
    await adapter.loadCheckpoint();
    const device = await adapter.getLocalRecord("device", "host");
    const providers = ["115", "123", "guangya", "quark", "tianyi", "uc", "pikpak"];
    expect(device?.envelope.payload).toMatchObject({ acquireTargets: providers.map(provider => ({ channels: [provider] })) });
    await adapter.loadCheckpoint();
    expect(await adapter.getLocalRecord("device", "host")).toEqual(device);
  });
});

describe("optional title genre projection", () => {
  it("drops legacy names on collect and preserves local IDs against absent or invalid remote fields", async () => {
    const { sql, repo } = sqlite();
    seedSeason(sql, "one", "__unscoped__");
    sql.prepare("UPDATE media_titles SET payload=?").run(JSON.stringify({ ...title, genres: ["动画"] }));
    const projection = new Projection(accountId, await repo.readSyncProjection(accountId));
    const logicalKey = "tv:701";
    const current = () => projection.collect().get(entity("title", logicalKey))!;
    expect(current().payload).not.toHaveProperty("genres");
    const apply = (genres?: unknown) => projection.apply("title", { logicalKey, deviceId: "other", deleted: false,
      hlc: advanceHlcLocal(null, 1, "other"), payload: { ...title, ...(genres === undefined ? {} : { genres }) } }, current());
    apply([35, 16, 16]); apply(); apply(["动画", 16]);
    expect(current().payload).toHaveProperty("genres", [16, 35]);
    apply([]);
    expect(current().payload).toHaveProperty("genres", []);
  });

  it("replicates a pure fill once and converges without another title write", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    seedSeason(a.sql, "one", "__unscoped__");
    await cycleA(); await cycleB();
    expect(await a.repo.compareAndSetTitleGenres({ ...title, accountId, genres: [16, 35] })).toBe(true);
    await cycleA(); await cycleB(); await cycleA();
    expect((await b.repo.listTrackedSeasonStates(accountId))[0]?.title.genres).toEqual([16, 35]);
    const writes = vi.spyOn(a.repo, "commitSyncProjection");
    await cycleA(); await cycleB(); await cycleA();
    expect(writes.mock.calls.flatMap(([arg]) => arg.states).filter(row => row.coll === "title")).toEqual([]);
  });

  it.each(["rows", "utf8"])("defers only the optional fill near %s quota, even across an unrelated pull", async mode => {
    const { repo, sql } = sqlite();
    seedSeason(sql, "one", "__unscoped__");
    const adapter = new RepositorySyncAdapter(repo, accountId, "host");
    await adapter.loadCheckpoint();
    const read = () => repo.getSyncStateRecord({ accountId, coll: "title", logicalKey: "tv:701" });
    const prior = (await read())!;
    const plain = repo.listSyncStateRecords.bind(repo);
    // Non-projected lease records avoid fabricating a tracked catalogue or storing 56 MiB in SQLite.
    const pad = mode === "rows" ? "" : "影".repeat(20000);
    const envelopeJson = JSON.stringify({ ...JSON.parse(prior.envelopeJson), payload: { pad } });
    const extra = Array.from({ length: mode === "rows" ? 45000 : 980 }, (_, i) => ({ ...prior,
      coll: "lease", logicalKey: `pad:${i}`, projectionHash: null, envelopeJson }));
    vi.spyOn(repo, "listSyncStateRecords").mockImplementation(async id => [...await plain(id), ...extra]);
    expect(await repo.compareAndSetTitleGenres({ ...title, accountId, genres: [16] })).toBe(true);
    await repo.upsertPlaybackProgress(watch);
    const checkpoint = await adapter.loadCheckpoint();
    expect((await adapter.listDirtyRecords()).some(r => r.coll === "progress")).toBe(true);
    await adapter.applyRemoteBatch({ records: [], blobs: [], checkpoint, workspaceConflicts: [] });
    expect(await read()).toEqual(prior);
    sql.prepare("UPDATE media_titles SET payload=json_set(payload, '$.title', 'New name')").run();
    await adapter.loadCheckpoint();
    expect(JSON.parse((await read())!.envelopeJson).payload).toMatchObject({ genres: [16], title: "New name" });
  });

  it("pushes a quota-deferred genre fill exactly once after a self-echo without genres once quota frees up", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    seedSeason(a.sql, "one", "__unscoped__");
    // Initial push sends title without genres.
    await cycleA();
    await cycleB();
    // Local genre fill occurs while near quota so loadCheckpoint skips uploading it.
    expect(await a.repo.compareAndSetTitleGenres({ ...title, accountId, genres: [16] })).toBe(true);
    const plain = a.repo.listSyncStateRecords.bind(a.repo);
    const prior = (await a.repo.getSyncStateRecord({ accountId, coll: "title", logicalKey: "tv:701" }))!;
    const extra = Array.from({ length: 45_000 }, (_, i) => ({
      ...prior, coll: "lease", logicalKey: `pad:${i}`, projectionHash: null,
    }));
    const listSpy = vi.spyOn(a.repo, "listSyncStateRecords").mockImplementation(async id => [...await plain(id), ...extra]);

    // Pull a self-echo of the title (still without genres) by resetting cursor on adapter.
    const configRow = (await a.repo.getAccountSetting(accountId, configKey))!;
    await a.repo.setAccountSetting(accountId, configKey, JSON.stringify({ ...JSON.parse(configRow), cursor: 0 }));
    await cycleA();
    expect((await a.repo.getSyncStateRecord({ accountId, coll: "title", logicalKey: "tv:701" }))!.localHash)
      .toBe(prior.localHash);

    // Free quota: the deferred fill must push exactly once and replicate to b.
    listSpy.mockRestore();
    const writes = vi.spyOn(a.repo, "commitSyncProjection");
    await cycleA();
    const titleUploads = writes.mock.calls.flatMap(([arg]) => arg.states).filter(row => row.coll === "title");
    expect(titleUploads).toHaveLength(1);
    expect(JSON.parse(titleUploads[0]!.envelopeJson).payload).toMatchObject({ genres: [16] });
    await cycleB();
    expect((await b.repo.listTrackedSeasonStates(accountId))[0]?.title.genres).toEqual([16]);

    // Pull a's own rev-2 ack before asserting zero subsequent title writes.
    await cycleA();
    writes.mockClear();
    await cycleA(); await cycleB(); await cycleA();
    expect(writes.mock.calls.flatMap(([arg]) => arg.states).filter(row => row.coll === "title")).toEqual([]);
  });

  it("never defers explicit genre clears or edits to verified genres when near quota", async () => {
    const { repo, sql } = sqlite();
    seedSeason(sql, "one", "__unscoped__");
    sql.prepare("UPDATE media_titles SET payload=json_set(payload, '$.genres', json('[16]'))").run();
    const adapter = new RepositorySyncAdapter(repo, accountId, "host");
    await adapter.loadCheckpoint();
    const read = () => repo.getSyncStateRecord({ accountId, coll: "title", logicalKey: "tv:701" });
    const prior = (await read())!;
    const plain = repo.listSyncStateRecords.bind(repo);
    const extra = Array.from({ length: 45_000 }, (_, i) => ({
      ...prior, coll: "lease", logicalKey: `pad:${i}`, projectionHash: null,
    }));
    vi.spyOn(repo, "listSyncStateRecords").mockImplementation(async id => [...await plain(id), ...extra]);

    // Explicit clear [16] -> [] must still be authored and queued dirty.
    sql.prepare("UPDATE media_titles SET payload=json_set(payload, '$.genres', json('[]'))").run();
    await adapter.loadCheckpoint();
    const cleared = (await read())!;
    expect(cleared.localHash).not.toBe(prior.localHash);
    expect(JSON.parse(cleared.envelopeJson).payload).toMatchObject({ genres: [] });
    expect((await adapter.listDirtyRecords()).some(r => r.coll === "title" && r.envelope.logicalKey === "tv:701")).toBe(true);

    // Editing verified genres [] -> [35] must also not be deferred.
    sql.prepare("UPDATE media_titles SET payload=json_set(payload, '$.genres', json('[35]'))").run();
    await adapter.loadCheckpoint();
    const edited = (await read())!;
    expect(edited.localHash).not.toBe(cleared.localHash);
    expect(JSON.parse(edited.envelopeJson).payload).toMatchObject({ genres: [35] });
  });

  it("does not resurrect pre-tombstone genres when a title with remaining season refs is recreated without genres", async () => {
    const { sql, repo } = sqlite();
    seedSeason(sql, "one", "__unscoped__");
    sql.prepare("UPDATE media_titles SET payload=json_set(payload, '$.genres', json('[16]'))").run();
    const logicalKey = "tv:701";

    // Direct Projection sequence: season ref keeps SQL row across tombstone; rebuild omits genres.
    const projection = new Projection(accountId, await repo.readSyncProjection(accountId));
    const current = () => projection.collect().get(entity("title", logicalKey))!;
    const h1 = advanceHlcLocal(null, 1, "host");
    const h2 = advanceHlcLocal(h1, 2, "host");
    projection.apply("title", { logicalKey, deviceId: "other", deleted: true, hlc: h1, payload: null }, current());
    expect(projection.tables.media_titles.size).toBe(1);
    projection.apply("title", { logicalKey, deviceId: "other", deleted: false, hlc: h2, payload: { ...title, title: "Reborn" } }, current());
    expect(current().payload).not.toHaveProperty("genres");

    // Full RepositorySyncAdapter sequence across separate pull batches (tombstone then reborn without genres).
    const adapter = new RepositorySyncAdapter(repo, accountId, "host");
    const cp = await adapter.loadCheckpoint();
    const h3 = advanceHlcLocal(cp.hlc, 3, "other");
    const h4 = advanceHlcLocal(h3, 4, "other");
    const prior = (await repo.getSyncStateRecord({ accountId, coll: "title", logicalKey }))!;
    const tomb = { logicalKey, deviceId: "other", deleted: true, hlc: h3, payload: null };
    await adapter.applyRemoteBatch({
      records: [{ coll: "title", envelope: tomb, remoteRev: 2, localHash: "1".repeat(64), pushedHash: "1".repeat(64), expectedLocalHash: prior.localHash }],
      blobs: [], checkpoint: { ...cp, cursor: 2, hlc: h3 }, workspaceConflicts: [],
    });
    const afterTomb = (await repo.getSyncStateRecord({ accountId, coll: "title", logicalKey }))!;
    expect(JSON.parse(afterTomb.envelopeJson).deleted).toBe(true);
    const reborn = { logicalKey, deviceId: "other", deleted: false, hlc: h4, payload: { ...title, title: "Reborn 2" } };
    await adapter.applyRemoteBatch({
      records: [{ coll: "title", envelope: reborn, remoteRev: 3, localHash: "2".repeat(64), pushedHash: "2".repeat(64), expectedLocalHash: afterTomb.localHash }],
      blobs: [], checkpoint: { ...cp, cursor: 3, hlc: h4 }, workspaceConflicts: [],
    });
    const row = (await repo.readSyncProjection(accountId)).media_titles[0]!;
    expect(JSON.parse(String(row.payload))).not.toHaveProperty("genres");
    expect(JSON.parse(String(row.payload))).toMatchObject({ title: "Reborn 2" });
  });
});

describe("two SQLite replicas through the in-memory v2 mailbox", () => {
  it("keeps a PanSou login local even at a public HTTPS origin", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    const { addOrUpdateConnector, readConnectorBindings, resetConnectorProbeRateLimitForTests } = await import("../connector-registry");
    resetConnectorProbeRateLimitForTests();
    const panSouAccount = { username: "private-user", password: "private-login" };
    const saved = await addOrUpdateConnector(a.repo, accountId, {
      baseUrl: "https://source.example/p", driver: "pansou", panSouAccount,
    }, {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async url => Response.json(String(url).endsWith("/health")
        ? { status: "ok", auth_enabled: true, channels_count: 1 }
        : String(url).endsWith("/login") ? { ...panSouAccount, token: "fixture-token", expires_at: 4_000_000_000 } : { valid: true }),
    });
    if (!saved.ok) throw new Error(saved.message);
    await cycleA(); await cycleB(); await cycleA();
    expect(await readConnectorBindings(a.repo, accountId)).toEqual([{ item: saved.item, panSouAccount }]);
    expect(await readConnectorBindings(b.repo, accountId)).toEqual([]);
    expect(await b.repo.getAccountSetting(accountId, "discovery:v1:secret:" + saved.item.id)).toBeNull();
    for (const coll of ["connector", "connector_secret"] as const) {
      expect(await a.repo.getSyncStateRecord({ accountId, coll, logicalKey: saved.item.id })).toBeNull();
    }
  });

  it("never replicates an imported definition or its local credential, even with a public HTTPS service", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    const { saveJsonSource, listConnectorsForUi, resetConnectorProbeRateLimitForTests } = await import("../connector-registry");
    resetConnectorProbeRateLimitForTests();
    const saved = await saveJsonSource(a.repo, accountId, {
      baseUrl: "https://archive.example", accessKey: "fixture-personal", test: { keyword: "sample" },
      definition: JSON.stringify({
        protocol: "mediary-source", schemaVersion: 1, id: "archive", version: "1.2.0", name: "Local", auth: "bearer",
        channels: ["115"], request: { method: "GET", path: "/library", fields: { keyword: "name" } },
        response: { results: "$", fields: { title: "title", url: "share" } },
      }),
    }, {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => Response.json([{ title: "Test", share: "https://115.com/s/Sample" }]),
    });
    if (!saved.ok) throw new Error(saved.message);
    await cycleA(); await cycleB(); await cycleA();
    expect((await listConnectorsForUi(a.repo, accountId))[0]).toEqual(saved.item);
    expect(await listConnectorsForUi(b.repo, accountId)).toEqual([]);
    expect(await b.repo.getAccountSetting(accountId, "discovery:v1:secret:" + saved.item.id)).toBeNull();
    for (const coll of ["connector", "connector_secret"] as const) {
      expect(await a.repo.getSyncStateRecord({ accountId, coll, logicalKey: saved.item.id })).toBeNull();
    }
  });

  it("reads the curator's current issue on a new replica without requesting another edition", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    const workspaceFiles = await loadCueWorkspacePrefix(a.repo, accountId);
    const edition = { ...cueEdition,
      units: cueEdition.units.map(unit => ({ ...unit, evidence: { kind: "discover" as const }, anchorLabel: "TMDB 电影精选" })),
      preferenceFingerprint: computeCueEditionPreferenceFingerprint({ workspaceFiles }),
      stateFingerprint: computeCueEditionStateFingerprint({ nowIso: now, trackedStates: [], workspaceFiles }) };
    const raw = JSON.stringify(edition);
    await a.repo.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, raw);
    await cycleA(); await cycleB();
    const received = await b.repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY);
    expect(received).toBe(raw);
    const receipt = await a.repo.getSyncStateRecord({ accountId, coll: "setting", logicalKey: CUE_FEED_EDITION_SETTING_KEY });
    expect(receipt).toMatchObject({ remoteRev: 1, pushedHash: receipt?.localHash });

    // The memory repository is used by feed tests, not by the durable sync adapter.
    const memory = new InMemoryWorkflowRepository();
    await memory.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, received!);
    // Playback reads are necessary even on cache hits. A fresh generation makes TMDB requests.
    const fetchImpl = vi.fn(async () => Response.json({ results: [] }));
    const options = { nowIso: now, trackedStates: [], accesses: [{ baseURL: "https://tmdb.example" }], fetchImpl, model: null };
    for (const repo of [b.repo, memory]) {
      expect(await loadOrGenerateCueEdition({ ...options, accountId, repo })).toEqual(edition);
      await regenerateCueEditionIfDirty(repo, accountId, options);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY)).toBe(raw);
    }
    await memory.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, JSON.stringify({ ...edition, stateFingerprint: "stale" }));
    await regenerateCueEditionIfDirty(memory, accountId, options);
    expect(fetchImpl).toHaveBeenCalled();
    await cycleB();
    expect(await b.repo.getSyncStateRecord({ accountId, coll: "setting", logicalKey: CUE_FEED_EDITION_SETTING_KEY }))
      .toMatchObject({ remoteRev: 1, pushedHash: receipt?.localHash });
  });

  it("authors a reset on first Web completion and drops the older peer's checkpoint", async () => {
    const { a, b, rootA, cycleA, cycleB, worker } = await setupSync();
    await b.repo.upsertPlaybackProgress({ ...watch, played: false, positionTicks: 7_000_000, playCount: 0 });
    await cycleB(); // The other device publishes without A collecting any progress yet.
    worker.advance(1); // The completion is later than that checkpoint, even with a fixed fixture clock.
    await a.repo.upsertPlaybackProgress({ ...watch, positionTicks: 0 });
    const adapter = new RepositorySyncAdapter(a.repo, accountId, "device-a", { rootDir: rootA });
    await adapter.loadCheckpoint();
    const [record] = (await adapter.listDirtyRecords()).filter(row => row.coll === "progress");
    expect(record?.envelope?.payload).toMatchObject({ played: true, positionTicks: "0", resetAt: record?.envelope?.hlc });
    expect(await a.repo.getPlaybackProgress(watch)).toMatchObject({ played: true, positionTicks: 0, resetAt: record?.envelope?.hlc });
    await cycleA(); await cycleB();
    expect(await a.repo.getPlaybackProgress(watch)).toMatchObject({ played: true, positionTicks: 0 });
    expect(await b.repo.getPlaybackProgress(watch)).toMatchObject({ played: true, positionTicks: 0 });
  });

  it("remaps a multi-drive library, progress resets, subtitle blobs, Cue files, connectors and drive policy across small pages", async () => {
    const { a, b, rootA, rootB, worker, cycleA, cycleB } = await setupSync();
    for (const [provider, payload] of driveList) await a.repo.upsertConnectedStorage({ id: `cs_a_${provider}`, accountId, provider,
      providerUid: `${provider}-uid`, payload: { ...payload, meta: { credentialEpoch: 2 } }, label: provider, rootCid: "root", createdAt: now });
    await b.repo.upsertConnectedStorage({ id: "cs_b_pan123", accountId, provider: "pan123", providerUid: "pan123-uid",
      payload: { token: "LOCAL ONLY", meta: { credentialEpoch: 88 } }, label: "pan123", rootCid: "root", createdAt: now });
    await b.repo.setAccountSetting(accountId, "sync:v1:drive_modes", JSON.stringify({ "123:pan123-uid": "local_override" }));
    await a.repo.setConnectedStorageStatus("cs_a_pan115", "frozen", "private freeze", now);
    seedSeason(a.sql, "original-season", "cs_a_pan115");
    seedSeason(a.sql, "second-season", "cs_a_tianyi");
    const ep = { trackedSeasonId: "original-season", episodeCode: "S01E01", airDate: now, title: "Pilot", airStatus: "aired",
      obtained: true, metadataStatus: "confirmed", verifiedFileIds: [longestId] };
    a.sql.prepare("INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES (?, ?, ?, ?)")
      .run(ep.trackedSeasonId, "cs_a_pan115", ep.episodeCode, JSON.stringify(ep));
    a.sql.prepare("INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, run_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ep.trackedSeasonId, ep.episodeCode, "cs_a_pan115", JSON.stringify([longestId]), "local-run", now);
    await a.repo.upsertPlaybackProgress(watch);
    const srt = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nSecret subtitle line\n");
    const subtitle = (await saveLocalSubtitleFile({ repository: a.repo, rootDir: rootA, accountId, tmdbId: title.tmdbId,
      mediaType: title.type, seasonNumber: 1, episodeCode: ep.episodeCode, rawBytes: srt, fileName: "Sync.S01E01.eng.forced.srt", source: "upload" })).subtitle;
    await writeWorkspace(a.repo, { "SOUL.md": "# Sync soul", "memories/films.md": "# Films\n\nCommon base" });
    const connectorId = "df152e7e-7c21-4d31-a05f-47be3c1b558b";
    const origin = "https://resource.example";
    await a.repo.setAccountSettingsBatch(accountId, [
      { key: "discovery:v1:registry", value: JSON.stringify({ v: 1, rev: 2, items: [{ id: connectorId, origin, baseUrl: origin, networkClass: "public", hasToken: true, enabled: true }] }) },
      { key: `discovery:v1:secret:${connectorId}`, value: JSON.stringify({ v: 1, origin, token: "private-token" }) },
      { key: "virtual_emby_token", value: "NEVER SYNC" }, { key: "patrol_concurrency", value: "4" },
      { key: "drive_order", value: JSON.stringify(["cs_a_pikpak", "cs_a_tianyi", "cs_a_pan115"]) },
    ]);
    await a.repo.appendMuseMessage({ id: "muse-message", accountId, role: "user", partsJson: '[{"type":"text","text":"hi"}]', channel: "web", createdAt: now });
    await a.repo.upsertUserMemory({ id: "memory-id", accountId, key: "taste", content: "indie movies", updatedAt: now });
    await a.repo.upsertMuseThread({ accountId, summary: "Previously discussed indie films", compactedThroughId: "muse-message", compactedCount: 1, updatedAt: now });
    await a.repo.upsertMuseSpace({ id: "space-id", accountId, slug: "indie", title: "Indie films", kind: "collection", specJson: "{}", pinned: true, status: "active", updatedAt: now });
    await a.repo.upsertAgentMemory({ accountId, titleKey: title.id, now, entry: { scope: "title", name: "test-memory", kind: "drive", description: "Drive-specific note", body: "Note", provider: "cs_a_pan115" } });
    await a.repo.recordDeadLink({ key: "115:dead", kind: "pan115", reason: "not found", permanent: true, now });
    a.sql.prepare("INSERT INTO user_messages (id, account_id, drive, title_key, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("request-id", accountId, "cs_a_pan115", title.id, "Bad audio", "pending", now, now);
    a.sql.prepare("INSERT INTO rejected_resources (id, account_id, title_key, episode, label, reason, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("rejected-id", accountId, title.id, ep.episodeCode, "wrong copy", "bad audio", "request-id", now);
    a.sql.prepare("INSERT INTO episode_sources (account_id, drive, title_key, episode, label, run_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(accountId, "cs_a_pan115", title.id, ep.episodeCode, "source", "local-run", now);
    await cycleA();
    await cycleB();
    const storages = await b.repo.listConnectedStorages(accountId);
    const byProvider = Object.fromEntries(storages.map(d => [d.provider, d]));
    expect(storages).toHaveLength(driveList.length);
    expect(byProvider.pikpak!.payload).toEqual({ accessToken: pikpakAccess(2), refreshToken: "pikpak-second", meta: { credentialEpoch: 2 } });
    expect((await b.repo.getSyncStateRecord({ accountId, coll: "drive", logicalKey: "pikpak:pikpak-uid" }))!.envelopeJson).not.toContain("private-login");
    expect(byProvider.pan115).toMatchObject({ status: "active", frozenAt: null, frozenReason: null });
    expect(byProvider.pan115!.id).not.toBe("cs_a_pan115");
    expect(byProvider.quark!.payload).toEqual({ cookie: "UID=two", meta: { credentialEpoch: 2 } });
    expect(byProvider.uc!.payload).toEqual({ cookie: "UID=three", meta: { credentialEpoch: 2 } });
    expect(byProvider.pan123).toMatchObject({ id: "cs_b_pan123", payload: { token: "LOCAL ONLY", meta: { credentialEpoch: 88 } } });
    expect(byProvider.tianyi!.payload).toEqual({ accessToken: "TAT", refreshToken: "TRT", sson: "SSO", meta: { credentialEpoch: 2 } });
    expect((await b.repo.getSyncStateRecord({ accountId, coll: "drive", logicalKey: "123:pan123-uid" }))!.envelopeJson).not.toContain("LOCAL ONLY");
    expect(await b.repo.getAccountSetting(accountId, "virtual_emby_token")).toBeNull();
    expect(await b.repo.getAccountSetting(accountId, "patrol_concurrency")).toBeNull();
    expect(JSON.parse((await b.repo.getAccountSetting(accountId, "drive_order"))!)).toEqual([byProvider.pikpak!.id, byProvider.tianyi!.id, byProvider.pan115!.id]);
    expect(await b.repo.getAccountSetting(accountId, `discovery:v1:secret:${connectorId}`)).toContain("private-token");
    expect(await b.repo.getAccountSetting(accountId, "discovery:v1:registry")).toContain(connectorId);
    expect(await b.repo.listUserMemories(accountId)).toEqual([expect.objectContaining({ content: "indie movies" })]);
    // Raw Cue chat logs stay device-local so cloud D1 only carries distilled cognitive workspace & memories.
    expect(await b.repo.listMuseMessages(accountId)).toEqual([]);
    expect(await b.repo.getMuseThread(accountId)).toBeNull();
    expect(await b.repo.listMuseSpaces(accountId)).toEqual([expect.objectContaining({ slug: "indie", pinned: true })]);
    expect(await b.repo.listAgentMemories({ accountId, scope: "title", titleKey: title.id })).toEqual([expect.objectContaining({ body: "Note", provider: byProvider.pan115!.id })]);
    expect(await b.repo.listRejectedResources({ accountId, titleKey: title.id })).toEqual([expect.objectContaining({ label: "wrong copy", messageId: "request-id" })]);
    expect(await b.repo.listDeadLinkKeys()).toEqual(["115:dead"]);
    const work = { accountId, titleKey: title.id, drive: byProvider.pan115!.id };
    expect(await b.repo.listUserMessages(work)).toEqual([expect.objectContaining({ body: "Bad audio", status: "pending" })]);
    expect(await b.repo.listEpisodeSources(work)).toEqual([expect.objectContaining({ label: "source" })]);
    const seasons = await b.repo.listTrackedSeasonStates(accountId);
    expect(seasons).toHaveLength(2);
    const installed = seasons.find(s => s.connectedStorageId === byProvider.pan115!.id)!;
    expect(installed.season.id).not.toBe("original-season");
    expect(installed.episodes[0]?.verifiedFileIds).toEqual([longestId]);
    expect(await b.repo.listEpisodeCopies(installed.season.id)).toEqual([expect.objectContaining({ storageId: byProvider.pan115!.id, fileIds: [longestId] })]);
    expect(await b.repo.getPlaybackProgress(watch)).toMatchObject({ played: true, positionTicks: 15_000_000 });
    const [local] = await b.repo.listAllLocalSubtitles(accountId);
    expect(local).toMatchObject({ sha256: subtitle.sha256, language: subtitle.language, isForced: subtitle.isForced });
    const bytes = await readLocalSubtitleFile({ rootDir: rootB, storageKey: local!.storageKey });
    expect(bytes).toEqual(await readLocalSubtitleFile({ rootDir: rootA, storageKey: subtitle.storageKey }));
    expect(worker.blobs.size).toBe(1);
    expect(new TextDecoder().decode([...worker.blobs.values()][0])).not.toContain("Secret subtitle line");
    expect(await b.repo.getAccountSetting(accountId, "cue:ws:root:soul")).toBe("# Sync soul");
    expect(await b.repo.getAccountSetting(accountId, "cue:ws:root:memory")).toContain("memories/films.md");

    // A completed request must not regress to pending, or lose its reply when
    // B authors a newer pending edit while disconnected.
    const reply = { results: [], oldFiles: [], runId: "completion-run" };
    a.sql.prepare("UPDATE user_messages SET status = 'done', reply = ?, run_id = ?, processed_at = ? WHERE id = ?")
      .run(JSON.stringify(reply), reply.runId, now, "request-id");
    await cycleA();
    b.sql.prepare("UPDATE user_messages SET body = ? WHERE id = ?").run("Bad audio, episode one", "request-id");
    await cycleB();
    expect(await b.repo.listUserMessages(work)).toEqual([expect.objectContaining({ status: "done", processedAt: now, reply })]);

    // Rewatch must clear the completed witness, including its legacy high position.
    await b.repo.upsertPlaybackProgress({ ...watch, played: false, positionTicks: 7_000_000 });
    await cycleB();
    await cycleA();
    const rewatch = await a.repo.getPlaybackProgress(watch);
    expect(rewatch).toMatchObject({ played: false, positionTicks: 7_000_000, resetAt: expect.any(String) });
    // A later explicit reset survives out-of-order old progress and a new adapter.
    await a.repo.upsertPlaybackProgress({ ...watch, positionTicks: 0, played: false });
    await cycleA();
    await cycleB();
    const restart = await b.repo.getPlaybackProgress(watch);
    expect(restart).toMatchObject({ played: false, positionTicks: 0, resetAt: expect.any(String) });
    expect(restart!.resetAt! > rewatch!.resetAt!).toBe(true);

    await workspaceEdit(a.repo, "films", "# Films\n\nBranch A");
    await workspaceEdit(b.repo, "films", "# Films\n\nBranch B");
    await cycleA();
    await cycleB();
    const files = await loadCueWorkspace(b.repo, accountId);
    const conflict = files.find(f => f.path.includes("films-conflict-"));
    expect(conflict?.content).toMatch(/Branch [AB]/);
    expect(files.find(f => f.path === "MEMORY.md")?.content).toContain(conflict!.path);
    const state = await b.repo.getSyncStateRecord({ accountId, coll: "workspace", logicalKey: "memories/films.md" });
    expect(JSON.parse(state!.envelopeJson).mergeState).toEqual(expect.arrayContaining([
      expect.objectContaining({ payload: expect.objectContaining({ content: "# Films\n\nBranch A" }) }),
      expect.objectContaining({ payload: expect.objectContaining({ content: "# Films\n\nBranch B" }) }),
    ]));
    await cycleA();
    await cycleB();
    expect((await loadCueWorkspace(b.repo, accountId)).filter(f => f.path.includes("films-conflict-")).length).toBe(1);

    const pikpak = (await a.repo.findConnectedStorageByUid("pikpak", "pikpak-uid"))!;
    const latest = { accessToken: pikpakAccess(3), refreshToken: "pikpak-third", meta: { credentialEpoch: 3 } };
    await a.repo.upsertConnectedStorage({ ...pikpak, payload: latest });
    await cycleA(); await cycleB();
    expect(await b.repo.findConnectedStorageByUid("pikpak", "pikpak-uid")).toMatchObject({ id: byProvider.pikpak!.id, payload: latest });

    const target = byProvider.tianyi!;
    await b.repo.upsertConnectedStorage({ ...target, payload: { ...(target.payload as object), sessionKey: "b-session", sessionSecret: "b-secret" } });
    await b.repo.setConnectedStorageStatus(target.id, "frozen", "old", now);
    const tianyi = (await a.repo.findConnectedStorageByUid("tianyi", "tianyi-uid"))!;
    await a.repo.upsertConnectedStorage({ ...tianyi, payload: { accessToken: "TAT", refreshToken: "TRT2", meta: { credentialEpoch: 3 } } });
    await cycleA(); await cycleB();
    expect(await b.repo.findConnectedStorageByUid("tianyi", "tianyi-uid")).toMatchObject({ status: "active", payload: { sessionKey: "b-session", refreshToken: "TRT2" } });
    await a.repo.upsertConnectedStorage({ ...tianyi, payload: { accessToken: "TAT-new", refreshToken: "TRT3", meta: { credentialEpoch: 4 } } });
    await cycleA(); await cycleB();
    expect((await b.repo.findConnectedStorageByUid("tianyi", "tianyi-uid"))?.payload).toEqual({ accessToken: "TAT-new", refreshToken: "TRT3", meta: { credentialEpoch: 4 } });

    await a.repo.untrackTitle(title.tmdbId, { accountId, connectedStorageId: "cs_a_pan115" }, "tv", 1);
    await deleteLocalSubtitleFileAndRecord({ repository: a.repo, rootDir: rootA, accountId, id: subtitle.id });
    await cycleA(); await cycleB();
    expect(await b.repo.listAllLocalSubtitles(accountId)).toEqual([]);
    expect(worker.blobs.size).toBe(0);
    const subtitleStates = (await a.repo.listSyncStateRecords(accountId)).filter(row => row.coll === "subtitle");
    expect(subtitleStates).toHaveLength(1);
    expect(JSON.parse(subtitleStates[0]!.envelopeJson)).toMatchObject({ deleted: true });
    expect(await readLocalSubtitleFile({ rootDir: rootB, storageKey: local!.storageKey })).toBeNull();
    expect((await b.repo.listTrackedSeasonStates(accountId)).map(s => s.connectedStorageId)).toEqual([target.id]);
    await cycleA(); await cycleB();
    expect((await cycleA()).pushed).toBe(0);
    expect((await cycleB()).pushed).toBe(0);
  });

  it.each([1, 200])("retains library and run history through drive unbind and re-projection (page size %i)", async pageSize => {
    const { a, b, rootA, rootB, run } = await setupSync();
    const aliasesKey = "sync:v1:drive_aliases";
    const drive = { id: "cs_original", accountId, provider: "pan115", providerUid: "retained", label: "old",
      payload: { cookie: "UID=retained" }, createdAt: now };
    await a.repo.upsertConnectedStorage(drive);
    seedSeason(a.sql, "original-season", drive.id);
    a.sql.prepare("INSERT INTO episode_states VALUES (?, ?, ?, ?)").run("original-season", drive.id, "S01E01",
      JSON.stringify({ episodeCode: "S01E01", obtained: true, verifiedFileIds: ["video"] }));
    a.sql.prepare("INSERT INTO episode_copies (tracked_season_id, episode_code, storage_id, file_ids, run_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("original-season", "S01E01", drive.id, '["video"]', "run-a", now);
    await a.repo.upsertAgentMemory({ accountId, titleKey: title.id, now, entry: { scope: "title", name: "retained", kind: "drive", description: "Note", body: "Note", provider: drive.id } });
    a.sql.prepare("INSERT INTO episode_sources (account_id, drive, title_key, episode, label, run_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(accountId, drive.id, title.id, "S01E01", "source", "run-a", now);
    a.sql.prepare("INSERT INTO user_messages (id, account_id, drive, title_key, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("msg-a", accountId, drive.id, title.id, "Keep", "pending", now, now);
    const syncA = () => run(a.repo, "a", rootA, pageSize);
    const syncB = () => run(b.repo, "b", rootB, pageSize);
    await syncA(); await syncB();
    const localId = (await b.repo.listConnectedStorages(accountId))[0]!.id;
    const season = (await b.repo.listTrackedSeasonStates(accountId))[0]!.season;
    const history = { id: "completed-b", tracked_season_id: season.id, account_id: accountId, connected_storage_id: localId, payload: '{"status":"completed"}' };
    b.sql.prepare("INSERT INTO workflow_runs (id, tracked_season_id, account_id, connected_storage_id, payload) VALUES (@id, @tracked_season_id, @account_id, @connected_storage_id, @payload)").run(history);
    // Simulate an upgraded replica unbinding before the new adapter has seeded aliases.
    a.sql.prepare("DELETE FROM account_settings WHERE account_id = ? AND key = ?").run(accountId, aliasesKey);
    expect(await a.repo.tryUnbindConnectedStorage(accountId, drive.id)).toMatchObject({ ok: true });
    expect((await syncA()).pushed).toBe(1);
    expect((await syncB()).pushed).toBe(0);
    expect(await b.repo.listConnectedStorages(accountId)).toEqual([]);
    expect(JSON.parse((await b.repo.getAccountSetting(accountId, aliasesKey))!)).toEqual({ "115:retained": localId });
    expect(await b.repo.listTrackedSeasonStates(accountId)).toMatchObject([{ season, connectedStorageId: localId, episodes: [{ verifiedFileIds: ["video"] }] }]);
    expect(await b.repo.listEpisodeCopies(season.id)).toMatchObject([{ storageId: localId, fileIds: ["video"] }]);
    expect(b.sql.prepare("SELECT * FROM workflow_runs").all()).toEqual([history]);
    expect(await b.repo.listAgentMemories({ accountId, scope: "title", titleKey: title.id })).toMatchObject([{ provider: localId }]);
    const work = { accountId, drive: localId, titleKey: title.id };
    expect(await b.repo.listEpisodeSources(work)).toMatchObject([{ label: "source" }]);
    expect(await b.repo.listUserMessages(work)).toMatchObject([{ body: "Keep" }]);
    const c = sqlite(); // only sees the drive tombstone, even if child pages come first
    await run(c.repo, "c", rootB, pageSize);
    expect(await c.repo.listConnectedStorages(accountId)).toEqual([]);
    expect(await c.repo.listTrackedSeasonStates(accountId)).toMatchObject([{ episodes: [{ verifiedFileIds: ["video"] }] }]);
    expect((await c.repo.listSyncStateRecords(accountId)).some(row => row.logicalKey === aliasesKey)).toBe(false);
    await a.repo.upsertConnectedStorage({ ...drive, label: "rebound" });
    await syncA(); await syncB();
    expect(await b.repo.listConnectedStorages(accountId)).toMatchObject([{ id: localId, label: "rebound" }]);
    expect(b.sql.prepare("SELECT * FROM workflow_runs").all()).toEqual([history]);
  });

  it("does not re-publish an override toggle or erase a peer credential on a metadata edit", async () => {
    const { a, b, rootB, cycleA, cycleB, run } = await setupSync();
    await a.repo.upsertConnectedStorage({ accountId, id: "cs_a", provider: "pan123", providerUid: "shared", label: "shared",
      payload: { token: "from-peer-a", meta: { credentialEpoch: 5 } }, createdAt: now });
    await cycleA(); await cycleB();
    const [drive] = await b.repo.listConnectedStorages(accountId);
    await b.repo.setAccountSetting(accountId, "sync:v1:drive_modes", JSON.stringify({ "123:shared": "local_override" }));
    const ownToken = { token: "private-b", meta: { credentialEpoch: 99 } };
    await b.repo.upsertConnectedStorage({ ...drive!, payload: ownToken });
    expect((await cycleB()).pushed).toBe(0);
    await b.repo.upsertConnectedStorage({ ...drive!, label: "updated by B", moviesCid: "new-movies", payload: ownToken });
    expect((await cycleB()).pushed).toBe(1);
    const state = await b.repo.getSyncStateRecord({ accountId, coll: "drive", logicalKey: "123:shared" });
    expect(state!.envelopeJson).not.toContain("private-b");
    expect(JSON.parse(state!.envelopeJson)).toMatchObject({ deviceId: "device-b", payload: { credentialEpoch: 5 }, mergeState: expect.arrayContaining([
      expect.objectContaining({ deviceId: "device-a", payload: expect.objectContaining({ credential: expect.stringContaining("from-peer-a") }) }),
    ]) });
    const c = sqlite();
    await run(c.repo, "device-c", rootB);
    expect(await c.repo.listConnectedStorages(accountId)).toMatchObject([{ label: "updated by B", moviesCid: "new-movies", payload: { token: "from-peer-a" } }]);
    // A device that had authored the published credential can remove its own.
    await a.repo.setAccountSetting(accountId, "sync:v1:drive_modes", JSON.stringify({ "123:shared": "local_override" }));
    expect((await cycleA()).pushed).toBe(1);
    expect((await a.repo.getSyncStateRecord({ accountId, coll: "drive", logicalKey: "123:shared" }))!.envelopeJson).not.toContain("from-peer-a");
    expect((await b.repo.findConnectedStorageByUid("pan123", "shared"))!.payload).toEqual(ownToken);
  });

  it("a calibrated empty directory stays empty on both replicas after a stale metadata edit", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    const seasonId = title.id + "_s1";
    await a.repo.upsertConnectedStorage({accountId,id:"first",provider:"pan115",providerUid:"first",
      payload:{cookie:"UID=first"},createdAt:now});
    await a.repo.upsertConnectedStorage({accountId,id:"second",provider:"quark",providerUid:"second",
      payload:{cookie:"__puus=second"},createdAt:now});
    seedSeason(a.sql,seasonId,"first");
    const episode = { episodeCode:"S01E01",obtained:true,verifiedFileIds:[],title:"first",trackedSeasonId:seasonId };
    a.sql.prepare("INSERT INTO episode_states VALUES (?, ?, ?, ?)").run(seasonId,"first",episode.episodeCode, JSON.stringify(episode));
    await a.repo.upsertPlaybackProgress(watch);
    await cycleA(); await cycleB();
    const guard={key:"virtual_emby_backfill_status",value:"local-only"};
    await a.repo.setAccountSetting(accountId,guard.key,guard.value);
    const observed=await a.repo.readSyncProjection(accountId);
    const copy={trackedSeasonId:seasonId,storageId:"second",episodeCode:episode.episodeCode,recordedAt:now,
      verifiedAt:"2026-12-15T11:12:00.000Z",sizeBytes:1234,quality:null,runId:"original",fileIds:[longestId],fileStatus:"present" as const};
    expect(await commitCalibration({accountId,repo:a.repo,observed,guard,updates:[
      {seasonId,storageId:"first",directoryId:"",copies:[]},
      {seasonId,storageId:"second",directoryId:"folder",copies:[copy]},
    ]})).toBe(true);
    await cycleA();
    // A metadata change on B still includes the wrong folder that A just disowned.
    b.sql.prepare("UPDATE tracked_seasons SET payload=json_set(payload, '$.latestAiredEpisode', 3)").run();
    await cycleB(); await cycleA(); await cycleB();
    for (const side of [a,b]) {
      const first=await side.repo.findConnectedStorageByUid("pan115","first");
      const second=await side.repo.findConnectedStorageByUid("quark","second");
      const rows=await side.repo.listTrackedSeasonStates(accountId);
      expect(rows.find(s=>s.connectedStorageId===first?.id)?.season.storageDirectoryId).toBe("");
      expect(rows.find(s=>s.connectedStorageId===second?.id)?.season.storageDirectoryId).toBe("folder");
      expect(await side.repo.listEpisodeCopies(seasonId)).toMatchObject([{storageId:second?.id,fileIds:[longestId]}]);
      expect(await side.repo.listPlaybackProgress(accountId)).toMatchObject([{positionTicks:watch.positionTicks,played:true}]);
    }
    expect(await b.repo.getAccountSetting(accountId,guard.key)).toBeNull();
    expect((await cycleA()).pushed).toBe(0);
    expect((await cycleB()).pushed).toBe(0);
  });

  it("bumps and persists a copy epoch when an obtained episode replaces verified files", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    seedSeason(a.sql, "original-season", "__unscoped__");
    const ep = { episodeCode: "S01E01", obtained: true, verifiedFileIds: ["old"], title: "episode" };
    a.sql.prepare("INSERT INTO episode_states VALUES (?, ?, ?, ?)").run("original-season", "__unscoped__", ep.episodeCode, JSON.stringify(ep));
    await cycleA(); await cycleB();
    const change = (sql: Database.Database, fileIds: string[], title: string) => sql.prepare("UPDATE episode_states SET payload = json_set(payload, '$.verifiedFileIds', json(?), '$.title', ?)").run(JSON.stringify(fileIds), title);
    change(a.sql, ["new"], "replacement");
    change(b.sql, ["old"], "newer offline metadata");
    await cycleA(); await cycleB(); await cycleA();
    const episodeAt = (sql: Database.Database) => JSON.parse((sql.prepare("SELECT payload FROM episode_states").get() as { payload: string }).payload);
    expect(episodeAt(a.sql)).toMatchObject({ verifiedFileIds: ["new"], copyEpoch: expect.any(String) });
    const epoch = episodeAt(a.sql).copyEpoch;
    expect(episodeAt(b.sql)).toMatchObject({ verifiedFileIds: ["new"], copyEpoch: epoch });
    change(b.sql, ["extra", "new"], "additive update");
    await cycleB(); await cycleA();
    expect(episodeAt(a.sql)).toMatchObject({ verifiedFileIds: ["extra", "new"], copyEpoch: epoch });
    a.sql.prepare("UPDATE episode_states SET payload = json_set(payload, '$.obtained', json('false'), '$.verifiedFileIds', json('[]'))").run();
    await cycleA(); await cycleB();
    expect(episodeAt(b.sql)).toMatchObject({ verifiedFileIds: [], obtained: false });
    expect(episodeAt(b.sql).copyEpoch > epoch).toBe(true);
  });

  it("does not reclaim a subtitle blob until the last live reference is deleted", async () => {
    const { a, b, rootA, cycleA, cycleB, worker } = await setupSync();
    const source = { repository: a.repo, rootDir: rootA, accountId, tmdbId: title.tmdbId, mediaType: title.type, seasonNumber: 1,
      rawBytes: new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nShared text\n"), fileName: "film.en.srt", source: "upload" as const };
    const first = (await saveLocalSubtitleFile({ ...source, episodeCode: "S01E01" })).subtitle;
    const second = (await saveLocalSubtitleFile({ ...source, episodeCode: "S01E02" })).subtitle;
    expect(first.sha256).toBe(second.sha256);
    await cycleA(); await cycleB();
    expect(worker.blobs.size).toBe(1);
    await deleteLocalSubtitleFileAndRecord({ repository: a.repo, rootDir: rootA, accountId, id: first.id });
    await cycleA(); await cycleB();
    expect(worker.blobs.size).toBe(1);
    expect(await b.repo.listAllLocalSubtitles(accountId)).toMatchObject([{ episodeCode: "S01E02" }]);
    await deleteLocalSubtitleFileAndRecord({ repository: a.repo, rootDir: rootA, accountId, id: second.id });
    await cycleA(); await cycleB();
    expect(worker.blobs.size).toBe(0);
  });

  it("compacts consecutive workspace versions and recognizes an older ancestor across skipped pulls", async () => {
    const { a, b, cycleA, cycleB } = await setupSync();
    const logicalKey = "memories/films.md";
    const getState = async () => JSON.parse((await a.repo.getSyncStateRecord({ accountId, coll: "workspace", logicalKey }))!.envelopeJson);
    await writeWorkspace(a.repo, { [logicalKey]: "base" });
    await cycleA(); await cycleB();
    const baseHash = (await getState()).payload.contentHash;
    await workspaceEdit(a.repo, "films", "intermediate");
    await cycleA();
    const earlierHash = (await getState()).payload.contentHash;
    await workspaceEdit(a.repo, "films", "head");
    await cycleA(); await cycleB();
    const state = await getState();
    expect(state.payload).toMatchObject({ path: logicalKey, content: "head", ancestors: [earlierHash, baseHash], baseHash: earlierHash });
    expect(state.mergeState).toBeUndefined();
    const workspace = await loadCueWorkspace(b.repo, accountId);
    expect(workspace.find(file => file.path === logicalKey)?.content).toBe("head");
    expect(workspace.some(file => file.path.includes("-conflict-"))).toBe(false);
  });

  it.runIf(!!syncPgUrl)("converges between SQLite and PostgreSQL on the same in-memory v2 mailbox", async () => {
    const { a, rootB, cycleA, run } = await setupSync();
    const postgres = await postgresReplica();
    await a.repo.upsertConnectedStorage({ accountId, id: "cs_sqlite", provider: "pan115", providerUid: "1234",
      label: "scan", payload: { cookie: "UID=1234", meta: { credentialEpoch: 1 } }, rootCid: "001", createdAt: now });
    seedSeason(a.sql, "local-season", "cs_sqlite");
    await a.repo.upsertPlaybackProgress(watch);
    // Decimal ticks use the same wire representation even outside Number's safe range.
    a.sql.prepare("UPDATE playback_progress SET duration_ticks = ?").run(987654321234567890n);
    const rawCueEdition = JSON.stringify(cueEdition);
    await a.repo.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, rawCueEdition);
    await cycleA();
    await run(postgres, "postgres", rootB);
    for (const db of [a.repo, postgres]) {
      expect(await db.readSyncLocalPresence(accountId)).toEqual({ localLibrary: true, localDrives: true });
      expect(await db.readSyncLocalPresence("unrelated")).toEqual({ localLibrary: false, localDrives: false });
    }
    expect(await postgres.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY)).toBe(rawCueEdition);
    expect((await postgres.readSyncProjection(accountId)).account_settings).toContainEqual({ account_id: accountId, key: CUE_FEED_EDITION_SETTING_KEY, value: rawCueEdition });
    const editedCueEdition = JSON.stringify({ ...cueEdition, units: cueEdition.units.map(unit => ({ ...unit, reason: "换一期。" })) });
    await postgres.setAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY, editedCueEdition);
    const drive = (await postgres.listConnectedStorages(accountId))[0]!;
    expect(drive).toMatchObject({ provider: "pan115", providerUid: "1234", rootCid: "001", status: "active" });
    expect(await postgres.listTrackedSeasonStates(accountId)).toEqual([expect.objectContaining({ connectedStorageId: drive.id })]);
    expect((await postgres.readSyncProjection(accountId)).playback_progress[0]!.duration_ticks).toBe(longestId);
    const state = (await postgres.getSyncStateRecord({ accountId, coll: "drive", logicalKey: "115:1234" }))!;
    expect(await postgres.upsertSyncStateRecord({ ...state, expectedLocalHash: null })).toBe(false);
    expect(await postgres.upsertSyncStateRecord({ ...state, expectedLocalHash: "changed" })).toBe(false);
    await postgres.upsertConnectedStorage({ ...drive, payload: { cookie: "UID=1234; CID=new", meta: { credentialEpoch: 2 } } });
    await run(postgres, "postgres", rootB);
    await cycleA();
    expect(await a.repo.findConnectedStorageByUid("pan115", "1234")).toMatchObject({ id: "cs_sqlite", payload: { meta: { credentialEpoch: 2 } } });
    expect(await a.repo.getAccountSetting(accountId, CUE_FEED_EDITION_SETTING_KEY)).toBe(editedCueEdition);
    expect(await postgres.tryUnbindConnectedStorage(accountId, drive.id)).toMatchObject({ ok: true });
    expect(await postgres.readSyncLocalPresence(accountId)).toEqual({ localLibrary: true, localDrives: false });
    await run(postgres, "postgres", rootB); await cycleA();
    expect(await a.repo.listConnectedStorages(accountId)).toEqual([]);
    expect(await a.repo.listTrackedSeasonStates(accountId)).toMatchObject([{ connectedStorageId: "cs_sqlite" }]);
    expect(JSON.parse((await postgres.getAccountSetting(accountId, "sync:v1:drive_aliases"))!)).toEqual({ "115:1234": drive.id });
    await a.repo.untrackTitle(title.tmdbId, { accountId, connectedStorageId: "cs_sqlite" }, "tv", 1);
    await cycleA();
    await run(postgres, "postgres", rootB);
    expect(await postgres.listTrackedSeasonStates(accountId)).toEqual([]);
  });

  it("does not commit a remote page when an application row raced the snapshot", async () => {
    const { a } = await setupSync();
    await a.repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "2");
    const adapter = new RepositorySyncAdapter(a.repo, accountId, "racer");
    const checkpoint = await adapter.loadCheckpoint();
    const local = (await adapter.getLocalRecord("setting", "patrol_paused_tv_ids"))!;
    const envelope = { ...local.envelope, payload: { value: "8" } };
    await a.repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "3");
    await expect(adapter.applyRemoteBatch({ blobs: [], workspaceConflicts: [], checkpoint: { ...checkpoint, cursor: 20 }, records: [
      { ...local, envelope, expectedLocalHash: local.localHash, remoteRev: 8, pushedHash: "remote" },
    ] })).rejects.toBeInstanceOf(SyncLocalRaceError);
    expect(await a.repo.getAccountSetting(accountId, "patrol_paused_tv_ids")).toBe("3");
    expect(JSON.parse((await a.repo.getAccountSetting(accountId, configKey))!).cursor).toBe(0);
    expect(await a.repo.getSyncStateRecord({ accountId, coll: "setting", logicalKey: "patrol_paused_tv_ids" })).toMatchObject({ remoteRev: 0 });
  });

  it("B1: RepositorySyncAdapter.loadCheckpoint backfilling resetAt after rewatch 30s does not retire the active playback writer", async () => {
    const { a } = await setupSync();
    await a.repo.setAccountSetting(accountId, configKey, JSON.stringify({ enabled: true, cursor: 0, hlc: null, incarnation: null }));
    const movie = { accountId, tmdbId: 902211, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
    await writePlaybackReport(a.repo, {
      item: movie, source: "web", event: "ended", positionSeconds: 7200, durationSeconds: 7200,
      session: "first", order: 1, now: "2026-12-26T00:01:00.000Z",
    });
    const adapter = new RepositorySyncAdapter(a.repo, accountId, "device-a");
    await adapter.loadCheckpoint();
    // Now rewatch to 30s and let loadCheckpoint() backfill local resetAt metadata.
    const rewatch30 = await writePlaybackReport(a.repo, {
      item: movie, source: "web", event: "timeupdate", positionSeconds: 30, durationSeconds: 7200,
      session: "rewatch", order: 1, now: "2026-12-26T00:02:00.000Z",
    });
    expect(rewatch30.ignored).toBeUndefined();
    await adapter.loadCheckpoint();
    const rowAfterBackfill = await a.repo.getPlaybackProgress(movie);
    expect(rowAfterBackfill?.resetAt).toBeTruthy();
    // Same active session continues to 90s — must NOT be rejected as stale!
    const rewatch90 = await writePlaybackReport(a.repo, {
      item: movie, source: "web", event: "timeupdate", positionSeconds: 90, durationSeconds: 7200,
      session: "rewatch", order: 2, now: "2026-12-26T00:03:00.000Z",
    });
    expect(rewatch90.ignored).toBeUndefined();
    expect(await a.repo.getPlaybackProgress(movie)).toMatchObject({
      positionTicks: 90 * PLAYBACK_TICKS_PER_SECOND,
      played: false,
    });
  });
});
