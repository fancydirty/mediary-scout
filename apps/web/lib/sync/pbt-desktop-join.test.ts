import Database from "better-sqlite3";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository, readLocalSubtitleFile, resolveLocalSubtitlesRootDir } from "@media-track/workflow";
import { advanceHlcLocal, cinemaRecord, deriveBlobId, hashSyncEnvelope, sealSyncBlob, sha256Hex, type SyncCollection } from "@media-track/workflow/sync";
import { RepositorySyncAdapter } from "./repository-adapter";
import { Projection } from "./projection";
import { deviceSummary } from "./device-summary";
import { DRIVE_MODES_KEY } from "./drive-policy";
import { managedFixture } from "./test-worker";
import { watchJoinProgress } from "../../components/settings/sync-dialogs";
import { syncError } from "../../components/settings/sync-client";

vi.mock("server-only", () => ({}));

const driveKey = "115:user";
const season = "tv:1:s1:" + driveKey;
const records = [
  ["drive", driveKey, { provider: "115", providerUid: "user", label: "test", rootCid: "1", createdAt: "now", credentialEpoch: 0 }],
  ["title", "tv:1", { type: "tv", tmdbId: 1 }],
  ["season", season, { titleKey: "tv:1", driveKey, seasonNumber: 1 }],
  ["episode", season, { episodes: { S01E01: { status: "obtained" } } }],
  ["copy", season + ":S01E01", { fileIds: ["123456789012345678"], recordedAt: "now", runId: "run", fileStatus: "present" }],
  ["setting", "drive_order", { value: JSON.stringify([driveKey]) }],
] as const;

it("projects an orphan chain on the exact page that supplies its last dependency, including after reopening", async () => {
  const permutation = fc.shuffledSubarray([...records], { minLength: records.length });
  const accountId = DEFAULT_ACCOUNT_ID;
  await fc.assert(fc.asyncProperty(permutation, fc.boolean(), async (order, restart) => {
    const repo = new SqliteWorkflowRepository(new Database(":memory:"));
    const open = async () => {
      const adapter = new RepositorySyncAdapter(repo, accountId, "viewer", { managed: { role: "viewer", now: Date.now, pullOnly: true } });
      await adapter.loadCheckpoint();
      return adapter;
    };
    const applied = vi.spyOn(Projection.prototype, "apply");
    try {
      let adapter = await open();
      const seen = new Set<SyncCollection>();
      for (const [coll, logicalKey, payload] of order) {
        const hlc = advanceHlcLocal(null, 100 + seen.size, "host");
        const envelope = { deviceId: "host", hlc, deleted: false, logicalKey, payload };
        const hash = await hashSyncEnvelope(envelope);
        const checkpoint = { cursor: seen.size + 1, hlc };
        await adapter.applyRemoteBatch({ records: [{ coll, envelope, expectedLocalHash: null, localHash: hash, pushedHash: hash, remoteRev: 1 }],
          checkpoint, blobs: [], workspaceConflicts: [] });
        seen.add(coll);
        const rows = await repo.readSyncProjection(accountId);
        const ready = seen.has("drive") && seen.has("title") && seen.has("season");
        expect(rows.tracked_seasons.length).toBe(Number(ready));
        expect(rows.episode_copies.length).toBe(Number(ready && seen.has("copy")));
        expect(rows.episode_states.length).toBe(Number(ready && seen.has("episode")));
        expect(rows.account_settings.some(r => r.key === "drive_order")).toBe(seen.has("drive") && seen.has("setting"));
        if (restart) adapter = await open();
        applied.mockClear();
        await adapter.applyRemoteBatch({ records: [], checkpoint, blobs: [], workspaceConflicts: [] });
        expect(applied).not.toHaveBeenCalled();
      }
    } finally { applied.mockRestore(); repo.close(); }
  }), { numRuns: 30, examples: [[[records[4], records[3], records[2], records[0], records[5], records[1]], false]] });
});

it("defers files only on managed viewers", async () => {
  const repo = new SqliteWorkflowRepository(new Database(":memory:"));
  try {
    for (const role of ["host", "standby", "viewer", undefined] as const) {
      const adapter = new RepositorySyncAdapter(repo, DEFAULT_ACCOUNT_ID, "local", role ? { managed: { role, now: Date.now } } : {});
      expect(await adapter.deferBlob("0".repeat(64))).toBe(role === "viewer");
    }
  } finally { repo.close(); }
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([false, true])("R1 F8 publishes a promoted host only after its last subtitle is on disk (fail and restart %s)", async restart => {
  const t = await managedFixture();
  const blocked = barrier(), release = barrier();
  try {
    const { session: { keys, slot } } = await t.f.cinema();
    for (let i = 1; i <= 5; i++) {
      const bytes = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n字幕 " + i + "\n");
      const sha256 = await sha256Hex(bytes);
      const id = await deriveBlobId(keys.kId, sha256);
      t.f.blobs.set(id, new Uint8Array(await sealSyncBlob(keys, id, bytes)).buffer);
      const record = await cinemaRecord(keys, "subtitle", { logicalKey: `tv:${i}:s1:S01E01:${sha256}`,
        deviceId: slot, hlc: advanceHlcLocal(null, t.f.clock.now + i, slot), deleted: false, payload: {
          sha256, tmdb_id: i, media_type: "tv", season_number: 1, episode_code: "S01E01", file_name: "test.srt",
          ext: "srt", codec: "srt", language: "zh", title: "中文", is_forced: false, is_hearing_impaired: false,
          size_bytes: bytes.length, source: "upload", source_ref: null, created_at: new Date(t.f.clock.now).toISOString(),
        } });
      expect(t.f.box.cas(record).ok).toBe(true);
    }
    const next = t.device();
    await next.joinCinema();
    const list = await next.repo.listAllLocalSubtitles!(next.profile);
    expect(list).toHaveLength(5);
    const rootDir = resolveLocalSubtitlesRootDir({ NODE_ENV: process.env.NODE_ENV, MEDIA_TRACK_DATA_DIR: next.s.directory! });
    const files = async () => Promise.all(list.map(async file => {
      const bytes = await readLocalSubtitleFile({ rootDir, storageKey: file.storageKey });
      return !!bytes && await sha256Hex(bytes) === file.sha256;
    }));
    expect(await files()).toEqual(Array(5).fill(false));
    let fetched = 0, switches = 0;
    let negotiated = false;
    const publications: boolean[][] = [];
    t.transport.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const header = new Headers(init?.headers).get("X-Mediary-Switch-Prepare");
      if (path === "/v2/host/switch") {
        switches++;
        negotiated = header === "1";
      } else expect(header).toBeNull();
      if (path.startsWith("/v2/blobs/") && init?.method === "GET" && ++fetched === 5) {
        blocked.resolve();
        await release.promise;
        if (restart) return Response.json({ error: "unavailable" }, { status: 503 });
      }
      if (path === "/v2/cinema/ready") publications.push(await files());
      const response = await t.f.transport(url, init);
      // This portable fixture predates the optional switch header. Replay
      // the new Worker's negotiated grant on both switch and reattachment.
      if (negotiated && !publications.length && response.ok && ["/v2/host/switch", "/v2/devices/refresh"].includes(path)) {
        return Response.json({ ...await response.json(), ready: false });
      }
      return response;
    });
    const promote = next.promote();
    await Promise.race([blocked.promise, promote.then(() => { throw new Error("Skipped subtitle hydration"); })]);
    try {
      expect(negotiated).toBe(true);
      expect(publications).toEqual([]);
      expect((await files()).filter(Boolean)).toHaveLength(4);
      expect(await next.s.summary()).toMatchObject({ phase: "preparing", mayRunCinemaJobs: false });
      expect(await next.s.maySchedule()).toBe(false);
    } catch (error) {
      release.resolve();
      await promote.catch(() => {});
      throw error;
    }
    release.resolve();
    if (restart) {
      await expect(promote).rejects.toMatchObject({ status: 503 });
      expect(publications).toEqual([]);
      expect(await next.s.gate()).toBe(false);
      await next.s.close();
      const reopened = next.open();
      expect((await reopened.summary()).phase).toBe("preparing");
      await expect(reopened.action({ op: "start", driveModes: {} })).rejects.toMatchObject({ code: "already_joined" });
      expect(await reopened.action({ op: "sync" })).toMatchObject({ phase: "mounted", mayRunCinemaJobs: true });
    } else expect(await promote).toMatchObject({ phase: "mounted", mayRunCinemaJobs: true });
    expect(switches).toBe(1);
    expect(publications).toEqual([Array(5).fill(true)]);
  } finally { release.resolve(); await t.close(); }
});

it.each(["merge", "cloud-only"] as const)("R1.02 previews the unseated NAS and confirms %s using the reviewed library and drive policy", async choice => {
  const t = await managedFixture();
  try {
    const host = t.device(), nas = t.device("nas");
    await host.start();
    const local = { accountId: nas.profile, id: "nas-test", provider: "pan115", providerUid: "local",
      createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=local; SEID=nas-fixture" } };
    await nas.local.upsertConnectedStorage(local);
    await nas.login();
    let revision = 2;
    const driveModes = { "nas-test": "local_override" as const };
    const read = () => nas.s.action({ op: "preview", driveModes });
    // An older Worker cannot offer a reviewed takeover. Do not claim a viewing seat.
    await expect(read()).rejects.toMatchObject({ code: "host_preview_unavailable" });
    expect(t.f.devices.size).toBe(1);
    const sent: number[] = [];
    t.transport.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (String(url).endsWith("/v2/host/switch")) sent.push(JSON.parse(String(init?.body)).expectedLibraryRevision);
      const response = await t.f.transport(url, init);
      if (String(url).endsWith("/v2/devices") && headers.has("Authorization") && headers.get("X-Mediary-Host-Preview") === "1") {
        return Response.json({ ...await response.json(), libraryPreview: { titles: 0, revision } });
      }
      return response;
    });
    const snapshot = await read();
    expect(snapshot.hostPreview).toMatchObject({ local: 0, remote: 0, drives: 1 });
    expect(t.f.routes).not.toContain("POST /v2/devices/join");
    expect(t.f.devices.size).toBe(1);
    expect(nas.s.partitionId).toBeUndefined();
    t.f.advance();
    await nas.s.action({ op: "challenge", purpose: "switch_host" });
    const take = (version: string) => nas.s.action({ op: "switch", mode: "takeover", code: t.code(), confirm: true,
      hostImport: { choice, revision: version, driveModes: choice === "merge" ? driveModes : {} } });
    revision++;
    await expect(take(snapshot.hostPreview!.revision)).rejects.toMatchObject({ code: "preview_changed" });
    const old = await read();
    await nas.local.upsertConnectedStorage({ ...local, label: "changed" });
    await expect(take(old.hostPreview!.revision)).rejects.toMatchObject({ code: "preview_changed" });
    expect(sent).toHaveLength(0);
    expect((await host.s.summary()).role).toBe("host");
    const reviewed = await read();
    expect(await take(reviewed.hostPreview!.revision)).toMatchObject({ phase: "mounted", role: "host" });
    expect(sent).toEqual([revision]);
    expect([...t.f.devices.values()].filter(d => d.role === "host")).toHaveLength(1);
    expect(await host.s.gate()).toBe(false);
    expect(await nas.local.findConnectedStorageByUid("pan115", "local")).toMatchObject({ label: "changed" });
    expect((await nas.repo.listConnectedStorages(nas.profile)).length).toBe(choice === "merge" ? 1 : 0);
    if (choice === "merge") {
      expect((await nas.s.accountView()).drives).toMatchObject([{ provider: "pan115", mode: "local_override" }]);
    }
  } finally { await t.close(); }
});

it("R1.02 isolates a standalone drive and blocks all stale requests after a desktop changes cinema", async () => {
  const t = await managedFixture();
  try {
    const host = t.device("nas"), viewer = t.device();
    await host.start();
    await viewer.local.upsertConnectedStorage({ accountId: viewer.profile, id: "private", provider: "pan115",
      providerUid: "private", createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=private" } });
    await viewer.login();
    const before = await viewer.s.accountView();
    expect(before.drives).toEqual([]);
    const joined = await viewer.s.action({ op: "join-viewer" }, before.scope);
    expect(joined.role).toBe("viewer");
    expect(await viewer.repo.findConnectedStorageByUid("pan115", "private")).toBeNull();
    expect(viewer.s.lastCycle?.pushed).toBe(0);
    await viewer.s.action({ op: "leave" }, joined.scope);
    expect(await viewer.repo.findConnectedStorageByUid("pan115", "private")).not.toBeNull();
    const routes = t.f.routes.length;
    await expect(viewer.s.action({ op: "sync" }, joined.scope)).rejects.toMatchObject({ code: "partition_changed" });
    expect(t.f.routes).toHaveLength(routes);
  } finally { await t.close(); }
});

it("R1.05 polls only the joining scope every 350 ms, rejects regression and aborts a late page", async () => {
  vi.useFakeTimers();
  const progress = vi.fn();
  const sample = (pulled: number, hasMore = true) => Response.json({ ok: true, status: { syncProgress: { pulled, hasMore } } });
  let resolve!: (value: Response) => void;
  const late = new Promise<Response>(done => { resolve = done; });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sample(500)).mockResolvedValueOnce(sample(250))
    .mockResolvedValueOnce(sample(999, false)).mockResolvedValueOnce(sample(999, true)).mockReturnValue(late);
  vi.stubGlobal("fetch", fetch);
  const stop = watchJoinProgress("scope-a", progress);
  try {
    await vi.advanceTimersByTimeAsync(349);
    expect(progress.mock.calls).toEqual([[{ pulled: 500, hasMore: true }]]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/status", expect.objectContaining({
      cache: "no-store", credentials: "same-origin", headers: { "X-Mediary-Join-View": "scope-a" },
    }));
    await vi.advanceTimersByTimeAsync(1051);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(progress.mock.calls).toEqual([[{ pulled: 500, hasMore: true }], [{ pulled: 999, hasMore: false }]]);
    stop();
    expect(fetch.mock.calls.at(-1)![1]!.signal!.aborted).toBe(true);
    resolve(sample(1200));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(progress).toHaveBeenCalledTimes(2);
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it("R1.05 stops on a changed scope and never publishes another partition's progress", async () => {
  vi.useFakeTimers();
  const published = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ok: false }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const stop = watchJoinProgress("scope-b", published);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(published).not.toHaveBeenCalled();
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

const providers = ["pan115", "quark", "uc", "guangya", "pan123", "tianyi", "pikpak"] as const;
function credentials(provider: string, who: "shared" | "private") {
  const meta = { credentialEpoch: who === "private" ? 100 : 1 };
  if (provider === "pan123") return { token: who, meta };
  if (provider === "pikpak") return {
    accessToken: `header.${Buffer.from(JSON.stringify({ sub: "account" })).toString("base64url")}.${who}`,
    refreshToken: who + "-refresh", meta,
  };
  if (provider === "guangya" || provider === "tianyi") return { accessToken: who, refreshToken: who + "-refresh", meta };
  return { cookie: "UID=account; __uid=account; SEID=" + who + "; __kps=" + who, meta };
}

it.each(["offline", "refresh-401", "control-401", "pull-503", "pull-401", "upgrade", "expired-pass"] as const)(
  "R1.08 %s cannot commit sharing or discard the independent login for any of seven drives", async fault => {
    const t = await managedFixture();
    try {
      const host = t.device("nas"), viewer = t.device();
      for (const provider of providers) {
        await host.local.upsertConnectedStorage({ id: provider, accountId: host.profile, provider, providerUid: "account",
          payload: credentials(provider, "shared"), createdAt: new Date(t.f.clock.now).toISOString() });
      }
      await host.start();
      await viewer.joinCinema();
      const drives = await viewer.repo.listConnectedStorages(viewer.profile);
      expect(drives.map(d => d.provider).sort()).toEqual([...providers].sort());
      for (const drive of drives) {
        await viewer.s.action({ op: "drive", storageId: drive.id, mode: "local_override" });
        await viewer.s.registerLogin({ ...drive, payload: credentials(drive.provider, "private") });
      }
      const routes = { "refresh-401": "/v2/devices/refresh", "control-401": "/v2/me", "pull-401": "/v2/changes",
        "pull-503": "/v2/changes", upgrade: "/v2/devices/refresh", offline: "", "expired-pass": "" };
      const status = fault === "pull-503" ? 503 : fault === "upgrade" ? 426 : 401;
      let fail = false, hits = 0;
      t.transport.mockImplementation(async (url, init) => {
        if (fail && new URL(String(url)).pathname === routes[fault]) {
          hits++;
          return Response.json({ error: status === 401 ? "unauthorized" : "unavailable" }, { status });
        }
        return t.f.transport(url, init);
      });
      for (const drive of drives) {
        const pass = t.f.state.passEnd;
        viewer.faults.offline = fault === "offline";
        if (fault === "expired-pass") t.f.refund();
        fail = true;
        const outcome = await viewer.s.action({ op: "drive", storageId: drive.id, mode: "synced" })
          .then(() => "applied", (error: { code?: string; status?: number }) => error.status === 401 ? "denied" : error.code);
        expect(["denied", "sync_unavailable", "client_upgrade_required", "offline"]).toContain(outcome);
        fail = false;
        viewer.faults.offline = false;
        t.f.state.passEnd = pass;
        await viewer.s.action({ op: "sync" });
        if (!(await viewer.s.summary()).mayRequestOwnDeletion) await viewer.login();
        expect((await viewer.s.accountView()).drives.every(d => d.mode === "local_override")).toBe(true);
        expect((await viewer.repo.findConnectedStorageByUid(drive.provider, "account"))?.payload)
          .toMatchObject(credentials(drive.provider, "private"));
      }
      if (routes[fault]) expect(hits).toBe(providers.length);
      for (const drive of drives) {
        const reply = await viewer.s.action({ op: "drive", storageId: drive.id, mode: "synced" });
        expect((await viewer.s.accountView(reply)).drives.find(d => d.storageId === drive.id)?.mode).toBe("synced");
        expect(JSON.stringify((await viewer.repo.findConnectedStorageByUid(drive.provider, "account"))?.payload)).toContain("shared");
        expect(JSON.stringify((await viewer.local.findConnectedStorageByUid(drive.provider, "account"))?.payload)).toContain("private");
      }
      await host.s.action({ op: "sync" });
      for (const drive of await host.repo.listConnectedStorages(host.profile)) {
        expect(JSON.stringify(drive.payload)).toContain("shared");
        expect(JSON.stringify(drive.payload)).not.toContain("private");
      }
    } finally { await t.close(); }
  }, 30_000);

it("R1.08 keeps policy, payload and drive state private while a group pull is pending and after an interrupted page", async () => {
  const t = await managedFixture();
  try {
    const host = t.device("nas"), viewer = t.device();
    await host.local.upsertConnectedStorage({ id: "source", accountId: host.profile, provider: "pan115", providerUid: "account",
      payload: credentials("pan115", "shared"), createdAt: new Date(t.f.clock.now).toISOString() });
    await host.start();
    await viewer.joinCinema();
    const drive = (await viewer.repo.listConnectedStorages(viewer.profile))[0]!;
    await viewer.s.action({ op: "drive", storageId: drive.id, mode: "local_override" });
    await viewer.s.registerLogin({ ...drive, payload: credentials("pan115", "private") });
    const work = await viewer.s.currentRepository();
    const snapshot = async () => ({
      modes: await work.getAccountSetting(viewer.profile, DRIVE_MODES_KEY),
      payload: (await work.findConnectedStorageByUid("pan115", "account"))?.payload,
      states: (await work.listSyncStateRecords!(viewer.profile)).filter(d => d.coll === "drive" || d.coll === "origin"),
    });
    const original = await snapshot();
    let unblock!: () => void, pulled!: () => void;
    const blocker = new Promise<void>(resolve => { unblock = resolve; });
    const started = new Promise<void>(resolve => { pulled = resolve; });
    let pages = 0;
    t.transport.mockImplementation(async (url, init) => {
      if (!String(url).includes("/v2/changes?")) return t.f.transport(url, init);
      if (++pages === 1) {
        const page = await (await t.f.transport(url, init)).json();
        return Response.json({ ...page, hasMore: true });
      }
      pulled();
      await blocker;
      throw new TypeError("disconnected");
    });
    const pending = viewer.s.action({ op: "drive", storageId: drive.id, mode: "synced" })
      .then(() => "applied", (e: { code: string }) => e.code);
    await Promise.race([started, pending]);
    const during = await snapshot();
    unblock();
    const result = await pending;
    expect(pages).toBe(2);
    expect(during).toEqual(original);
    expect(result).toBe("sync_unavailable");
    expect(await snapshot()).toEqual(original);
  } finally { await t.close(); }
});

it.each(providers)(
  "R1.08 %s switching back to shared on a promoted host never publishes the separate login", async provider => {
    const t = await managedFixture();
    try {
      const host = t.device(), viewer = t.device();
      await host.local.upsertConnectedStorage({ id: "origin", accountId: host.profile, provider, providerUid: "account",
        payload: credentials(provider, "shared"), createdAt: new Date(t.f.clock.now).toISOString() });
      await host.start({ origin: "synced" });
      await viewer.joinCinema();
      const drive = (await viewer.repo.listConnectedStorages(viewer.profile))[0]!;
      expect(JSON.stringify(drive.payload)).toContain("shared");
      const set = async (mode: "local_override" | "synced") =>
        viewer.s.accountView(await viewer.s.action({ op: "drive", storageId: drive.id, mode }));
      expect((await set("local_override")).drives[0]?.mode).toBe("local_override");
      await viewer.s.registerLogin({ ...drive, payload: credentials(provider, "private") });
      await viewer.s.action({ op: "sync" });
      await host.s.action({ op: "sync" });
      expect(JSON.stringify((await host.repo.listConnectedStorages(host.profile))[0]?.payload)).toContain("shared");
      await viewer.promote();
      await expect(set("synced")).rejects.toMatchObject({ status: 401, code: "email_required" });
      await viewer.login();
      expect((await set("synced")).drives[0]?.mode).toBe("synced");
      await viewer.s.action({ op: "sync" });
      const another = t.device();
      await another.joinCinema();
      for (const peer of [another, viewer]) {
        const active = (await peer.repo.listConnectedStorages(peer.profile))[0]!;
        expect(JSON.stringify(active.payload), peer === another ? "new device" : "promoted host").toContain("shared");
        expect(JSON.stringify(active.payload)).not.toContain("private");
      }
      expect(JSON.stringify((await viewer.local.listConnectedStorages(viewer.profile))[0]!.payload)).toContain("private");
    } finally { await t.close(); }
  });

it.each([false, true])("R1.08 preserves the only login when the host first shares a new drive (metadata synced %s)", async published => {
  const t = await managedFixture();
  try {
    const host = t.device(), viewer = t.device();
    await host.start();
    await host.s.registerLogin({ id: "new", accountId: host.profile, provider: "pan115", providerUid: "new",
      payload: { cookie: "UID=new; SEID=first-login" }, createdAt: new Date(t.f.clock.now).toISOString() });
    if (published) await host.s.action({ op: "sync" });
    const stored = (await host.s.accountView()).drives[0]!;
    expect(stored.mode).toBe("local_override");
    await host.s.action({ op: "drive", mode: "synced", storageId: stored.storageId });
    await viewer.joinCinema();
    for (const repo of [host.local, host.repo, viewer.repo]) {
      expect((await repo.findConnectedStorageByUid("pan115", "new"))?.payload).toMatchObject({ cookie: "UID=new; SEID=first-login" });
    }
  } finally { await t.close(); }
});

it.each(["offline", "denied-push"] as const)(
  "R1.08 %s keeps first-share local and supports a direct retry with a single confirmed cloud version", async fault => {
    const t = await managedFixture();
    try {
      const host = t.device("nas"), viewer = t.device();
      await host.start();
      await host.s.registerLogin({ id: "new", accountId: host.profile, provider: "pan115", providerUid: "account",
        payload: credentials("pan115", "private"), createdAt: new Date(t.f.clock.now).toISOString() });
      const drive = (await host.s.accountView()).drives[0]!;
      const share = () => host.s.action({ op: "drive", storageId: drive.storageId, mode: "synced" });
      host.faults.offline = fault === "offline";
      let interrupt = true;
      t.transport.mockImplementation(async (url, init) => {
        if (interrupt && String(url).endsWith("/v2/records:batch")) {
          return Response.json({ error: "forbidden" }, { status: 403 });
        }
        return t.f.transport(url, init);
      });
      await expect(share()).rejects.toMatchObject({ status: fault === "denied-push" ? 403 : 503 });
      expect((await host.s.accountView()).drives[0]?.mode).toBe("local_override");
      expect((await host.s.accountView()).drives[0]?.sharePending).not.toBe(true);
      expect((await host.repo.listConnectedStorages(host.profile))[0]?.payload).toMatchObject(credentials("pan115", "private"));
      interrupt = false;
      host.faults.offline = false;
      expect((await host.s.accountView(await share())).drives[0]?.mode).toBe("synced");
      await host.s.action({ op: "sync" });
      expect([...t.f.box.records.values()].filter(r => r.coll === "drive").map(r => r.rev)).toEqual([1]);
      await viewer.joinCinema();
      expect((await viewer.repo.listConnectedStorages(viewer.profile))[0]?.payload).toMatchObject(credentials("pan115", "private"));
    } finally { await t.close(); }
  });

it.each(["lost-reply", "local-cas", "offline-after-commit", "offline-before-commit", "offline-after-cas"] as const)(
  "R1 F4 reconciles first share after %s without a second credential upload", async fault => {
    const t = await managedFixture();
    try {
      const host = t.device("nas"), viewer = t.device(), third = t.device();
      await host.start();
      await viewer.joinCinema();
      const payload = credentials("pan115", "private");
      await host.s.registerLogin({ id: "new", accountId: host.profile, provider: "pan115", providerUid: "account",
        payload, createdAt: new Date(t.f.clock.now).toISOString() });
      const db = await host.s.currentRepository();
      const drive = (await host.s.accountView()).drives[0]!;
      const before = (await host.s.summary()).detailsRevision;
      const published = fault !== "offline-before-commit";
      const interrupted = fault.startsWith("offline");
      let attempts = 0, reads = 0, markedBeforeWrite = false;
      t.transport.mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (attempts && path === "/v2/changes") reads++;
        if (path !== "/v2/records:batch") return t.f.transport(url, init);
        const items = JSON.parse(String(init?.body)).items;
        if (!items.some((item: { coll: string }) => item.coll === "drive")) return t.f.transport(url, init);
        attempts++;
        if (attempts > 1) return t.f.transport(url, init);
        markedBeforeWrite = (await host.s.accountView()).drives[0]?.sharePending === true;
        if (interrupted) host.faults.offline = true;
        if (!published) throw new Error("disconnected before write");
        const response = await t.f.transport(url, init);
        if (fault.endsWith("cas")) {
          // A real competing local change invalidates the SQL projection CAS.
          await db.setAccountSetting(host.profile, "preferred_language", "zh");
          return response;
        }
        throw new Error("lost receipt after commit");
      });
      const action = host.s.action({ op: "drive", mode: "synced", storageId: drive.storageId });
      const outcome = await action.then(() => "confirmed", (e: { code: string }) => e.code);
      const first = (await host.s.accountView()).drives[0]!;
      // Read the independent device and host before any user retry, sync or reconnect.
      await third.joinCinema();
      const remote = await third.repo.findConnectedStorageByUid("pan115", "account");
      if (published) expect(remote?.payload).toMatchObject(payload);
      else expect(remote).toBeNull();
      expect(first.sharePending || first.mode === "synced").toBe(true);
      expect(markedBeforeWrite).toBe(true);
      expect((await host.s.summary()).detailsRevision).not.toBe(before);
      expect(attempts).toBe(1);
      let service = host.s;
      if (interrupted) {
        expect(outcome).toBe("share_pending");
        expect(first.sharePending).toBe(true);
        await host.s.close();
        service = host.open();
        expect((await service.accountView()).drives[0]?.sharePending).toBe(true);
        host.faults.offline = false;
        if (fault === "offline-after-cas") await service.action({ op: "drive", mode: "synced", storageId: drive.storageId });
        else await service.action({ op: published ? "sync" : "check" });
      } else {
        expect(outcome).toBe("confirmed");
        expect(first.mode).toBe("synced");
        expect(reads).toBeGreaterThan(0);
      }
      const recovered = (await service.accountView()).drives[0]!;
      expect(recovered.mode).toBe(published ? "synced" : "local_override");
      expect(recovered.sharePending).not.toBe(true);
      if (fault.endsWith("cas")) expect(await service.repository.getAccountSetting(host.profile, "preferred_language")).toBe("zh");
      expect((await service.repository.findConnectedStorageByUid("pan115", "account"))?.payload).toMatchObject(payload);
      expect((await host.local.findConnectedStorageByUid("pan115", "account"))?.payload).toMatchObject(payload);
      await viewer.s.action({ op: "sync" });
      const adopted = await viewer.repo.findConnectedStorageByUid("pan115", "account");
      if (published) {
        expect(attempts).toBe(1);
        expect(adopted?.payload).toMatchObject(payload);
      } else expect(JSON.stringify(adopted?.payload)).not.toContain("private");
    } finally { await t.close(); }
  });

it("R1.08 a peer's metadata-only drive cannot be populated by the promoted machine's private login", async () => {
  const t = await managedFixture();
  try {
    const host = t.device(), viewer = t.device();
    await host.local.upsertConnectedStorage({ id: "source", accountId: host.profile, provider: "pan115", providerUid: "account",
      payload: credentials("pan115", "shared"), createdAt: new Date(t.f.clock.now).toISOString() });
    await host.start({ source: "local_override" });
    await viewer.joinCinema();
    const drive = (await viewer.repo.listConnectedStorages(viewer.profile))[0]!;
    await viewer.s.action({ op: "drive", storageId: drive.id, mode: "local_override" });
    await viewer.s.registerLogin({ ...drive, payload: credentials("pan115", "private") });
    await viewer.promote();
    await viewer.login();
    const before = t.f.box.nextSeq;
    await expect(viewer.s.action({ op: "drive", storageId: drive.id, mode: "synced" }))
      .rejects.toMatchObject({ code: "drive_not_shared" });
    expect(t.f.box.nextSeq).toBe(before);
    expect((await viewer.s.accountView()).drives[0]?.mode).toBe("local_override");
    expect((await viewer.repo.listConnectedStorages(viewer.profile))[0]?.payload).toMatchObject(credentials("pan115", "private"));
  } finally { await t.close(); }
});

it("R1.04 updates a reapproved and cleared TV name in a four-seat ordinary sync with no extra roster read", async () => {
  const t = await managedFixture();
  try {
    const host = t.device("nas");
    await host.start();
    const viewers = [t.device(), t.device(), t.device()];
    for (const viewer of viewers) await viewer.joinCinema();
    const tv = await viewers[1]!.slot();
    let displayName: string | null | undefined = "客厅电视";
    const calls: [string, string | null][] = [];
    t.transport.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const names = new Headers(init?.headers).get("X-Mediary-Device-Names");
      calls.push([path, names]);
      const response = await t.f.transport(url, init);
      if (!response.ok || (path !== "/v2/devices" && path !== "/v2/changes")) return response;
      const data = await response.json();
      const devices = data.devices.map((d: { slot: string }) => d.slot !== tv ? d : {
        ...d, ...(path === "/v2/devices" && { kind: "tv" }),
        ...(names === "1" && displayName !== undefined && { displayName }),
      });
      return Response.json({ ...data, devices: devices.reverse() });
    });
    const initial = await host.s.action({ op: "sync" });
    expect(initial.devices).toHaveLength(4);
    expect(initial.devices!.find(d => d.slot === tv)?.displayName).toBe("客厅电视");
    const slots = initial.devices!.map(d => d.slot).sort();
    expect(calls).toContainEqual(["/v2/devices", "1"]);
    calls.length = 0;
    displayName = "书房电视";
    const renamed = await host.s.action({ op: "sync" });
    expect(renamed.devices!.map(d => d.slot).sort()).toEqual(slots);
    expect(renamed.devices!.find(d => d.slot === tv)?.displayName).toBe("书房电视");
    expect(deviceSummary(renamed).roster.find(d => d.kind === "tv")?.label).toBe("书房电视");
    expect(renamed.detailsRevision).not.toBe(initial.detailsRevision);
    displayName = undefined; // A pre-extension server cannot withdraw a name.
    const legacy = await host.s.action({ op: "sync" });
    expect(legacy.detailsRevision).toBe(renamed.detailsRevision);
    displayName = null;
    const cleared = await host.s.action({ op: "sync" });
    expect(cleared.devices!.find(d => d.slot === tv)).not.toHaveProperty("displayName");
    expect(deviceSummary(cleared).roster.find(d => d.kind === "tv")?.label).toMatch(/^电视 · /);
    expect(cleared.detailsRevision).not.toBe(renamed.detailsRevision);
    await host.s.playbackPermit(true);
    expect(calls).toContainEqual(["/v2/changes", "1"]);
    expect(calls).toContainEqual(["/v2/status", "1"]);
    expect(calls.filter(([p]) => p === "/v2/devices")).toHaveLength(0);
    expect(calls.filter(([, header]) => header).every(([p]) => ["/v2/changes", "/v2/status"].includes(p))).toBe(true);
  } finally { await t.close(); }
});

it.each([0, 3_000])("R1 F5 deducts full-roster lookup latency and honors a fresher worker clock (+%ims)", async skew => {
  const t = await managedFixture();
  try {
    const host = t.device("nas");
    await host.start();
    for (let i = 0; i < 4; ++i) await t.device().joinCinema();
    const serverTime = t.f.clock.now;
    const devices = [...t.f.devices.values()].map(({ slot, role, kind, createdAt, lastSeenAt }) =>
      ({ slot, role, kind, createdAt, lastSeenAt, replaceable: role !== "host" }));
    expect(devices).toHaveLength(5);
    host.faults.offset = -3600_000;
    t.transport.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v2/tv-pairings/preview") return Response.json({
        pairId: "p".repeat(43), deviceName: "客厅电视", checkDigits: "0042", reviewTag: "b".repeat(64),
        serverTime, expiresAt: serverTime + 2_000, devices, existingSlot: null, maxDevices: 5,
      });
      const response = await t.f.transport(url, init);
      if (path !== "/v2/devices") return response;
      const roster = await response.json();
      t.f.advance(2_100);
      return Response.json({ ...roster, serverTime: serverTime + skew });
    });
    const { tvPreview } = await host.s.action({ op: "tv-preview", userCode: "BCDFGHJK" });
    expect(tvPreview?.serverTime).toBe(serverTime + Math.max(2_100, skew));
    expect(tvPreview!.expiresAt).toBeLessThanOrEqual(tvPreview!.serverTime);
  } finally { await t.close(); }
});

it("R1.07 rotates account details for a real new seat and sharing edit, never for an empty sync or patrol renewal", async () => {
  const t = await managedFixture();
  try {
    const host = t.device(), other = t.device();
    await host.local.upsertConnectedStorage({ id: "source", accountId: host.profile, provider: "pan115",
      providerUid: "host", payload: { cookie: "UID=host; SEID=shared" }, createdAt: new Date(t.f.clock.now).toISOString() });
    await host.start();
    await host.s.action({ op: "sync" });
    const first = await host.s.accountView();
    for (let i = 0; i < 12; i++) {
      t.f.advance(15_000);
      const latest = await host.s.action({ op: "sync" });
      expect(latest.revision).toBeGreaterThan(first.revision);
      expect(latest.detailsRevision).toBe(first.detailsRevision);
    }
    await other.joinCinema();
    const joined = await host.s.action({ op: "sync" });
    expect(joined.detailsRevision).not.toBe(first.detailsRevision);
    const changed = await host.s.action({ op: "drive", storageId: first.drives[0]!.storageId, mode: "local_override" });
    expect(changed.detailsRevision).not.toBe(joined.detailsRevision);
  } finally { await t.close(); }
});

it.each(["wipe_cinema", "delete_account"] as const)("R1.08 a cancelled %s proof grants neither destructive operation", async purpose => {
  const t = await managedFixture();
  try {
    const host = t.device();
    await host.start();
    const proof = await host.proof(purpose);
    const before = t.f.routes.length;
    await host.s.action({ op: "discard-intent", proof });
    for (const op of ["wipe", "delete-account"] as const) {
      await expect(host.s.action({ op, confirm: true, proof })).rejects.toMatchObject({ code: "challenge_required" });
    }
    expect(t.f.routes).toHaveLength(before);
    const fresh = await host.proof(purpose);
    expect(fresh).not.toBe(proof);
    const wrong = purpose === "wipe_cinema" ? "delete-account" : "wipe";
    const calls = t.f.routes.length;
    await expect(host.s.action({ op: wrong, confirm: true, proof: fresh })).rejects.toThrow();
    expect(t.f.routes).toHaveLength(calls);
    expect(t.f.devices.size).toBe(1);
    expect(t.f.state.wiping).toBe(false);
  } finally { await t.close(); }
});

it("R1.09 keeps a progress edit pending on a 507 and publishes it only after capacity returns", async () => {
  const t = await managedFixture();
  try {
    const host = t.device(), viewer = t.device();
    await host.start();
    await viewer.joinCinema();
    const repo = await host.s.currentRepository();
    const progress = { accountId: host.profile, mediaType: "tv" as const, tmdbId: 222, seasonNumber: 1, episodeNumber: 2,
      positionTicks: 20000, durationTicks: 30000, played: false, playCount: 0, lastPlayedAt: new Date(t.f.clock.now).toISOString() };
    await repo.upsertPlaybackProgress!(progress);
    t.transport.mockImplementation(async (url, init) => String(url).endsWith("/v2/records:batch")
      ? new Response(null, { status: 507, headers: { "X-Mediary-Sync-Error": "mailbox_full" } })
      : t.f.transport(url, init));
    await expect(host.s.action({ op: "sync" })).rejects.toMatchObject({ status: 507, code: "mailbox_full" });
    expect(syncError("mailbox_full")).toContain("已保留");
    expect(syncError("mailbox_full")).not.toMatch(/50,000|64 MiB|512 MiB/);
    expect(await repo.listPlaybackProgress!(host.profile)).toMatchObject([progress]);
    const row = async () => (await repo.listSyncStateRecords!(host.profile)).find(r => r.coll === "progress")!;
    const pending = await row();
    expect(pending.pushedHash).not.toBe(pending.localHash);
    t.transport.mockImplementation((url, init) => t.f.transport(url, init));
    await viewer.s.action({ op: "sync" });
    expect(await viewer.repo.listPlaybackProgress!(viewer.profile)).toHaveLength(0);
    await host.s.action({ op: "sync" });
    const pushed = await row();
    expect(pushed.pushedHash).toBe(pushed.localHash);
    await viewer.s.action({ op: "sync" });
    expect(await viewer.repo.listPlaybackProgress!(viewer.profile)).toMatchObject([progress]);
  } finally { await t.close(); }
});

it("R1.02 preserves cloud-only portable local_override entries across host takeover choices and recovery", async () => {
  for (const choice of ["merge", "cloud-only"] as const) {
    const t = await managedFixture();
    try {
      const host = t.device(), nas = t.device("nas");
      await host.local.upsertConnectedStorage({ accountId: host.profile, id: "cloud-q", provider: "quark", providerUid: "cloud-u",
        createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=cloud; __pus=shared-quark" } });
      await host.start({ "cloud-q": "synced" });
      await nas.local.upsertConnectedStorage({ accountId: nas.profile, id: "nas-local", provider: "pan115", providerUid: "local-u",
        createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=local; SEID=nas-fixture" } });
      await nas.local.setAccountSetting(nas.profile, "sync:v1:drive_modes", JSON.stringify({
        "quark:cloud-u": "local_override",
        "115:local-u": "local_override",
      }));
      await nas.login();
      t.transport.mockImplementation(async (url, init) => {
        const headers = new Headers(init?.headers);
        const response = await t.f.transport(url, init);
        if (String(url).endsWith("/v2/devices") && headers.has("Authorization") && headers.get("X-Mediary-Host-Preview") === "1") {
          return Response.json({ ...await response.json(), libraryPreview: { titles: 0, revision: 1 } });
        }
        return response;
      });
      const preview = await nas.s.action({ op: "preview", driveModes: { "nas-local": "synced" } });
      t.f.advance();
      await nas.s.action({ op: "challenge", purpose: "switch_host" });
      await nas.s.action({ op: "switch", mode: "takeover", code: t.code(), confirm: true,
        hostImport: { choice, revision: preview.hostPreview!.revision, driveModes: choice === "merge" ? { "nas-local": "synced" } : {} } });
      const modes = JSON.parse((await nas.repo.getAccountSetting(nas.profile, "sync:v1:drive_modes")) ?? "{}");
      expect(modes["quark:cloud-u"]).toBe("local_override");
      if (choice === "merge") expect(modes["115:local-u"]).toBe("synced");
      else expect(modes["115:local-u"]).toBe("local_override");
      const quark = await nas.repo.findConnectedStorageByUid("quark", "cloud-u");
      expect(quark ? JSON.stringify(quark.payload) : "").not.toContain("shared-quark");
    } finally { await t.close(); }
  }
});

it("R1.02 recovery skips standalone snapshot revalidation after importLocal already committed", async () => {
  const t = await managedFixture();
  try {
    const host = t.device(), nas = t.device("nas");
    await host.start();
    await nas.local.upsertConnectedStorage({ accountId: nas.profile, id: "nas-local", provider: "pan115", providerUid: "local-u",
      createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=local; SEID=nas-fixture" } });
    await nas.login();
    t.transport.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      const response = await t.f.transport(url, init);
      if (String(url).endsWith("/v2/devices") && headers.has("Authorization") && headers.get("X-Mediary-Host-Preview") === "1") {
        return Response.json({ ...await response.json(), libraryPreview: { titles: 0, revision: 1 } });
      }
      return response;
    });
    const preview = await nas.s.action({ op: "preview", driveModes: { "nas-local": "local_override" } });
    t.f.advance();
    await nas.s.action({ op: "challenge", purpose: "switch_host" });
    await nas.s.action({ op: "switch", mode: "takeover", code: t.code(), confirm: true,
      hostImport: { choice: "merge", revision: preview.hostPreview!.revision, driveModes: { "nas-local": "local_override" } } });
    // Confirm config.imported was durably written, then simulate stopping before pendingMerge was cleared.
    const config = JSON.parse((await nas.repo.getAccountSetting(nas.profile, "sync:v1:local_config")) ?? "{}");
    expect(config.imported).toBeTruthy();
    const internal = nas.s as unknown as {
      disk: { phase: string };
      auth?: { pendingMerge?: { localHash: string; driveModes: Record<string, string> } };
    };
    internal.disk.phase = "preparing";
    internal.auth!.pendingMerge = { localHash: "0".repeat(64), driveModes: { "nas-local": "local_override" } };
    await nas.local.upsertConnectedStorage({ accountId: nas.profile, id: "nas-new", provider: "quark", providerUid: "new-u",
      createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=new" } });
    const recovered = await nas.s.action({ op: "sync" });
    expect(recovered).toMatchObject({ phase: "mounted", role: "host" });
    expect(internal.auth?.pendingMerge).toBeUndefined();

    // Negative control: when config.imported is absent, a stale localHash must still reject with local_changed.
    await nas.repo.setAccountSetting(nas.profile, "sync:v1:local_config", JSON.stringify({ ...config, imported: undefined }));
    internal.disk.phase = "preparing";
    internal.auth!.pendingMerge = { localHash: "0".repeat(64), driveModes: { "nas-local": "local_override" } };
    await expect((nas.s as unknown as { activateHost: () => Promise<void> }).activateHost())
      .rejects.toMatchObject({ code: "local_changed" });
  } finally { await t.close(); }
});

it("R1 recovery lets a preparing host resolve a changed standalone snapshot via merge or cloud-only without repeating switchHost", async () => {
  for (const choice of ["merge", "cloud-only"] as const) {
    const t = await managedFixture();
    try {
      const host = t.device(), nas = t.device("nas");
      await host.start();
      await nas.local.upsertConnectedStorage({ accountId: nas.profile, id: "nas-local", provider: "pan115", providerUid: "local-u",
        createdAt: new Date(t.f.clock.now).toISOString(), payload: { cookie: "UID=local; SEID=nas-fixture" } });
      const seedTitle = async (id: string, tmdbId: number, title: string, storageId: string) => {
        const expected = await nas.local.readSyncProjection!(nas.profile);
        const ok = await nas.local.commitSyncProjection!({
          accountId: nas.profile,
          expected,
          states: [],
          changes: [
            { table: "media_titles", after: { id, payload: JSON.stringify({ id, tmdbId, type: "movie", title, year: 2024, posterPath: null, backdropPath: null, overview: "" }) } },
            { table: "tracked_seasons", after: { id: `${id}_s0`, media_title_id: id, connected_storage_id: storageId, account_id: nas.profile, payload: JSON.stringify({ id: `${id}_s0`, mediaTitleId: id, seasonNumber: 0 }) } },
          ],
        });
        expect(ok).toBeTruthy();
      };
      await seedTitle("tmdb_movie_101", 101, "Local Film", "nas-local");
      await nas.login();
      let switchCalls = 0;
      let extraMeField = "alpha";
      t.transport.mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        const headers = new Headers(init?.headers);
        if (path === "/v2/host/switch") {
          switchCalls++;
          const response = await t.f.transport(url, init);
          // Mutate standalone library right after the server commits switchHost and before activateHost validates localHash.
          if (response.ok) await seedTitle("tmdb_movie_202", 202, "Added Film", "nas-local");
          return response;
        }
        const response = await t.f.transport(url, init);
        if (path === "/v2/devices" && headers.has("Authorization") && headers.get("X-Mediary-Host-Preview") === "1") {
          return Response.json({ ...await response.json(), libraryPreview: { titles: 0, revision: 1 } });
        }
        if (path === "/v2/me" && response.ok) {
          const body = await response.json();
          if (body.cinema) body.cinema = { ...body.cinema, extraDrift: extraMeField };
          return Response.json(body, { status: response.status });
        }
        return response;
      });
      const initialPreview = await nas.s.action({ op: "preview", driveModes: { "nas-local": "local_override" } });
      t.f.advance();
      await nas.s.action({ op: "challenge", purpose: "switch_host" });
      // Mutating extra unrelated fields on me().cinema must NOT invalidate the preview revision.
      extraMeField = "beta";
      await expect(nas.s.action({ op: "switch", mode: "takeover", code: t.code(), confirm: true,
        hostImport: { choice: "merge", revision: initialPreview.hostPreview!.revision, driveModes: { "nas-local": "local_override" } } }))
        .rejects.toMatchObject({ code: "local_changed" });
      expect(switchCalls).toBe(1);
      expect((await nas.s.summary()).phase).toBe("preparing");
      expect((await nas.s.summary()).preparingError).toBe("local_changed");

      // Retrying sync or start must NOT silently bypass the changed snapshot.
      await expect(nas.s.action({ op: "sync" })).rejects.toMatchObject({ code: "local_changed" });
      expect((await nas.s.summary()).preparingError).toBe("local_changed");
      await expect(nas.s.action({ op: "start", driveModes: { "nas-local": "local_override" } }))
        .rejects.toMatchObject({ code: "local_changed" });

      // Re-verify holder email (switchHost cleared the control session) and resolve without repeating switchHost.
      const internal = nas.s as unknown as {
        auth?: { pendingMerge?: { localHash: string; driveModes: Record<string, string> } };
      };
      await nas.login();
      expect((await nas.s.accountView()).mergePending).toBe(true);
      const refreshed = await nas.s.action({ op: "preview", driveModes: { "nas-local": "local_override" } });
      expect(refreshed.hostPreview).toMatchObject({ local: 2, drives: 1 });
      const mounted = await nas.s.action({
        op: "resolve-merge",
        choice,
        revision: refreshed.hostPreview!.revision,
        driveModes: choice === "merge" ? { "nas-local": "local_override" } : {},
      });
      expect(mounted).toMatchObject({ phase: "mounted", role: "host" });
      expect((await nas.s.accountView()).mergePending).toBeUndefined();
      expect(switchCalls).toBe(1);
      expect(internal.auth?.pendingMerge).toBeUndefined();
      const resolvedProjection = await nas.repo.readSyncProjection!(nas.profile);
      const hasAdded = resolvedProjection.media_titles.some(item => item.id === "tmdb_movie_202");
      expect(hasAdded).toBe(choice === "merge");
    } finally { await t.close(); }
  }
});
