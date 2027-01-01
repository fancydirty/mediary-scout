import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, PLAYBACK_TICKS_PER_SECOND as TICKS,
  PostgresWorkflowRepository, SqliteWorkflowRepository,
} from "@media-track/workflow";
import { advanceHlcLocal, hashSyncEnvelope, mergeSyncEnvelope, type LocalSyncRecord, type SyncEnvelope } from "@media-track/workflow/sync";
import { sheetResumeSeconds } from "../../../desktop/src/cinema-catalog";
import { postMpvProgress, type MpvProgressEvent } from "../../../desktop/src/mpv-player";
import { POST } from "../../app/api/playback/progress/route";
import { RepositorySyncAdapter } from "./repository-adapter";
import type { ManagedCinema } from "./v2";
import { profileRepository } from "./v2-profile";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async importOriginal => ({ ...await importOriginal<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../workflow-runtime", () => ({ getCurrentAccountId: async () => accountId, getWorkflowRepository: () => repo }));
vi.mock("../agent-api/auth", () => ({ verifyAgentApiToken: async () => true }));

const deviceId = "a".repeat(43), peerId = "b".repeat(43);
const item = { accountId, tmdbId: 157336, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
const key = "movie:157336:s1:e1";
const writerKey = JSON.stringify([accountId, "movie", item.tmdbId, 1, 1]);
const writerSql = `SELECT CAST(w.generation AS INTEGER) AS generation, CAST(s.retired AS INTEGER) AS retired
  FROM playback_writers w JOIN playback_writer_sessions s USING (account_id, media_namespace, tmdb_id, season_number, episode_number)
  WHERE s.session_id = 'S1'`;
const connectionString = process.env.MEDIA_TRACK_TEST_SYNC_POSTGRES_URL ||
  (process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES === "1" ? process.env.MEDIA_TRACK_POSTGRES_URL : undefined);
type Repo = SqliteWorkflowRepository | PostgresWorkflowRepository;
let repo: Repo;
let writer: () => Promise<unknown>;
let reopen: () => Repo;
let removeAnonymousRow: () => Promise<number>;
const legacySql = "DELETE FROM playback_writer_sessions WHERE source = 'emby' AND session_id = ''";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function report(event: MpvProgressEvent["event"], positionSeconds: number, order: number, durationSeconds = 10144) {
  let ignored: string | undefined;
  const result = await postMpvProgress({
    track: { ...item, title: "Interstellar" }, clientSessionId: "S1", clientTimestampMs: order,
    event, positionSeconds, durationSeconds, played: false, ended: false,
  }, async body => {
    const response = await POST(new NextRequest("http://127.0.0.1/api/playback/progress", {
      method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body,
    }));
    ignored = (await response.clone().json()).ignored;
    return response;
  });
  return { ...result, ignored };
}

function adapter(managed: boolean) {
  return new RepositorySyncAdapter(repo, accountId, deviceId, managed
    ? { managed: { role: "viewer", surface: "desktop", now: Date.now } } : undefined);
}

async function push(sync: RepositorySyncAdapter, managed: boolean) {
  const checkpoint = await sync.loadCheckpoint();
  const dirty = (await sync.listDirtyRecords()).filter(r => r.coll === "progress");
  expect(dirty).toHaveLength(1);
  const local = dirty[0] as LocalSyncRecord<"progress">;
  const logicalKey = managed ? `personal:${deviceId}:${key}` : key;
  expect(local.envelope).toMatchObject({ deviceId, logicalKey });
  const remoteRev = local.remoteRev + 1;
  await sync.markPushed({ coll: "progress", logicalKey, remoteRev, pushedHash: local.localHash });
  let cursor = checkpoint.cursor;
  const pull = async (...envelopes: SyncEnvelope[]) => sync.applyRemoteBatch({
    checkpoint: { ...checkpoint, cursor: ++cursor }, blobs: [], workspaceConflicts: [],
    records: await Promise.all(envelopes.map(async envelope => {
      const hash = await hashSyncEnvelope(envelope);
      const prior = await sync.getLocalRecord("progress", envelope.logicalKey);
      return { coll: "progress" as const, remoteRev: envelope.deviceId === deviceId ? remoteRev : cursor,
        envelope, localHash: hash, pushedHash: hash, expectedLocalHash: prior?.localHash ?? null };
    })),
  });
  return { envelope: local.envelope, pull };
}

it.each(["partition", "local"])("rejects an Emby group mark when the library switches to %s during lookup", async destination => {
  const local = new InMemoryWorkflowRepository();
  const previous = new InMemoryWorkflowRepository();
  const next = destination === "local" ? local : new InMemoryWorkflowRepository();
  const write = vi.spyOn(next, "markPlaybackEpisodes");
  let active = previous;
  let controller = new AbortController();
  const service = {
    get signal() { return controller.signal; },
    async currentRepository() {
      await Promise.resolve();
      return active;
    },
  };
  const routed = profileRepository(local, service as unknown as ManagedCinema);
  const pending = routed.markPlaybackEpisodes!({
    accountId, tmdbId: 1399, mediaType: "tv", targets: [{ seasonNumber: 1, episodeNumber: 2 }],
    played: true, source: "emby", now: "2026-11-22T00:00:00Z", signal: service.signal,
  });
  controller.abort();
  controller = new AbortController();
  active = next;
  await expect(pending).rejects.toMatchObject({ code: "partition_changed", status: 403 });
  expect(write).not.toHaveBeenCalled();
  expect(await next.listPlaybackProgress(accountId)).toEqual([]);
});

for (const backend of ["SQLite", "PostgreSQL"] as const) describe.runIf(backend === "SQLite" || !!connectionString)(
  `${backend} playback writer across sync`, () => {
    beforeEach(async () => {
      if (backend === "SQLite") {
        const dir = await mkdtemp(join(tmpdir(), "playback-echo-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        reopen = () => {
          const db = new Database(join(dir, "cinema.db"));
          cleanups.push(() => { db.close(); });
          writer = async () => db.prepare(writerSql).get();
          removeAnonymousRow = async () => db.prepare(legacySql).run().changes;
          return new SqliteWorkflowRepository(db);
        };
      } else {
        const schema = "echo_" + randomUUID().replaceAll("-", "");
        const admin = new pg.Pool({ connectionString });
        cleanups.push(() => admin.end());
        await admin.query(`CREATE SCHEMA ${schema}`);
        cleanups.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); });
        reopen = () => {
          const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
          cleanups.push(() => pool.end());
          writer = async () => (await pool.query(writerSql)).rows[0];
          removeAnonymousRow = async () => (await pool.query(legacySql)).rowCount ?? 0;
          return new PostgresWorkflowRepository(pool);
        };
      }
      repo = reopen();
      expect(await report("timeupdate", 3159, 1)).toMatchObject({ kind: "committed" });
    });

    it("retires a pre-upgrade anonymous writer even when its session row is missing", async () => {
      const tick = (positionSeconds: number, session?: string) => repo.commitPlaybackReport({
        item: { ...item, tmdbId: 78 }, source: "emby", event: "timeupdate", positionSeconds, durationSeconds: 1200,
        session, now: new Date().toISOString(),
      });
      await tick(100);
      expect(await removeAnonymousRow()).toBe(1);
      expect(await tick(320, "B")).toMatchObject({ row: { positionTicks: 320 * TICKS } });
      repo = reopen();
      expect(await tick(420)).toMatchObject({ ignored: "stale", wake: false, row: { positionTicks: 320 * TICKS } });
      expect(await tick(425, "B")).toMatchObject({ row: { positionTicks: 425 * TICKS } });
    });

    it("keeps the pending anonymous Emby watermark separate from an active web writer", async () => {
      const sample = (event: "start" | "timeupdate", positionSeconds: number, order?: number) =>
        repo.commitPlaybackReport({ item, source: "emby", event, order, positionSeconds, durationSeconds: 10144,
          now: new Date().toISOString() });
      await sample("start", 0, 100);
      expect(await report("timeupdate", 3200, 2)).toMatchObject({ kind: "committed" });
      repo = reopen();
      expect((await sample("timeupdate", 4200)).row?.positionTicks).toBe(4200 * TICKS);
      repo = reopen();
      expect(await sample("timeupdate", 75, 99)).toMatchObject({ ignored: "stale", wake: false });
      expect((await repo.getPlaybackProgress(item))?.positionTicks).toBe(4200 * TICKS);
      expect((await sample("timeupdate", 4250, 101)).row?.positionTicks).toBe(4250 * TICKS);
    });

    it("retires pending anonymous Emby probes across a manual mark and restart", async () => {
      const emby = (event: "start" | "stopped" | "mark", positionSeconds: number) =>
        repo.commitPlaybackReport({ item: { ...item, tmdbId: 77 }, source: "emby", event, positionSeconds, durationSeconds: 1200,
          ...(event === "mark" ? { played: false } : {}), now: new Date().toISOString() });
      await emby("start", 0);
      await emby("mark", 0);
      repo = reopen();
      expect(await emby("stopped", 320)).toMatchObject({ ignored: "stale", wake: false, row: { positionTicks: 0 } });
      await emby("start", 0);
      expect(await emby("stopped", 320)).toMatchObject({ wake: true, row: { positionTicks: 320 * TICKS } });
    });

    it("persists Filmly's reused session across reopen and rejects its late packets after takeover", async () => {
      const emby = (session: string, event: "stopped" | "timeupdate" | "seek", positionSeconds: number) =>
        repo.commitPlaybackReport({ item, source: "emby", session, event, positionSeconds, durationSeconds: 10800,
          now: new Date().toISOString() });
      await emby("filmly", "stopped", 4683);
      repo = reopen();
      for (const [event, at] of [["stopped", 4834], ["timeupdate", 4890], ["timeupdate", 4920], ["stopped", 4930]] as const) {
        expect(await emby("filmly", event, at)).toMatchObject({ wake: true, row: { positionTicks: at * TICKS } });
        expect(await repo.getPlaybackProgress(item)).toMatchObject({ positionTicks: at * TICKS });
      }
      const sync = adapter(true);
      const { envelope, pull } = await push(sync, true);
      expect(envelope.payload!.positionTicks).toBe(String(4930 * TICKS));
      await pull(envelope);
      await emby("other", "timeupdate", 320);
      repo = reopen();
      for (const at of [75, 500, 10800]) {
        expect(await emby("filmly", "stopped", at)).toMatchObject({ ignored: "stale", wake: false });
      }
      expect(await repo.getPlaybackProgress(item)).toMatchObject({ positionTicks: 320 * TICKS });
      expect((await emby("other", "seek", 75)).row?.positionTicks).toBe(75 * TICKS);
    });

    it.each([true, false])("keeps S1 across push, self-echo, seek and close (managed=%s)", async managed => {
      const commits = vi.spyOn(repo, "commitSyncProjection");
      const sync = adapter(managed);
      const samples = [["timeupdate", 3159], ["seek", 2700], ["seek", 4800], ["close", 1341.34]] as const;
      for (const [index, [event, position]] of samples.entries()) {
        if (index) {
          const result = await report(event, position, index + 1);
          expect.soft(result).toMatchObject({ kind: "committed", receipt: { positionTicks: position * TICKS } });
          if (result.kind !== "committed") continue;
        }
        const { envelope, pull } = await push(sync, managed);
        if (index === 1 || index === 3) expect(envelope.payload).toMatchObject({ resetAt: envelope.hlc });
        await pull(index === 0 ? envelope : { ...envelope, payload: { ...envelope.payload, played: 0,
          positionTicks: index === 2 ? position * TICKS : String(position * TICKS) } });
        const commit = commits.mock.calls.at(-1)![0];
        expect.soft(commit.changes.filter(c => c.table === "playback_progress")).toEqual([]);
        expect.soft(commit.preservePlaybackWriterKeys).toEqual([writerKey]);
        expect.soft(await writer()).toEqual({ generation: 1, retired: 0 });
        await sync.loadCheckpoint();
        expect((await sync.listDirtyRecords()).filter(r => r.coll === "progress")).toEqual([]);
      }
      const saved = (await reopen().getPlaybackProgress(item))!;
      expect(sheetResumeSeconds({ ...saved, progressPercent: Math.round(100 * saved.positionTicks / saved.durationTicks) })).toBe(1341.34);
    });

    it.each(["alone", "peer-first", "peer-last"])("keeps S1 when only a local reset echo changes the epoch (%s)", async order => {
      const { envelope, pull } = await push(adapter(true), true);
      const self = { ...envelope, payload: { ...envelope.payload, resetAt: envelope.hlc,
        positionTicks: "0" + envelope.payload!.positionTicks, durationTicks: "0" + envelope.payload!.durationTicks } };
      const older = { ...envelope, logicalKey: `personal:${peerId}:${key}`, deviceId: peerId,
        hlc: advanceHlcLocal(null, 1, peerId), payload: { ...envelope.payload, positionTicks: String(4800 * TICKS) } };
      if (order === "alone") await pull(self);
      else if (order === "peer-first") await pull(older, self);
      else await pull(self, older);
      expect(await repo.getPlaybackProgress(item)).toMatchObject({ resetAt: envelope.hlc });
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
      expect(await report("seek", 2700, 2)).toMatchObject({ kind: "committed" });
    });

    it("keeps S1 across equivalent numeric historical witnesses", async () => {
      const { envelope, pull } = await push(adapter(true), true);
      const peer = { ...envelope, logicalKey: `personal:${peerId}:${key}`, deviceId: peerId,
        hlc: advanceHlcLocal(envelope.hlc, Date.now(), peerId) };
      const historical = { ...peer, hlc: advanceHlcLocal(null, 1, peerId),
        payload: { ...peer.payload, positionTicks: 3159 * TICKS, durationTicks: 10144 * TICKS } };
      await pull({ ...peer, mergeState: [peer, historical] });
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
    });

    it("treats zero-padded decimal ticks as the same progress", async () => {
      const { envelope, pull } = await push(adapter(false), false);
      await pull({ ...envelope, deviceId: peerId, payload: { ...envelope.payload,
        positionTicks: "00" + envelope.payload!.positionTicks, durationTicks: "0" + envelope.payload!.durationTicks } });
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
    });

    it("keeps acknowledged hashes while providing decimal ticks for the next engine merge", async () => {
      const sync = adapter(false);
      const { envelope, pull } = await push(sync, false);
      const numeric = { ...envelope, payload: { ...envelope.payload, positionTicks: 3159 * TICKS } };
      await pull(numeric);
      const local = await sync.getLocalRecord("progress", key) as LocalSyncRecord<"progress">;
      expect(local.localHash).toBe(await hashSyncEnvelope(numeric));
      const next = mergeSyncEnvelope("progress", local.envelope, { ...envelope, deviceId: peerId,
        hlc: advanceHlcLocal(envelope.hlc, Date.now(), peerId) });
      await pull(next);
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
    });

    it("keeps S1 on replay of a known longer edition in a peer-only page", async () => {
      const sync = adapter(true);
      const { envelope, pull } = await push(sync, true);
      const peer = { ...envelope, deviceId: peerId, logicalKey: `personal:${peerId}:${key}` };
      await pull(peer);
      expect(await report("timeupdate", 3200, 2, 9000)).toMatchObject({ kind: "committed" });
      const next = await push(sync, true);
      expect(next.envelope.payload).toMatchObject({ durationTicks: String(9000 * TICKS) });
      await next.pull(peer);
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
      expect(await report("seek", 2700, 3, 9000)).toMatchObject({ kind: "committed" });
    });

    it("does not count a retained peer duration as a new takeover on local reset", async () => {
      const { envelope, pull } = await push(adapter(false), false);
      const local = { ...envelope, payload: { ...envelope.payload!, durationTicks: String(9000 * TICKS) } };
      const prior = { ...envelope, deviceId: peerId, hlc: advanceHlcLocal(null, 1, peerId) };
      await pull(mergeSyncEnvelope("progress", local, prior));
      const hlc = advanceHlcLocal(envelope.hlc, Date.now(), deviceId);
      await pull(mergeSyncEnvelope("progress", { ...local, hlc, payload: { ...local.payload, resetAt: hlc } }, prior));
      expect(await repo.getPlaybackProgress(item)).toMatchObject({ resetAt: hlc, durationTicks: 10144 * TICKS });
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
    });

    it("keeps S1 if a newer unmanaged peer head contributes nothing to the local reset", async () => {
      const { envelope, pull } = await push(adapter(false), false);
      const hlc = advanceHlcLocal(envelope.hlc, Date.now(), deviceId);
      const merged = mergeSyncEnvelope("progress", { ...envelope, hlc, payload: { ...envelope.payload!, resetAt: hlc } },
        { ...envelope, deviceId: peerId, hlc: advanceHlcLocal(hlc, Date.now(), peerId),
          payload: { ...envelope.payload!, positionTicks: String(100 * TICKS) } });
      expect(merged.deviceId).toBe(peerId);
      await pull(merged);
      expect(await repo.getPlaybackProgress(item)).toMatchObject({ resetAt: hlc, positionTicks: 3159 * TICKS });
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
    });

    it.each([true, false])("retires S1 if the merge keeps the local head but takes a peer position (managed=%s)", async managed => {
      const { envelope, pull } = await push(adapter(managed), managed);
      const merged = mergeSyncEnvelope("progress", envelope, { ...envelope, deviceId: peerId,
        hlc: advanceHlcLocal(null, 1, peerId), payload: { ...envelope.payload!, positionTicks: String(4800 * TICKS) } });
      expect(merged.deviceId).toBe(deviceId);
      await pull(merged);
      expect(await writer()).toEqual({ generation: 2, retired: 1 });
      expect(await report("close", 75, 2)).toEqual({ kind: "ignored", ignored: "stale" });
      expect(await repo.getPlaybackProgress(item)).toMatchObject({ positionTicks: 4800 * TICKS });
    });

    it.each(["position", "played", "resetAt", "unmanaged"] as const)("retires S1 only on a real peer edit (%s)", async field => {
      const managed = field !== "unmanaged";
      const sync = adapter(managed);
      const commits = vi.spyOn(repo, "commitSyncProjection");
      const { envelope, pull } = await push(sync, managed);
      const peer = { ...envelope, logicalKey: managed ? `personal:${peerId}:${key}` : key, deviceId: peerId,
        hlc: advanceHlcLocal(envelope.hlc, Date.now(), peerId) };
      // A lower peer position in the same epoch loses the household merge.
      await pull(managed ? { ...peer, payload: { ...peer.payload, positionTicks: 100 * TICKS, played: 0 } } : peer);
      expect(await writer()).toEqual({ generation: 1, retired: 0 });
      expect(commits.mock.calls.at(-1)![0].preservePlaybackWriterKeys).toEqual([writerKey]);
      const hlc = advanceHlcLocal(peer.hlc, Date.now(), peerId);
      const change = field === "played" ? { played: true }
        : field === "resetAt" ? { resetAt: hlc } : { positionTicks: String(4800 * TICKS) };
      const updated = { ...peer, hlc, payload: { ...peer.payload, ...change } };
      if (!managed) await pull(updated);
      else if (field === "played") await pull(envelope, updated);
      else await pull(updated, envelope);
      expect(await writer()).toEqual({ generation: 2, retired: 1 });
      const takenOver = await repo.getPlaybackProgress(item);
      expect(takenOver).toMatchObject("positionTicks" in change ? { positionTicks: 4800 * TICKS } : change);
      expect(await report("close", 75, 2)).toEqual({ kind: "ignored", ignored: "stale" });
      expect(await repo.getPlaybackProgress(item)).toEqual(takenOver);
    });
  },
);
