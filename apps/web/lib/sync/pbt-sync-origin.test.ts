import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_ACCOUNT_ID as profile, createSqliteWorkflowRepository, PostgresWorkflowRepository,
  DriveDownloadLinkCache, buildDriveDownloadCacheKey, type WorkflowRepository, type SyncProjectionCommit, type StorageExecutor,
} from "@media-track/workflow";
import { CINEMA_STARTED_KEY } from "../cinema-start";
import { ManagedCinema, MOUNT_KEY } from "./v2";
import { newKeyId, PRODUCTION_LEASE_PUBLIC_KEYS, protectedFiles, syncBuild } from "./v2-protection";
import { originRecords, previewLibrary } from "./partition";
import { Projection } from "./projection";
import { guardedStorage } from "./v2-runtime";
import { mediaDenial } from "./v2-access";
import { WRITE_TTL } from "./v2-host";
import { deviceSummary, deviceWarning } from "./device-summary";
import { managedFixture } from "./test-worker";

import { address, cinemaFixture, fixtureCode, second, type CinemaFixture } from "../../../../packages/workflow/tests/fixtures/cinema.js";

vi.mock("server-only", () => ({}));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const date = "2026-10-10T10:00:00.000Z";
const fileId = "986654321234567890";

async function seed(repo: WorkflowRepository, first: number, count: number, id: string) {
  const local = id === "local";
  await repo.upsertConnectedStorage({ accountId: profile, id, provider: "pan115", providerUid: id,
    payload: { cookie: "UID=" + id + "; CID=isolated-s4" }, rootCid: fileId, createdAt: date });
  const expected = await repo.readSyncProjection!(profile);
  const changes: SyncProjectionCommit["changes"][number][] = [];
  for (let i = first; i < first + count; i++) {
    const title = { type: local ? "anime" : "tv", tmdbId: i, id: "tmdb_tv_" + i,
      title: "同名", originalTitle: "Same", year: 2026, aliases: [] };
    const season = { id: title.id + "_s1", mediaTitleId: title.id, seasonNumber: 1, status: "active",
      totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "tmdb", qualityPreference: "any", storageDirectoryId: fileId };
    changes.push({ table: "media_titles", after: { id: title.id, payload: JSON.stringify(title) } },
      { table: "tracked_seasons", after: { id: season.id, media_title_id: title.id, account_id: profile,
        connected_storage_id: id, payload: JSON.stringify(season) } },
      { table: "episode_states", after: { tracked_season_id: season.id, episode_code: "S01E01", connected_storage_id: id,
        payload: JSON.stringify({ trackedSeasonId: season.id, episodeCode: "S01E01", obtained: true, verifiedFileIds: [fileId] }) } },
      { table: "episode_copies", after: { tracked_season_id: season.id, storage_id: id, episode_code: "S01E01",
        file_ids: JSON.stringify([fileId]), size_bytes: "4294967296", quality: "4k", recorded_at: date,
        run_id: "fixture", file_status: "present", subtitle_files: "[]" } });
  }
  expect(await repo.commitSyncProjection!({ accountId: profile, expected, changes, states: [] })).not.toBeNull();
  await repo.upsertPlaybackProgress!({ accountId: profile, mediaType: "tv", tmdbId: 66, seasonNumber: 1, episodeNumber: 1,
    durationTicks: 36000, positionTicks: local ? 25000 : 12000, played: false, playCount: 0, lastPlayedAt: date });
  await repo.setAccountSettingsBatch!(profile, [
    { key: "quality_preference", value: "high" },
    { key: "cue:ws:index", value: JSON.stringify([{ path: "memories/taste.md", kind: "memory", title: "口味", slug: "taste" }]) },
    { key: "cue:ws:mem:taste", value: "# 口味\n" + id },
    { key: "cue:ws:mem:unindexed", value: "DO_NOT_UPLOAD" },
    { key: "cue:chat", value: "DO_NOT_UPLOAD" },
    { key: "discovery:v1:registry", value: JSON.stringify({ items: [{ id: "88545ea6-5491-4a6c-9bd2-56646cc72dc4",
      baseUrl: "http://192.168.1.4", networkClass: "private", hasToken: true }] }) },
  ]);
}

async function setup(count = 324, forceDesktop = false) {
  const f = await cinemaFixture();
  const folder = await mkdtemp(join(tmpdir(), "mediary-s4-"));
  cleanups.push(() => f.close(), () => rm(folder, { recursive: true, force: true }));
  function device(name: string, connectionString?: string, original?: PostgresWorkflowRepository) {
    const dataDir = join(folder, name);
    const path = join(folder, name + ".sqlite");
    const local = original ?? createSqliteWorkflowRepository({ path });
    const keys = protectedFiles(join(dataDir, "keys"));
    const faults = { crash: false, offline: false, boot: "system", elapsed: 0, wall: 0, status: 0 };
    const orders: string[] = [];
    const open = (source: WorkflowRepository = local) => new ManagedCinema({ local: source, profile, dataDir, keys, ...(connectionString ? { connectionString } : {}),
      surface: connectionString ? "nas" : "desktop", audience: "sync-test", publicKeys: f.publicKeys,
      transport: (url, init) => faults.offline ? Promise.reject(new TypeError("offline")) :
        faults.status ? Promise.resolve(new Response(null, { status: faults.status })) : f.transport(url, init),
      execute: async ticket => { orders.push(ticket.requestId); return { status: "already_tracked", workflowRunId: null }; },
      clock: () => ({ boot: faults.boot, clock: "suspend-aware", elapsed: f.clock.now + faults.elapsed,
        wall: f.clock.now + faults.wall, includesSleep: true }),
      afterDestroyKey: () => { if (faults.crash) throw new Error("simulated crash"); },
    });
    const s = open();
    cleanups.push(() => local.close(), () => s.close());
    return { s, local, open, dataDir, faults, path, orders };
  }
  const connectionString = forceDesktop ? undefined : process.env.MEDIARY_S4_TEST_POSTGRES;
  let original: PostgresWorkflowRepository | undefined;
  if (connectionString) {
    const schema = "s4_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new pg.Pool({ connectionString });
    await admin.query("CREATE SCHEMA " + schema);
    cleanups.push(async () => { await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });
    original = new PostgresWorkflowRepository(new pg.Pool({ connectionString, options: "-c search_path=" + schema }));
  }
  const host = device("home", connectionString, original);
  await seed(host.local, 66, count, "cloud");
  await login(host.s, f);
  f.pay();
  await host.s.action({ op: "start", driveModes: { cloud: "synced" } });
  expect((await host.s.summary()).role).toBe("host");
  return { f, host, device };
}

async function login(service: ManagedCinema, f: CinemaFixture, email = address) {
  f.advance();
  await service.action({ op: "send", email });
  const reply = await service.action({ op: "verify", code: fixtureCode(f) });
  expect(JSON.stringify(reply)).not.toMatch(/masterKey|sessionToken|clientProof|privateKey|deviceSessionToken/i);
}

const titles = async (repo: WorkflowRepository) => (await repo.readSyncProjection!(profile)).media_titles.length;
const progress = async (repo: WorkflowRepository) => (await repo.listPlaybackProgress!(profile))[0]!;
const localData = async (repo: WorkflowRepository) => new Projection(profile, await repo.readSyncProjection!(profile)).collect();

const day = 86_400_000;
const hostSolo = { view: "solo", scope: "current-host", cloud: false };

it.each(["nas", "desktop"] as const)("keeps the %s working library across offline restart and recheck without copying to an empty profile", async surface => {
  const test = await managedFixture();
  cleanups.push(test.close);
  const home = test.device(surface);
  await home.start();
  const work = await home.s.currentRepository();
  await seed(work, 66, 2, "cloud");
  const partition = home.s.partitionId;
  const before = test.f.routes.length;
  home.faults.offline = true;
  expect((await home.s.action({ op: "check" })).access).toEqual(hostSolo);
  test.f.advance(day + 1);
  const offline = await home.s.action({ op: "sync" });
  expect(offline).toMatchObject({ access: hostSolo, online: false, mayRunCinemaJobs: false, mayDispatch: false, purgeAt: null });
  expect(deviceWarning(deviceSummary(offline))).toBeNull();
  expect(await home.s.currentRepository()).toBe(work);
  expect(await titles(home.repo)).toBe(2);
  await home.repo.upsertPlaybackProgress!({ ...await progress(home.repo), positionTicks: 20000 });
  await home.s.close();
  const restarted = home.open();
  expect(await titles(restarted.repository)).toBe(2);
  expect(restarted.partitionId).toBe(partition);
  expect((await progress(restarted.repository)).positionTicks).toBe(20000);
  expect(test.f.routes).toHaveLength(before);
  home.faults.offline = false;
  test.transport.mockResolvedValueOnce(Response.json({ error: "bad_request" }, { status: 400 }));
  await expect(restarted.action({ op: "check" })).rejects.toMatchObject({ status: 400 });
  const recheck = await restarted.summary();
  expect(recheck.access).toEqual(hostSolo);
  expect(deviceWarning(deviceSummary(recheck))).toBeNull();
  expect(await titles(restarted.repository)).toBe(2);
  expect(await titles(home.local)).toBe(0);
  expect(await home.local.listPlaybackProgress!(profile)).toEqual([]);
  await restarted.action({ op: "leave" });
  expect(await titles(home.local)).toBe(0);
  expect(await home.local.listConnectedStorages(profile)).toEqual([]);
});

it("keeps the mounted host usable when a phone has already deleted the account and refresh returns only 401", async () => {
  const test = await managedFixture();
  cleanups.push(test.close);
  const home = test.device("nas");
  await home.start();
  await seed(await home.s.currentRepository(), 66, 1, "cloud");
  const phone = await test.f.app("mobile");
  const account = await phone.login();
  test.f.advance();
  const challenge = await phone.client.sendOtp("delete_account", account);
  const proof = await phone.client.verifyOtp("delete_account", challenge, test.code(), account);
  const accepted = await phone.client.deleteAccount(account, proof);
  expect((await phone.client.deletionStatus(accepted.receipt)).state).toBe("queued");
  test.f.flush();
  expect((await phone.client.deletionStatus(accepted.receipt)).state).toBe("done");
  expect(test.f.accounts.size).toBe(0);
  expect(test.f.hasCinema).toBe(false);
  // The old proof can no longer be matched. A generic 401 is not evidence
  // of vault erasure or permission to export a paid copy on leave.
  await expect(home.s.action({ op: "check" })).rejects.toMatchObject({ status: 401 });
  expect((await home.s.summary()).access).toEqual(hostSolo);
  expect(await titles(home.repo)).toBe(1);
  expect(await titles(home.local)).toBe(0);
  await home.s.close();
  const reopened = home.open();
  expect((await progress(reopened.repository)).positionTicks).toBe(12000);
  expect(await titles(reopened.repository)).toBe(1);
});

it("does not reopen a known lost host assignment on a later inconclusive check", async () => {
  const test = await managedFixture();
  cleanups.push(test.close);
  const home = test.device();
  await home.start();
  await seed(await home.s.currentRepository(), 66, 1, "cloud");
  for (const error of ["needs_host", "bad_request"]) {
    test.transport.mockResolvedValueOnce(Response.json({ error }, { status: 409 }));
    await expect(home.s.action({ op: "check" })).rejects.toMatchObject({ code: error });
    expect((await home.s.summary()).access).toEqual({ view: "locked", cause: "needs-host" });
    await expect(home.s.currentRepository()).rejects.toMatchObject({ status: 403 });
  }
  await home.s.action({ op: "leave" });
  expect(await titles(home.local)).toBe(0);
});

it("keeps the working partition intact if preserving the host library fails before purge", async () => {
  const test = await managedFixture();
  cleanups.push(test.close);
  const home = test.device();
  await home.start();
  await seed(await home.s.currentRepository(), 66, 1, "cloud");
  const directory = home.s.directory!;
  test.f.refund();
  await home.s.action({ op: "check" });
  vi.spyOn(home.local, "commitSyncProjection").mockResolvedValueOnce(null);
  await expect(home.s.action({ op: "leave" })).rejects.toMatchObject({ code: "local_changed" });
  expect((await stat(directory)).isDirectory()).toBe(true);
  expect(await titles(home.repo)).toBe(1);
  expect(await titles(home.local)).toBe(0);
  await home.s.action({ op: "leave" });
  expect(await titles(home.local)).toBe(1);
});

it("recognizes the signed pass end during recheck and keeps both the original login and newer host work", async () => {
  const { f, host } = await setup(1);
  const work = await host.s.currentRepository();
  await seed(work, 67, 2, "added");
  await host.s.repository.upsertPlaybackProgress!({ ...await progress(work), positionTicks: 23000,
    lastPlayedAt: "2026-10-11T10:00:00.000Z" });
  host.faults.status = 400;
  await expect(host.s.action({ op: "check" })).rejects.toMatchObject({ status: 400 });
  host.faults.wall = 60 * day;
  f.advance(30 * day - 1);
  expect(deviceWarning(deviceSummary(await host.s.summary()))).toBeNull();
  expect(await titles(host.s.repository)).toBe(3);
  expect(await titles(host.local)).toBe(1);
  f.advance(1);
  expect(deviceWarning(deviceSummary(await host.s.summary()))).toBe("expired");
  await host.s.action({ op: "leave" });
  expect(await titles(host.local)).toBe(3);
  expect((await progress(host.local)).positionTicks).toBe(23000);
  expect((await host.local.findConnectedStorageByUid("pan115", "cloud"))?.payload).toEqual({ cookie: "UID=cloud; CID=isolated-s4" });
  expect((await host.local.findConnectedStorageByUid("pan115", "added"))?.payload).toEqual({});
}, 15_000);

it("retains host titles, copies and progress only on vault erasure or confirmed pass expiry", async () => {
  const events = ["retention", "vault_reset", "missing_vault", "device_evicted", "refund", "pass_end", "paid", "offline"] as const;
  await fc.assert(fc.asyncProperty(fc.constantFrom(...events), fc.constantFrom("desktop" as const, "nas" as const),
    fc.integer({ min: 1, max: 5 }), async (event, surface, count) => {
      const test = await managedFixture();
      try {
        const { f, transport } = test;
        const home = test.device(surface);
        await home.start();
        await seed(await home.s.currentRepository(), 66, count, "cloud");
        expect(await titles(home.local)).toBe(0);
        const directory = home.s.directory!;
        const removed = ["retention", "vault_reset", "missing_vault", "device_evicted"].includes(event);
        if (event === "retention") {
          f.advance((30 + 180) * day);
          f.state.wiping = true;
          await home.s.action({ op: "check" });
        } else if (event === "missing_vault") {
          transport.mockImplementation((url, init) => String(url).endsWith("/v2/status")
            ? Promise.resolve(Response.json({ exists: false })) : f.transport(url, init));
          await home.s.playbackPermit(true);
        } else if (event === "vault_reset" || event === "device_evicted") {
          transport.mockImplementation((url, init) => String(url).endsWith("/v2/devices/refresh")
            ? Promise.resolve(Response.json({ error: event }, { status: event === "vault_reset" ? 409 : 403 })) : f.transport(url, init));
          await home.s.action({ op: "check" });
        } else if (event !== "paid") {
          if (event === "refund") f.refund();
          else {
            home.faults.offline = true;
            f.advance(event === "pass_end" ? 30 * day : day + 1);
          }
          const status = await home.s.action({ op: "check" });
          expect(status.access).toEqual(hostSolo);
          expect(deviceWarning(deviceSummary(status))).toBe(event === "offline" ? null : "expired");
        }
        if (removed) {
          expect((await home.s.summary()).access).toEqual({ view: "locked", cause: "removed" });
          expect(home.s.partitionId).toBeUndefined();
        }
        await home.s.action({ op: "leave" });
        await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
        const keep = !["paid", "offline", "device_evicted"].includes(event);
        expect(await titles(home.repo)).toBe(keep ? count : 0);
        expect(await home.local.listSyncStateRecords!(profile)).toEqual([]);
        if (keep) {
          expect((await progress(home.repo)).positionTicks).toBe(12000);
          expect(await home.repo.getAccountSetting(profile, "quality_preference")).toBe("high");
          for (let i = 66; i < 66 + count; i++) {
            expect(await home.repo.listEpisodeCopies!("tmdb_tv_" + i + "_s1")).toMatchObject([{ fileIds: [fileId] }]);
          }
          const drives = await home.local.listConnectedStorages(profile);
          expect(drives).toMatchObject([{ providerUid: "cloud", status: "frozen" }]);
          expect(drives[0]!.payload).toEqual({});
        } else {
          expect(await home.local.listPlaybackProgress!(profile)).toEqual([]);
          expect(await home.local.listConnectedStorages(profile)).toEqual([]);
        }
      } finally { await test.close(); }
    }), { seed: 520524, numRuns: 16, examples: events.map(event => [event, "nas", 2]) });
}, 30_000);

it("uses TMDB namespace and ID, never the display title, to count dual origins", () => {
  fc.assert(fc.property(fc.array(fc.record({ id: fc.integer({ min: 1, max: 20 }),
    type: fc.constantFrom("movie", "tv", "anime"), local: fc.boolean() }), { maxLength: 100 }), rows => {
    const source = (local: boolean) => rows.filter(r => r.local === local)
      .map(r => ({ payload: JSON.stringify({ type: r.type, tmdbId: r.id, title: "同名" }) }));
    const ns = (r: typeof rows[number]) => (r.type === "movie" ? "m" : "t") + r.id;
    const all = new Set(rows.map(ns)), a = new Set(rows.filter(r => r.local).map(ns)), b = new Set(rows.filter(r => !r.local).map(ns));
    expect(previewLibrary(source(true), source(false))).toEqual({ local: a.size, remote: b.size,
      overlap: [...a].filter(x => b.has(x)).length, merged: all.size });
  }), { seed: 520401, numRuns: 160 });
});

it("mounts a verified QR desktop directly as a viewer in one pull without touching its local library", async () => {
  const { f, host, device } = await setup(130, true);
  const guest = device("qr-desktop");
  await seed(guest.local, 1, 2, "local");
  const { quick } = await host.s.action({ op: "quick" });
  const before = f.box.nextSeq, start = f.routes.length;
  const joined = await guest.s.action({ op: "redeem", ticket: quick!.ticket });
  expect(joined).toMatchObject({ phase: "mounted", enabled: true, role: "viewer", mayRequestOwnDeletion: true,
    hasLocalLibrary: true, hasLocalDrives: true });
  expect(joined).not.toHaveProperty("preview");
  expect(f.box.nextSeq).toBe(before);
  expect(f.routes.slice(start).filter(r => r === "POST /v2/devices/join")).toHaveLength(0);
  expect(f.routes.slice(start).filter(r => r === "GET /v2/changes")).toHaveLength(2);
  expect(f.devices.get(joined.devices!.find(d => d.self)!.slot)?.mergeAllowed).toBe(false);
  expect(await titles(host.s.repository)).toBe(130);
  expect(await titles(guest.s.repository)).toBe(130);
  expect(await titles(guest.local)).toBe(2);
}, 30_000);

it("keeps join-viewer in preview until initial pull succeeds and resumes without re-pulling committed pages", async () => {
  const { f, device } = await setup(505, true);
  const guest = device("retry-viewer");
  await seed(guest.local, 1, 2, "local");
  await login(guest.s, f);
  const origTransport = f.transport;
  let changesCalls = 0;
  let failSecond = true;
  const flaky = new ManagedCinema({
    local: guest.local,
    profile,
    dataDir: guest.dataDir,
    keys: protectedFiles(join(guest.dataDir, "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: async (url, init) => {
      if (String(url).includes("/v2/changes?")) {
        changesCalls++;
        if (failSecond && changesCalls === 2) {
          failSecond = false;
          throw new Error("timeout mid-pull");
        }
      }
      return origTransport(url, init);
    },
    clock: () => ({ boot: "b-retry", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => flaky.close());
  await flaky.start();
  await expect(flaky.action({ op: "join-viewer" })).rejects.toThrow();
  expect(await flaky.summary()).toMatchObject({ phase: "preview", enabled: false });
  expect(await guest.local.getAccountSetting(profile, CINEMA_STARTED_KEY)).toBeNull();
  const driveRead = vi.spyOn(guest.local, "listConnectedStorages");
  expect(await flaky.accountView()).toMatchObject({ phase: "preview", drives: [] });
  expect(driveRead).not.toHaveBeenCalled();
  driveRead.mockRestore();

  const seenSince: string[] = [];
  const resumed = new ManagedCinema({
    local: guest.local,
    profile,
    dataDir: guest.dataDir,
    keys: protectedFiles(join(guest.dataDir, "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/v2/changes") seenSince.push(parsed.searchParams.get("since") ?? "");
      return origTransport(url, init);
    },
    clock: () => ({ boot: "b-retry-2", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => resumed.close());
  expect(await resumed.action({ op: "join-viewer" })).toMatchObject({ phase: "mounted", enabled: true, role: "viewer" });
  expect(seenSince[0]).toBe("500");
  expect(seenSince).not.toContain("0");
  expect(await titles(resumed.repository)).toBe(505);
}, 30_000);

it("blocks join-viewer and redeem while local workflow runs are active and hydrates presence for unjoined NAS", async () => {
  const { f, host, device } = await setup(1, true);
  const viewer = device("busy-viewer");
  await login(viewer.s, f);
  const runsSpy = vi.spyOn(viewer.local, "listActiveWorkflowRuns").mockResolvedValue([{ id: "run_1" } as never]);
  const projSpy = vi.spyOn(viewer.local, "readSyncProjection");
  const routeStart = f.routes.length;
  await expect(viewer.s.action({ op: "join-viewer" })).rejects.toMatchObject({ code: "busy" });
  expect(f.routes.slice(routeStart)).not.toContain("POST /v2/devices/join");
  expect(projSpy).not.toHaveBeenCalled();

  const qrViewer = device("busy-qr");
  const qr = await host.s.action({ op: "quick" });
  const qrRunsSpy = vi.spyOn(qrViewer.local, "listActiveWorkflowRuns").mockResolvedValue([{ id: "run_2" } as never]);
  await expect(qrViewer.s.action({ op: "redeem", ticket: qr.quick!.ticket })).rejects.toMatchObject({ code: "busy" });
  runsSpy.mockRestore();
  projSpy.mockRestore();
  qrRunsSpy.mockRestore();

  const nasFolder = await mkdtemp(join(tmpdir(), "mediary-nas-presence-"));
  const nasLocal = createSqliteWorkflowRepository({ path: join(nasFolder, "nas.sqlite") });
  const nasService = new ManagedCinema({
    local: nasLocal,
    profile,
    dataDir: nasFolder,
    keys: protectedFiles(join(nasFolder, "keys")),
    surface: "nas",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: f.transport,
    clock: () => ({ boot: "nas-b", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => rm(nasFolder, { recursive: true, force: true }), () => nasLocal.close(), () => nasService.close());
  await seed(nasLocal, 1, 1, "local");
  await login(nasService, f);
  expect(await nasService.accountView()).toMatchObject({ surface: "nas", enabled: false, hasCinema: true, hasLocalLibrary: true, hasLocalDrives: true });
}, 30_000);

it("mounts a desktop viewer in one step without reading or publishing an old 115 library, then restores it on exit", async () => {
  const { f, device } = await setup(130, true);
  const guest = device("viewer");
  await seed(guest.local, 1, 2, "local");
  // An old standalone opt-out must not strip the cloud login in the new partition.
  await guest.local.setAccountSetting(profile, "sync:v1:drive_modes", JSON.stringify({ "115:cloud": "local_override" }));
  const before = await guest.local.readSyncProjection!(profile);
  const driveRead = vi.spyOn(guest.local, "listConnectedStorages");
  const projectionRead = vi.spyOn(guest.local, "readSyncProjection");
  await login(guest.s, f);
  const account = await guest.s.accountView();
  expect(account).toMatchObject({ hasCinema: true, phase: "account", drives: [] });
  const first = f.routes.length, seq = f.box.nextSeq;
  const joined = await guest.s.action({ op: "join-viewer" }, account.scope);
  expect(joined).toMatchObject({ phase: "mounted", enabled: true, role: "viewer", hasLocalLibrary: true, hasLocalDrives: true });
  expect(joined).not.toHaveProperty("preview");
  expect(guest.s.lastCycle).toMatchObject({ pushed: 0, pulled: f.box.records.size });
  expect(f.devices.get(joined.devices!.find(d => d.self)!.slot)?.mergeAllowed).toBe(false);
  const calls = f.routes.slice(first);
  expect(calls.filter(p => p === "POST /v2/devices/join")).toHaveLength(1);
  expect(calls.filter(p => p === "GET /v2/changes")).toHaveLength(2);
  expect((await guest.s.accountView()).drives).toMatchObject([{ provider: "pan115", mode: "synced" }]);
  expect(await titles(guest.s.repository)).toBe(130);
  expect((await progress(guest.s.repository)).positionTicks).toBe(12000);
  expect(await guest.s.repository.findConnectedStorageByUid("pan115", "local")).toBeNull();
  expect(await guest.s.repository.findConnectedStorageByUid("pan115", "cloud")).toMatchObject({ payload: { cookie: expect.stringContaining("UID=cloud") } });
  expect(driveRead).not.toHaveBeenCalled();
  expect(projectionRead).not.toHaveBeenCalled();
  driveRead.mockRestore();
  projectionRead.mockRestore();
  await guest.s.action({ op: "sync" });
  expect(f.box.nextSeq).toBe(seq);
  expect(f.routes.slice(first).filter(p => /^(POST|PUT|DELETE) \/v2\/(records|blobs|requests)/.test(p))).toEqual([]);
  await guest.s.close();
  const restored = guest.open();
  cleanups.push(() => restored.close());
  expect(await restored.summary()).toMatchObject({ phase: "mounted", hasLocalLibrary: true, hasLocalDrives: true });
  await restored.action({ op: "leave" });
  expect(await restored.repository.readSyncProjection!(profile)).toEqual(before);
  expect((await progress(restored.repository)).positionTicks).toBe(25000);
  expect(await restored.repository.findConnectedStorageByUid("pan115", "local")).toMatchObject({ payload: { cookie: expect.stringContaining("UID=local") } });
  expect(f.box.nextSeq).toBe(seq);
}, 30_000);

it("keeps viewer joins out of first-host creation, NAS handoff and existing mounts", async () => {
  const test = await managedFixture();
  cleanups.push(test.close);
  const host = test.device(), nas = test.device("nas");
  await host.login();
  await expect(host.s.action({ op: "join-viewer" })).rejects.toMatchObject({ code: "needs_host" });
  test.f.pay();
  await host.s.action({ op: "start", driveModes: {} });
  await expect(host.s.action({ op: "join-viewer" })).rejects.toMatchObject({ code: "already_joined" });
  await nas.login();
  await expect(nas.s.action({ op: "join-viewer" })).rejects.toMatchObject({ code: "forbidden" });
  expect(test.f.routes).not.toContain("POST /v2/devices/join");
  expect((await host.s.summary()).role).toBe("host");
});

it("resumes an old preview as a viewer without retaining its local opt-outs or importing its original titles", async () => {
  const { f, device } = await setup(1, true);
  const guest = device("preview-viewer");
  await seed(guest.local, 1, 2, "local");
  await guest.local.setAccountSetting(profile, "sync:v1:drive_modes", JSON.stringify({ "115:cloud": "local_override" }));
  await login(guest.s, f);
  expect((await guest.s.action({ op: "preview" })).phase).toBe("preview");
  const before = f.box.nextSeq;
  await guest.s.close();
  const resumed = guest.open();
  cleanups.push(() => resumed.close());
  expect(await resumed.action({ op: "join-viewer" })).toMatchObject({ phase: "mounted", role: "viewer" });
  expect(await titles(resumed.repository)).toBe(1);
  expect(await resumed.repository.findConnectedStorageByUid("pan115", "cloud")).toMatchObject({
    payload: { cookie: expect.stringContaining("UID=cloud") },
  });
  expect(await resumed.repository.findConnectedStorageByUid("pan115", "local")).toBeNull();
  await resumed.action({ op: "sync" });
  expect(f.box.nextSeq).toBe(before);
});

it("mounts a real 86 + 324 - 21 replica, keeps both drive copies, and never exports the original on exit", async () => {
  const { f, host, device } = await setup();
  const guest = device("guest");
  await seed(guest.local, 1, 86, "local");
  await login(guest.s, f);
  const { preview } = await guest.s.action({ op: "preview" });
  expect(preview).toMatchObject({ local: 86, remote: 324, overlap: 21, merged: 389 });
  expect(await titles(guest.s.repository)).toBe(86);
  await expect(guest.s.action({ op: "join", choice: "merge", revision: preview!.revision, driveModes: {} }))
    .rejects.toMatchObject({ code: "drive_consent_required" });
  await guest.s.action({ op: "join", choice: "merge", revision: preview!.revision, driveModes: { local: "local_override" } });
  const work = guest.s.repository;
  expect(await titles(work)).toBe(389);
  expect(await titles(guest.local)).toBe(86);
  expect((await progress(work)).positionTicks).toBe(12000);
  expect((await progress(guest.local)).positionTicks).toBe(25000);
  const data = await localData(work);
  expect([...data.values()].filter(r => r.coll === "copy" && r.key.startsWith("tv:66:"))).toHaveLength(2);
  expect([...data.values()].filter(r => r.coll === "workspace")).toHaveLength(2);
  expect(JSON.stringify([...data.values()])).not.toContain("DO_NOT_UPLOAD");
  const refs = await originRecords(work, profile);
  expect(refs.filter(r => r.coll === "title" && r.key === "tv:66").map(r => r.origin).sort()).toEqual(["local", "remote"]);
  expect(refs.filter(r => r.coll === "drive").every(r => r.sourceDevice && r.sourceRevision && r.credentialRef)).toBe(true);
  expect((await work.listEpisodeCopies!("tmdb_tv_66_s1")).map(c => c.fileIds)).toEqual([[fileId], [fileId]]);
  await work.upsertPlaybackProgress!({ ...await progress(work), positionTicks: 19600 });
  await guest.s.action({ op: "sync" });
  await host.s.action({ op: "sync" });
  expect((await progress(host.s.repository)).positionTicks).toBe(19600);
  // Owner-verified desktop viewer publishes the 65 merged new titles directly without switching host.
  expect(await titles(host.s.repository)).toBe(389);
  const preHandoff = device("pre-handoff-readback");
  const preQuick = await host.s.action({ op: "quick" });
  await preHandoff.s.action({ op: "redeem", ticket: preQuick.quick!.ticket });
  expect(await titles(preHandoff.s.repository)).toBe(389);
  const preLocalDrive = await preHandoff.s.repository.findConnectedStorageByUid("pan115", "local");
  expect(preLocalDrive?.payload).not.toHaveProperty("cookie");
  await host.s.repository.upsertPlaybackProgress!({ ...await progress(host.s.repository), positionTicks: 4500 });
  await host.s.action({ op: "sync" });
  await guest.s.action({ op: "sync" });
  expect((await progress(work)).positionTicks).toBe(4500);
  expect(await titles(host.s.repository)).toBe(389);
  const slot = (await guest.s.summary()).devices!.find(d => d.self)!.slot;
  f.advance();
  await guest.s.action({ op: "challenge", purpose: "switch_host" });
  await host.s.action({ op: "drain", target: slot });
  expect((await guest.s.action({ op: "switch", mode: "handoff", code: fixtureCode(f), confirm: true })).role).toBe("host");
  const another = device("readback");
  // Handoff revokes both control sessions even though the new host holds a device lease.
  await expect(guest.s.action({ op: "quick" }).then(() => "issued")).rejects.toMatchObject({ code: "email_required", status: 401 });
  await login(guest.s, f);
  const quick = await guest.s.action({ op: "quick" });
  await another.s.action({ op: "redeem", ticket: quick.quick!.ticket });
  expect(await titles(another.s.repository)).toBe(389);
  const restoredLocalDrive = await another.s.repository.findConnectedStorageByUid("pan115", "local");
  expect(restoredLocalDrive?.payload).not.toHaveProperty("cookie");
  expect(await host.s.gate()).toBe(false);
  expect((await host.s.action({ op: "check" })).role).not.toBe("host");
  const before = f.box.records.size;
  await guest.s.action({ op: "leave" });
  expect(f.box.records.size).toBe(before);
  expect(await titles(work)).toBe(86);
  expect((await progress(work)).positionTicks).toBe(25000);
  expect(await titles(host.local)).toBe(324);
}, 60_000);

it("seals local storage on cloud-only and completes purge_pending before reads after a crash", async () => {
  const { f, device } = await setup();
  const guest = device("cloudOnly");
  await seed(guest.local, 1, 86, "local");
  await login(guest.s, f);
  const { preview } = await guest.s.action({ op: "preview" });
  const seq = () => f.box.nextSeq;
  const before = seq();
  await guest.s.action({ op: "join", choice: "cloud-only", revision: preview!.revision, driveModes: {} });
  expect(await titles(guest.s.repository)).toBe(324);
  expect(await titles(guest.local)).toBe(86);
  expect(seq()).toBe(before);
  const dir = guest.s.directory!;
  const key = guest.s.partitionId!;
  expect((await stat(join(guest.dataDir, "keys", key))).mode & 0o777).toBe(0o600);
  expect((await readFile(join(dir, "cinema.sqlite"))).includes("CID=isolated-s4")).toBe(false);
  await writeFile(join(dir, "leftover"), "thumbnail");
  guest.faults.crash = true;
  await expect(guest.s.action({ op: "leave" })).rejects.toThrow("simulated crash");
  expect(JSON.parse((await guest.local.getAccountSetting(profile, MOUNT_KEY))!).phase).toBe("purge_pending");
  await expect(stat(join(guest.dataDir, "keys", key))).rejects.toMatchObject({ code: "ENOENT" });
  await guest.s.close();
  guest.faults.crash = false;
  const reopened = createSqliteWorkflowRepository({ path: guest.path });
  const restarted = guest.open(reopened);
  cleanups.push(() => reopened.close(), () => restarted.close());
  expect(await titles(restarted.repository)).toBe(86);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  expect(seq()).toBe(before);
  expect(await originRecords(restarted.repository, profile)).toHaveLength(0);
  await login(restarted, f, second);
  expect(await titles(restarted.repository)).toBe(86);
  expect((await restarted.summary()).role).toBe("standalone");
}, 60_000);

it("empty restore, rewraps, token refresh and a switch to local login cannot mint local credentials", async () => {
  const { f, device } = await setup();
  const empty = device("empty");
  await login(empty.s, f);
  await empty.s.action({ op: "preview" });
  expect(await titles(empty.s.repository)).toBe(324);
  const [shared] = await empty.s.repository.listConnectedStorages(profile);
  expect(shared!.payload).toMatchObject({ cookie: expect.any(String) });
  await fc.assert(fc.asyncProperty(fc.array(fc.string({ maxLength: 24 }), { minLength: 1, maxLength: 5 }), async shells => {
    for (const shell of shells) await empty.s.repository.upsertConnectedStorage({
      ...shared!, payload: { cookie: "rotated-" + shell, meta: { origin: "local", credentialRef: "local", epoch: 74 } },
    });
    expect(await empty.local.listConnectedStorages(profile)).toEqual([]);
  }), { seed: 520402, numRuns: 12 });
  await empty.s.action({ op: "drive", storageId: shared!.id, mode: "local_override" });
  expect((await empty.s.repository.listConnectedStorages(profile))[0]?.payload).not.toHaveProperty("cookie");
  await expect(empty.s.repository.upsertConnectedStorage(shared!)).rejects.toThrow();
  await expect(empty.s.registerLogin({ ...shared!, payload: { cookie: "Cookie: CID=isolated-s4; UID=cloud", meta: { origin: "local" } } }))
    .rejects.toMatchObject({ code: "independent_login_required" });
  await empty.s.action({ op: "leave" });
  expect(await titles(empty.s.repository)).toBe(0);
  expect(await empty.local.listConnectedStorages(profile)).toEqual([]);
}, 60_000);

class TestDrive {
  writes = 0;
  async createDirectory() { this.writes++; return fileId; }
  async removeDirectory() { this.writes++; return { removed: true }; }
}
function executor(s: ManagedCinema) {
  const target = new TestDrive();
  const store = guardedStorage(target as unknown as StorageExecutor, s.repository);
  return { target, write: () => store.createDirectory({ name: "fixture", parentId: fileId }), remove: () => store.removeDirectory(fileId) };
}

it("drains before handoff, fences the old host, accepts a viewer order exactly once and respects the fault takeover window", async () => {
  const { f, host, device } = await setup(3, true);
  const guest = device("new");
  await login(guest.s, f);
  const added = await guest.s.action({ op: "preview" });
  const slot = added.devices!.find(d => d.self)!.slot;
  expect(added).toMatchObject({ role: "viewer", epoch: 1, mayDispatch: true, mayRunCinemaJobs: false });
  const old = executor(host.s), viewer = executor(guest.s);
  await expect(old.write()).resolves.toBe(fileId);
  await expect(viewer.remove()).rejects.toMatchObject({ code: "write_ticket_required" });
  expect((await guest.s.route("115:cloud", { op: "track_movie",
    target: { tmdbId: 73, mediaType: "movie", title: "订单", candidateId: "tmdb_movie_73" } },
  async () => { throw new Error("Viewer executed an order"); })).status).toBe("dispatched_to_peer");
  await host.s.action({ op: "sync" });
  await host.s.action({ op: "sync" });
  expect(host.orders).toHaveLength(1);
  const receipt = await host.s.repository.getSyncStateRecord!({ accountId: profile, coll: "lease", logicalKey: "acquire:115:cloud:movie:73" });
  expect(JSON.parse(receipt!.envelopeJson).payload).toMatchObject({ orderId: host.orders[0], hostEpoch: 1, state: "done" });
  f.advance();
  await guest.s.action({ op: "challenge", purpose: "switch_host" });
  const handoff = { op: "switch", mode: "handoff", code: fixtureCode(f), confirm: true } as const;
  await expect(guest.s.action(handoff)).rejects.toMatchObject({ code: "drain_required" });
  await host.s.action({ op: "drain", target: slot });
  await expect(old.remove()).rejects.toMatchObject({ code: "write_ticket_required" });
  expect(await guest.s.action(handoff)).toMatchObject({ role: "host", epoch: 2, mayRunCinemaJobs: true });
  expect(await host.s.action({ op: "check" })).toMatchObject({ role: "viewer", epoch: 2, mayRunCinemaJobs: false });
  await expect(old.remove()).rejects.toMatchObject({ code: "write_ticket_required" });
  expect(old.target.writes).toBe(1);
  const current = executor(guest.s);
  await expect(current.write()).resolves.toBe(fileId);
  expect((await host.s.summary()).mayBill).toBe(false);
  await login(host.s, f);
  f.advance();
  await host.s.action({ op: "challenge", purpose: "switch_host" });
  await guest.s.action({ op: "sync" });
  guest.faults.offline = true;
  expect(await host.s.action({ op: "switch", mode: "takeover", confirm: true, code: fixtureCode(f) }))
    .toMatchObject({ role: "host", epoch: 3, mayRunCinemaJobs: false });
  const recovered = executor(host.s);
  await expect(recovered.write()).rejects.toMatchObject({ code: "write_ticket_required" });
  guest.faults.offline = false;
  await expect(current.remove()).rejects.toMatchObject({ code: "write_ticket_required" });
  expect((await guest.s.summary()).role).toBe("viewer");
  f.advance(WRITE_TTL - 1);
  expect((await host.s.action({ op: "check" })).mayRunCinemaJobs).toBe(false);
  f.advance(1);
  expect((await host.s.action({ op: "sync" })).mayRunCinemaJobs).toBe(true);
  await expect(recovered.remove()).resolves.toEqual({ removed: true });
  await expect(current.remove()).rejects.toMatchObject({ code: "write_ticket_required" });
  expect((await guest.s.action({ op: "check" })).role).toBe("viewer");
  expect(current.target.writes).toBe(1);
  expect(f.routes.every(r => r.includes(" /v2/"))).toBe(true);
}, 30000);

it("keeps transport failures distinct from expiry and seals on suspend, rollback, reboot, refund and eviction", async () => {
  const { f, host, device } = await setup(3);
  const guest = device("viewer");
  await login(guest.s, f);
  const active = await guest.s.action({ op: "preview" });
  const seat = active.devices!.find(d => d.self)!.slot;
  expect(await mediaDenial(guest.s.repository, "emby")).toMatchObject({ status: 403 });
  expect(await mediaDenial(host.s.repository, "emby")).toBeNull();
  const signal = guest.s.signal;
  for (const status of [429, 503, 500]) {
    guest.faults.status = status;
    const lost = await guest.s.action({ op: "check" });
    expect(lost).toMatchObject({ online: false, access: { view: "cinema" } });
    expect(signal.aborted).toBe(false);
  }
  guest.faults.status = 0;
  guest.faults.offline = true;
  guest.faults.wall = -3600000;
  expect((await guest.s.action({ op: "sync" })).access).toEqual({ view: "locked", cause: "recheck" });
  expect(signal.aborted).toBe(true);
  guest.faults.offline = false;
  guest.faults.wall = 0;
  await guest.s.action({ op: "check" });
  guest.faults.offline = true;
  guest.faults.elapsed = 86_399_999;
  expect(await mediaDenial(guest.s.repository)).toBeNull();
  guest.faults.elapsed++;
  expect((await guest.s.action({ op: "sync" })).access).toEqual({ view: "locked", cause: "recheck" });
  await expect(titles(guest.s.repository)).rejects.toMatchObject({ status: 403 });
  guest.faults.boot = "other";
  guest.faults.elapsed = 0;
  expect((await guest.s.decision()).access).toEqual({ view: "locked", cause: "recheck" });
  guest.faults.offline = false;
  f.advance(86_400_000);
  expect((await guest.s.action({ op: "check" })).role).toBe("viewer");
  f.refund();
  expect((await guest.s.action({ op: "check" })).access).toEqual({ view: "locked", cause: "expired" });
  expect((await host.s.action({ op: "check" })).access).toEqual({ view: "solo", scope: "current-host", cloud: false });
  expect(await mediaDenial(host.s.repository, "emby")).toBeNull();
  expect(await host.s.maySchedule()).toBe(true);
  expect(await titles(host.s.repository)).toBe(3);
  f.pay();
  expect(await guest.s.action({ op: "check" })).toMatchObject({ role: "viewer", mayRunCinemaJobs: false, access: { view: "cinema" } });
  expect(await titles(guest.s.repository)).toBe(3);
  await login(host.s, f);
  await host.s.action({ op: "remove", slot: seat });
  expect((await guest.s.action({ op: "check" })).access).toEqual({ view: "locked", cause: "removed" });
  expect(guest.s.partitionId).toBeUndefined();
  await expect(guest.s.action({ op: "check" })).rejects.toMatchObject({ code: "login_required" });
}, 30000);

it("requires per-identity consent for all seven drives and retains only subsequent independent logins", async () => {
  const { f, host, device } = await setup(1, true);
  const guest = device("seven");
  const connected = [
    ["pan115", { cookie: "UID=x; SEID=private" }], ["quark", { cookie: "__uid=quark; __kps=private" }],
    ["uc", { cookie: "__uid=uc; __kps=private" }], ["pan123", { token: "private" }],
    ["guangya", { accessToken: "private", refreshToken: "refresh" }],
    ["tianyi", { accessToken: "private", refreshToken: "refresh", sessionKey: "ephemeral" }],
    ["pikpak", { accessToken: "private", refreshToken: "refresh" }],
  ] as const;
  for (const [provider, payload] of connected) await guest.local.upsertConnectedStorage({
    id: provider, provider, providerUid: fileId, payload, accountId: profile, createdAt: date,
  });
  await login(guest.s, f);
  const p = (await guest.s.action({ op: "preview" })).preview!;
  const choices = Object.fromEntries(connected.map(([provider]) => [provider, "local_override" as const]));
  await fc.assert(fc.asyncProperty(fc.constantFrom(...connected), async ([provider]) => {
    const modes = { ...choices };
    delete modes[provider];
    await expect(guest.s.action({ op: "join", choice: "merge", revision: p.revision, driveModes: modes }))
      .rejects.toMatchObject({ code: "drive_consent_required" });
  }), { seed: 520403, numRuns: 20 });
  await guest.s.action({ op: "join", choice: "merge", revision: p.revision, driveModes: choices });
  expect(await guest.s.repository.listConnectedStorages(profile)).toHaveLength(connected.length + 1);
  const drives = [...(await localData(guest.s.repository)).values()].filter(r => r.coll === "drive");
  expect(drives.filter(d => !!(d.payload as { credential?: unknown }).credential).map(r => r.key)).toEqual(["115:cloud"]);
  const shared = (await guest.s.repository.findConnectedStorageByUid("pan115", "cloud"))!;
  await guest.s.action({ op: "drive", storageId: shared.id, mode: "local_override" });
  await guest.s.registerLogin({ ...shared, payload: { cookie: "UID=cloud; SEID=independent" } });
  await guest.s.action({ op: "sync" });
  await guest.s.action({ op: "leave" });
  const independent = (await guest.local.findConnectedStorageByUid("pan115", "cloud"))!;
  expect(independent.payload).toEqual({ cookie: "UID=cloud; SEID=independent" });
  expect(independent.rootCid).toBeNull();
  expect(await titles(guest.local)).toBe(0);
  expect((await host.s.repository.findConnectedStorageByUid("pan115", "cloud"))!.payload)
    .toMatchObject({ cookie: "UID=cloud; CID=isolated-s4" });
}, 30000);

it("invalidates stale previews, drops a cancelled candidate, and does not restore another account's namespace", async () => {
  const { f, device } = await setup(2);
  const guest = device("cancel");
  await seed(guest.local, 1, 2, "local");
  await login(guest.s, f);
  const p = (await guest.s.action({ op: "preview" })).preview!;
  expect(f.devices.size).toBe(2);
  await guest.local.setAccountSetting(profile, "quality_preference", "medium");
  await expect(guest.s.action({ op: "join", choice: "cloud-only", revision: p.revision, driveModes: {} }))
    .rejects.toMatchObject({ code: "preview_changed" });
  await guest.s.action({ op: "cancel" });
  expect(f.devices.size).toBe(1);
  expect(await guest.s.repository.getAccountSetting(profile, "quality_preference")).toBe("medium");
  await login(guest.s, f, second);
  expect((await guest.s.summary()).enabled).toBe(false);
  expect((await guest.s.repository.listConnectedStorages(profile)).map(s => s.id)).toEqual(["local"]);
}, 30000);

it("refuses unsafe key storage and ignores endpoint overrides outside the controlled build", async () => {
  const root = await mkdtemp(join(tmpdir(), "mediary-keys-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const id = newKeyId();
  const keys = protectedFiles(root);
  await keys("create", id);
  await chmod(join(root, id), 0o644);
  await expect(keys("get", id)).rejects.toThrow("Protected");
  await keys("destroy", id);
  await expect(keys("get", id)).rejects.toThrow();
  await expect(keys("create", "../x")).rejects.toThrow();
  const override = { MEDIARY_SYNC_URL: "https://sync-test.mediaryscout.app", LEASE_PUBLIC_KEYS: '{"k":"test"}' };
  expect(syncBuild({ ...override, NODE_ENV: "production" })).toEqual({ audience: "sync", publicKeys: PRODUCTION_LEASE_PUBLIC_KEYS });
  expect(syncBuild({ ...override, NODE_ENV: "test" })).toEqual({ audience: "sync-test", publicKeys: { k: "test" } });
  expect(syncBuild({ ...override, NODE_ENV: "test", MEDIARY_SYNC_URL: "https://arbitrary.example" }).audience).toBe("sync");
});

it("authenticates persisted evidence after a process restart and refuses even a warm link on a refund", async () => {
  const { f, device } = await setup(2, true);
  const guest = device("reload");
  await login(guest.s, f);
  const first = await guest.s.action({ op: "preview" });
  expect(first.access.view).toBe("cinema");
  await expect(guest.s.action({ op: "send", email: second })).rejects.toMatchObject({ code: "leave_before_switch" });
  await guest.s.close();
  const reopened = createSqliteWorkflowRepository({ path: guest.path });
  const resumed = guest.open(reopened);
  cleanups.push(() => reopened.close(), () => resumed.close());
  guest.faults.offline = true;
  expect(await resumed.summary()).toMatchObject({ online: false, access: { view: "cinema", role: "viewer" } });
  expect(await titles(resumed.repository)).toBe(2);
  guest.faults.offline = false;
  await resumed.action({ op: "check" });
  const storage = (await resumed.repository.listConnectedStorages(profile))[0]!;
  const cache = new DriveDownloadLinkCache();
  const key = buildDriveDownloadCacheKey({ storageId: storage.id, fileId, provider: storage.provider });
  cache.set(key, { url: "https://example.test/media", headers: {}, supportsRedirect: true });
  const { resolveCachedDriveDownloadLink } = await import("../virtual-emby-proxy");
  const permit = vi.spyOn(resumed, "playbackPermit");
  const resolve = (ticket?: string) => resolveCachedDriveDownloadLink({ repository: resumed.repository, storage, fileId, cache,
    ...(ticket ? { permitScopeKey: ticket } : {}) });
  for (let i = 0; i < 10; i++) await resolve("first");
  expect(permit).toHaveBeenCalledTimes(1);
  await expect(resolve()).resolves.toMatchObject({ supportsRedirect: true });
  expect(permit).toHaveBeenCalledTimes(2);
  const current = resumed.signal;
  f.refund();
  await expect(resolve("second")).rejects.toThrow();
  await expect(resolve("first")).rejects.toThrow();
  await expect(resolve()).rejects.toThrow();
  expect(current.aborted).toBe(true);
  expect((await resumed.decision()).access).toEqual({ view: "locked", cause: "expired" });
  expect(await mediaDenial(resumed.repository)).toMatchObject({ status: 402 });
}, 30000);

it("a matching local drive and a cloud drive keep their identities but never share a credential after opt-out", async () => {
  const { f, device } = await setup(1, true);
  const guest = device("conflict");
  await guest.local.upsertConnectedStorage({ id: "own", provider: "pan115", providerUid: "cloud", accountId: profile,
    createdAt: date, payload: { cookie: "UID=cloud; SEID=owner-only" } });
  await login(guest.s, f);
  const p = (await guest.s.action({ op: "preview" })).preview!;
  expect(p.drives).toMatchObject([{ id: "own", conflict: true }]);
  await guest.s.action({ op: "join", choice: "merge", revision: p.revision, driveModes: { own: "local_override" } });
  const before = await originRecords(guest.s.repository, profile);
  expect(before.find(r => r.origin === "remote" && r.coll === "drive")?.credentialRef).toBeNull();
  expect(before.find(r => r.origin === "local" && r.coll === "drive")?.credentialRef).toBeTruthy();
  const row = await guest.s.repository.getSyncStateRecord!({ accountId: profile, coll: "drive", logicalKey: "115:cloud" });
  expect(row?.envelopeJson).not.toContain("isolated-s4");
  expect(row?.envelopeJson).not.toContain("owner-only");
  await guest.s.action({ op: "sync" });
  const own = await guest.s.repository.findConnectedStorageByUid("pan115", "cloud");
  expect(own?.payload).toEqual({ cookie: "UID=cloud; SEID=owner-only" });
  await guest.s.action({ op: "leave" });
  expect((await guest.s.repository.findConnectedStorageByUid("pan115", "cloud"))?.id).toBe("own");
});
