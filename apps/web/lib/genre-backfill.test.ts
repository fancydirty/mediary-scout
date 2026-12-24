import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backfillTrackedTitleGenres, DEFAULT_ACCOUNT_ID as accountId, SqliteWorkflowRepository,
  TmdbEnrichmentCoordinator, TmdbHttpError, TmdbMetadataProvider,
} from "@media-track/workflow";
import { warmHostGenreIndex } from "./workflow-runtime";
import { managedSession } from "./sync/v2-access";

const dbs: Database.Database[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
function library(size: number) {
  const db = new Database(":memory:");
  dbs.push(db);
  const repository = new SqliteWorkflowRepository(db);
  for (let i = 1; i <= size; i++) {
    const title = { id: `title-${i}`, type: i % 2 ? "movie" : "anime", tmdbId: i };
    const season = { id: `season-${i}`, mediaTitleId: title.id, seasonNumber: 1, status: "completed" };
    db.prepare("INSERT INTO media_titles VALUES (?,?)").run(title.id, JSON.stringify(title));
    db.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?,?,?,?,?)")
      .run(season.id, title.id, accountId, "drive", JSON.stringify(season));
    db.prepare("INSERT INTO episode_states VALUES (?,?,?,?)").run(season.id, "drive", "S01E01", JSON.stringify({ obtained: true }));
  }
  return { repository, accountId, coordinator: new TmdbEnrichmentCoordinator() };
}

describe("host-only progressive genre indexing", () => {
  it("uses even stale metadata directly, with no provider, full-cache reads, or episode/copy rewrites", async () => {
    const { repository } = library(1);
    const recordedAt = "2025-01-01T00:00:00Z";
    await repository.upsertEpisodeCopies([{ trackedSeasonId: "season-1", episodeCode: "S01E01", storageId: "drive",
      fileIds: ["f"], recordedAt, sizeBytes: 100, quality: null, runId: "r" }]);
    await repository.upsertTmdbEnrichment({ tmdbKind: "movie", tmdbId: 1, seasonNumber: 0, fetchedAt: recordedAt,
      titleData: { genres: [], genreIds: [], studios: [], people: [] } });
    const fetch = vi.spyOn(globalThis, "fetch");
    const read = vi.spyOn(repository, "getTmdbEnrichment");
    const before = await repository.readSyncProjection(accountId);
    expect(await warmHostGenreIndex(repository, accountId, 1000)).toMatchObject({ filled: 1, attempted: 1, hasMore: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const after = await repository.readSyncProjection(accountId);
    expect(JSON.parse(String(after.media_titles[0]!.payload)).genres).toEqual([]);
    expect(after.episode_states).toEqual(before.episode_states);
    expect(after.tracked_seasons).toEqual(before.tracked_seasons);
    expect(after.episode_copies).toEqual(before.episode_copies);
    expect(after.episode_copies[0]?.recorded_at).toBe(recordedAt);
    expect(await warmHostGenreIndex(repository, accountId, 1000)).toMatchObject({ attempted: 0 });
  });

  it("bounds a pass at 16, at most two in flight, refreshing even fresh legacy name-only rows", async () => {
    const input = library(24);
    await input.repository.upsertTmdbEnrichment({ tmdbKind: "movie", tmdbId: 1, seasonNumber: 0, fetchedAt: new Date().toISOString(),
      titleData: { genres: ["动作"], studios: [], people: [] } });
    let active = 0, peak = 0;
    const fetchJson = vi.fn(async (url: string) => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return { genres: [{ id: url.includes("/tv/") ? 16 : 28 }] };
    });
    const getProvider = vi.fn(async () => new TmdbMetadataProvider({ readToken: "test", fetchJson }));
    const warm = () => backfillTrackedTitleGenres({ ...input, getProvider });
    expect(await warm()).toEqual({ attempted: 16, filled: 16, hasMore: true });
    expect(fetchJson).toHaveBeenCalledTimes(16);
    expect(peak).toBe(2);
    expect(await warm()).toEqual({ attempted: 8, filled: 8, hasMore: false });
    expect(getProvider).toHaveBeenCalledTimes(2);
    const titles = (await input.repository.readSyncProjection(accountId)).media_titles;
    for (const row of titles) {
      const title = JSON.parse(String(row.payload));
      expect(title.genres).toEqual([title.type === "movie" ? 28 : 16]);
    }
  });

  it("stops the batch and access-chain fallback on 429 and honors Retry-After", async () => {
    const input = library(24);
    const fetchJson = vi.fn(async () => { throw new TmdbHttpError("limited", 429, "60"); });
    const getProvider = async () => new TmdbMetadataProvider({ accesses: [{ baseURL: "https://one.test" }, { baseURL: "https://two.test" }], fetchJson });
    const nowMs = Date.now();
    const warm = () => backfillTrackedTitleGenres({ ...input, getProvider, nowMs });
    expect((await warm()).filled).toBe(0);
    expect(input.coordinator.rateLimited(nowMs + 59_999)).toBe(true);
    expect(input.coordinator.rateLimited(nowMs + 60_000)).toBe(false);
    expect((await warm()).attempted).toBe(0);
    expect(fetchJson.mock.calls.length).toBeLessThanOrEqual(2);
    expect(await input.repository.listTitlesMissingGenreIndex(accountId)).toHaveLength(24);
  });

  it.each(["demo", "viewer", "pullOnly"])("does not even scan a %s library", async mode => {
    const { repository } = library(1);
    if (mode === "demo") vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    else Object.assign(repository, { [managedSession]: { attached: true, role: mode === "viewer" ? "viewer" : "host",
      start: async () => {}, decision: async () => ({ access: { view: "cinema" } }), maySchedule: async () => false } });
    const scan = vi.spyOn(repository, "listTitlesMissingGenreIndex");
    await warmHostGenreIndex(repository, accountId, 1000);
    expect(scan).not.toHaveBeenCalled();
  });

  it("keeps the 2-minute backfill cadence across multi-account rotation while any account still has backlog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "genre-rotation-"));
    dirs.push(dir);
    const dbPath = join(dir, "app.db");
    const db = new Database(dbPath);
    dbs.push(db);
    const repo = new SqliteWorkflowRepository(db);
    // Seed a second account with zero missing titles so rotation alternates [acct_default (20), acct_caught_up (0)].
    await repo.listAccounts();
    db.prepare("INSERT OR IGNORE INTO accounts (id, username, password_hash, group_id, is_owner, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("acct_caught_up", "caughtup", "hash", "grp_caught_up", 1, "2026-01-01T00:00:00.000Z");
    const nowIso = "2026-12-20T00:00:00.000Z";
    for (let i = 1; i <= 20; i++) {
      const title = {
        id: `rot_title_${i}`, type: "movie" as const, tmdbId: 500 + i,
        title: `Title ${i}`, originalTitle: `Title ${i}`, year: 2025, aliases: [],
      };
      const season = {
        id: `rot_season_${i}`, mediaTitleId: title.id, seasonNumber: 1, status: "completed",
        qualityPreference: "4K", storageDirectoryId: "d", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata",
      };
      db.prepare("INSERT INTO media_titles VALUES (?,?)").run(title.id, JSON.stringify(title));
      db.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?,?,?,?,?)")
        .run(season.id, title.id, accountId, "drive", JSON.stringify(season));
      db.prepare("INSERT INTO episode_states VALUES (?,?,?,?)").run(season.id, "drive", "S01E01", JSON.stringify({ obtained: true }));
      await repo.upsertTmdbEnrichment({
        tmdbKind: "movie", tmdbId: title.tmdbId, seasonNumber: 0, fetchedAt: nowIso,
        titleData: { genres: ["动画"], genreIds: [16], studios: [], people: [] },
      });
    }

    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", dbPath);
    vi.stubEnv("MEDIA_TRACK_POSTGRES_URL", "");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    vi.useFakeTimers({ toFake: ["Date"] });
    const startMs = Date.parse(nowIso);
    vi.setSystemTime(startMs);
    vi.resetModules();
    const { runTmdbEnrichmentWarmIfDue } = await import("./workflow-runtime");

    // Tick 1: acct_default processes 16/20 -> hasMore=true -> schedules +2m.
    await runTmdbEnrichmentWarmIfDue();
    expect(await repo.listTitlesMissingGenreIndex(accountId)).toHaveLength(4);

    // Tick 2 (+2m): acct_caught_up has 0 missing (hasMore=false), but acct_default still has backlog -> stays +2m.
    vi.setSystemTime(startMs + 2 * 60_000);
    await runTmdbEnrichmentWarmIfDue();
    expect(await repo.listTitlesMissingGenreIndex(accountId)).toHaveLength(4);

    // Tick 3 (+4m): acct_default finishes remaining 4/20 -> all accounts caught up -> backs off to +30m.
    vi.setSystemTime(startMs + 4 * 60_000);
    await runTmdbEnrichmentWarmIfDue();
    expect(await repo.listTitlesMissingGenreIndex(accountId)).toHaveLength(0);

    // Seed a canary title on acct_caught_up (next in rotation after Tick 3):
    // Tick 4 (+6m) must NOT run during the 30m idle backoff; Tick 5 (+34m) must fill it.
    const canaryTitle = {
      id: "rot_title_canary", type: "movie" as const, tmdbId: 999,
      title: "Canary", originalTitle: "Canary", year: 2025, aliases: [],
    };
    const canarySeason = {
      id: "rot_season_canary", mediaTitleId: canaryTitle.id, seasonNumber: 1, status: "completed",
      qualityPreference: "4K", storageDirectoryId: "d", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata",
    };
    db.prepare("INSERT INTO media_titles VALUES (?,?)").run(canaryTitle.id, JSON.stringify(canaryTitle));
    db.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?,?,?,?,?)")
      .run(canarySeason.id, canaryTitle.id, "acct_caught_up", "drive", JSON.stringify(canarySeason));
    db.prepare("INSERT INTO episode_states VALUES (?,?,?,?)").run(canarySeason.id, "drive", "S01E01", JSON.stringify({ obtained: true }));
    await repo.upsertTmdbEnrichment({
      tmdbKind: "movie", tmdbId: 999, seasonNumber: 0, fetchedAt: nowIso,
      titleData: { genres: ["动画"], genreIds: [16], studios: [], people: [] },
    });

    vi.setSystemTime(startMs + 6 * 60_000);
    await runTmdbEnrichmentWarmIfDue();
    expect(await repo.listTitlesMissingGenreIndex("acct_caught_up")).toHaveLength(1);

    vi.setSystemTime(startMs + 34 * 60_000);
    await runTmdbEnrichmentWarmIfDue();
    expect(await repo.listTitlesMissingGenreIndex("acct_caught_up")).toHaveLength(0);
  });
});
