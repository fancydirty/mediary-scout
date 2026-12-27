import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "./domain.js";
import { PLAYBACK_TICKS_PER_SECOND as TICKS } from "./playback-thresholds.js";
import { evaluatePlaybackReportDecision, writePlaybackReport } from "./playback-report.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { createSqliteWorkflowRepository } from "./sqlite.js";
import { planProgress } from "./sync/progress.js";

const item = { accountId, tmdbId: 822119, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("persistent playback writer & unified rewatch floor (R6.01 / R6.02)", () => {
  it("persists writer retirement across SQLite restarts and >1,000 sessions while allowing active writer backward seek", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediary-pw-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "mediary.db");

    const repo1 = createSqliteWorkflowRepository({ path: dbPath });
    try {
      await writePlaybackReport(repo1, {
        item,
        source: "web",
        event: "timeupdate",
        positionSeconds: 120,
        durationSeconds: 7112,
        session: "sessionA",
        order: 10,
        now: "2026-12-26T00:01:00.000Z",
      });
      // Replace writer across >1,000 sessions so an in-memory 1,000-entry cache would evict sessionA.
      for (let i = 0; i < 1050; i++) {
        await writePlaybackReport(repo1, {
          item,
          source: "web",
          event: "timeupdate",
          positionSeconds: 140 + (i % 50),
          durationSeconds: 7112,
          session: `mid_${i}`,
          order: 1,
          now: `2026-12-26T00:02:${String(i % 60).padStart(2, "0")}.000Z`,
        });
      }
      await writePlaybackReport(repo1, {
        item,
        source: "web",
        event: "timeupdate",
        positionSeconds: 320,
        durationSeconds: 7112,
        session: "sessionB",
        order: 1,
        now: "2026-12-26T00:05:00.000Z",
      });
    } finally {
      repo1.close();
    }

    // Reopen fresh repository instance (simulates process restart).
    const repo2 = createSqliteWorkflowRepository({ path: dbPath });
    try {
      for (const [ev, pos, order] of [
        ["close", 75, 9999],
        ["timeupdate", 500, 10000],
        ["ended", 7112, 10001],
      ] as const) {
        const res = await writePlaybackReport(repo2, {
          item,
          source: "web",
          event: ev,
          positionSeconds: pos,
          durationSeconds: 7112,
          session: "sessionA",
          order,
          now: "2026-12-26T00:06:00.000Z",
        });
        expect(res.ignored).toBe("stale");
        expect(await repo2.getPlaybackProgress(item)).toMatchObject({
          positionTicks: 320 * TICKS,
          played: false,
          playCount: 0,
        });
      }

      // Active writer sessionB CAN actively seek backward to 75s.
      const seekBack = await writePlaybackReport(repo2, {
        item,
        source: "web",
        event: "seek",
        positionSeconds: 75,
        durationSeconds: 7112,
        session: "sessionB",
        order: 2,
        now: "2026-12-26T00:06:30.000Z",
      });
      expect(seekBack.ignored).toBeUndefined();
      expect(await repo2.getPlaybackProgress(item)).toMatchObject({
        positionTicks: 75 * TICKS,
        played: false,
      });

      // Unregistered late close and unsessioned no-sequence stopped cannot rewind B.
      expect((await writePlaybackReport(repo2, {
        item,
        source: "web",
        event: "close",
        positionSeconds: 40,
        durationSeconds: 7112,
        session: "unregistered_tab",
        order: 99,
        now: "2026-12-26T00:07:00.000Z",
      })).ignored).toBe("stale");

      expect((await writePlaybackReport(repo2, {
        item,
        source: "emby",
        event: "stopped",
        positionSeconds: 40,
        durationSeconds: 7112,
        now: "2026-12-26T00:07:05.000Z",
      })).ignored).toBe("stale");

      // Invalidation (e.g. bulk mark / sync projection apply) retires sessionB.
      await repo2.invalidatePlaybackWriters({
        accountId,
        mediaType: "movie",
        tmdbId: 822119,
        now: "2026-12-26T00:08:00.000Z",
      });
      expect((await writePlaybackReport(repo2, {
        item,
        source: "web",
        event: "close",
        positionSeconds: 90,
        durationSeconds: 7112,
        session: "sessionB",
        order: 3,
        now: "2026-12-26T00:08:05.000Z",
      })).ignored).toBe("stale");
      expect(await repo2.getPlaybackProgress(item)).toMatchObject({
        positionTicks: 75 * TICKS,
      });
    } finally {
      repo2.close();
    }
  });

  it("enforces unified 30s long-film rewatch floor in portable planProgress", () => {
    const watched = {
      positionTicks: "0",
      durationTicks: String(7200 * TICKS),
      played: true,
      playCount: 1,
      resetAt: "2026-12-26T00:00:00.000Z-0001-a",
    };
    const hlc = "2026-12-26T00:01:00.000Z-0001-a";
    for (const sec of [0, 2, 3, 5, 14.99, 15, 20, 29.99]) {
      expect(planProgress({
        mediaType: "movie",
        tmdbId: 822119,
        seasonNumber: 1,
        episodeNumber: 1,
        positionSeconds: sec,
        durationSeconds: 7200,
        intent: "checkpoint",
        nowMs: Date.parse("2026-12-26T00:01:00.000Z"),
      }, hlc, watched)).toBeNull();
    }
    const entered = planProgress({
      mediaType: "movie",
      tmdbId: 822119,
      seasonNumber: 1,
      episodeNumber: 1,
      positionSeconds: 30,
      durationSeconds: 7200,
      intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:01:00.000Z"),
    }, hlc, watched);
    expect(entered).toMatchObject({
      played: false,
      playCount: 1,
      positionTicks: String(30 * TICKS),
      resetAt: hlc,
    });
  });

  it("persists below-floor order for new sessions, rejects unregistered close after mark, blocks legacy unwatch, and aligns short-clip + invalidate filters", async () => {
    const repo = new InMemoryWorkflowRepository();
    const movie = { accountId, tmdbId: 5001, mediaType: "movie" as const, seasonNumber: 0, episodeNumber: 0 };

    // 1) Manual mark clears sessionId -> unregistered close must still be rejected.
    await writePlaybackReport(repo, {
      item: movie, source: "web", event: "mark", positionSeconds: 0, durationSeconds: 7200,
      played: true, now: "2026-12-26T00:01:00.000Z",
    });
    expect((await writePlaybackReport(repo, {
      item: movie, source: "web", event: "close", positionSeconds: 500, durationSeconds: 7200,
      session: "orphan_close", order: 1, now: "2026-12-26T00:01:05.000Z",
    })).ignored).toBe("stale");

    // 2) Movie (0,0) reads normalized (1,1) row in InMemory repo.
    expect((await repo.commitPlaybackReport({
      item: movie, source: "web", event: "timeupdate", positionSeconds: 10, durationSeconds: 7200,
      session: "lowOrder", order: 2, now: "2026-12-26T00:02:00.000Z",
    })).ignored).toBe("below_floor");
    expect((await repo.commitPlaybackReport({
      item: movie, source: "web", event: "timeupdate", positionSeconds: 60, durationSeconds: 7200,
      session: "lowOrder", order: 1, now: "2026-12-26T00:02:01.000Z",
    })).ignored).toBe("stale");
    expect((await repo.commitPlaybackReport({
      item: movie, source: "web", event: "timeupdate", positionSeconds: 90, durationSeconds: 7200,
      session: "lowOrder", order: 3, now: "2026-12-26T00:02:02.000Z",
    })).ignored).toBeUndefined();
    expect(await repo.getPlaybackProgress({ ...movie, seasonNumber: 1, episodeNumber: 1 })).toMatchObject({
      positionTicks: 90 * TICKS, played: false,
    });

    // 3) Unsessioned no-sequence timeupdate cannot unwatch a protected active writer.
    const protectedDecision = evaluatePlaybackReportDecision({
      report: {
        item: { ...movie, seasonNumber: 1, episodeNumber: 1 },
        source: "web", event: "timeupdate", positionSeconds: 300, durationSeconds: 7200,
        now: "2026-12-26T00:03:00.000Z",
      },
      existing: {
        accountId, tmdbId: 5001, mediaType: "movie", seasonNumber: 1, episodeNumber: 1,
        positionTicks: 0, durationTicks: 7200 * TICKS, played: true, playCount: 1,
        lastPlayedAt: "2026-12-26T00:02:50.000Z",
      },
      writer: {
        accountId, mediaNamespace: "movie", tmdbId: 5001, seasonNumber: 1, episodeNumber: 1,
        source: "web", sessionId: "activeSess", generation: 2, lastOrder: 5,
        terminal: false, resumed: false, lastReceiptJson: null, updatedAt: "2026-12-26T00:02:50.000Z",
      },
      sessionState: null,
    });
    expect(protectedDecision.result.ignored).toBe("stale");
    expect(protectedDecision.upsertRow).toBeUndefined();

    // 4) Season-only invalidatePlaybackWriters keeps other seasons alive in SQLite & InMemory.
    const dir = mkdtempSync(path.join(tmpdir(), "mediary-pw-inv-"));
    dirs.push(dir);
    const sqlite = createSqliteWorkflowRepository({ path: path.join(dir, "inv.db") });
    try {
      for (const r of [repo, sqlite]) {
        const s1e1 = { accountId, tmdbId: 6002, mediaType: "tv" as const, seasonNumber: 1, episodeNumber: 1 };
        const s2e1 = { accountId, tmdbId: 6002, mediaType: "tv" as const, seasonNumber: 2, episodeNumber: 1 };
        await writePlaybackReport(r, { item: s1e1, source: "web", event: "timeupdate", positionSeconds: 100, durationSeconds: 1800, session: "s1", order: 1, now: "2026-12-26T00:01:00.000Z" });
        await writePlaybackReport(r, { item: s2e1, source: "web", event: "timeupdate", positionSeconds: 100, durationSeconds: 1800, session: "s2", order: 1, now: "2026-12-26T00:01:00.000Z" });
        await r.invalidatePlaybackWriters!({ accountId, mediaType: "tv", tmdbId: 6002, seasonNumber: 1, now: "2026-12-26T00:02:00.000Z" });
        expect((await writePlaybackReport(r, { item: s1e1, source: "web", event: "timeupdate", positionSeconds: 150, durationSeconds: 1800, session: "s1", order: 2, now: "2026-12-26T00:02:05.000Z" })).ignored).toBe("stale");
        expect((await writePlaybackReport(r, { item: s2e1, source: "web", event: "timeupdate", positionSeconds: 150, durationSeconds: 1800, session: "s2", order: 2, now: "2026-12-26T00:02:05.000Z" })).ignored).toBeUndefined();
      }
    } finally {
      sqlite.close();
    }

    // 5) Short clip (<= 60s) first checkpoint is ignored in portable planProgress while ended is kept.
    const hlc = "2026-12-26T00:05:00.000Z-0001-a";
    expect(planProgress({
      mediaType: "tv", tmdbId: 7003, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 20, durationSeconds: 45, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:05:00.000Z"),
    }, hlc, null)).toBeNull();
    expect(planProgress({
      mediaType: "tv", tmdbId: 7003, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 45, durationSeconds: 45, intent: "ended",
      nowMs: Date.parse("2026-12-26T00:05:00.000Z"),
    }, hlc, null)).toMatchObject({ played: true, playCount: 1, positionTicks: "0" });
  });

  it("B1: preservePlaybackWriterKeys keeps active SQLite writer alive on local resetAt backfill while remote changes still retire it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediary-pw-b1-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "b1.db");
    const repo = createSqliteWorkflowRepository({ path: dbPath });
    try {
      const m = { accountId, tmdbId: 8001, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
      await writePlaybackReport(repo, {
        item: m, source: "web", event: "ended", positionSeconds: 7200, durationSeconds: 7200,
        session: "first", order: 1, now: "2026-12-26T00:01:00.000Z",
      });
      await writePlaybackReport(repo, {
        item: m, source: "web", event: "timeupdate", positionSeconds: 30, durationSeconds: 7200,
        session: "rewatch", order: 1, now: "2026-12-26T00:02:00.000Z",
      });
      const expectedLocal = await repo.readSyncProjection(accountId);
      const cur = expectedLocal.playback_progress.find((r) => Number(r.tmdb_id) === 8001)!;
      const committedLocal = await repo.commitSyncProjection({
        accountId,
        expected: expectedLocal,
        states: [],
        preservePlaybackWriterKeys: [JSON.stringify([accountId, "movie", 8001, 1, 1])],
        changes: [{ table: "playback_progress", before: cur, after: { ...cur, reset_at: "2026-12-26T00:02:00.000Z-0001-a" } }],
      });
      expect(committedLocal).not.toBeNull();
      const continued = await writePlaybackReport(repo, {
        item: m, source: "web", event: "timeupdate", positionSeconds: 90, durationSeconds: 7200,
        session: "rewatch", order: 2, now: "2026-12-26T00:03:00.000Z",
      });
      expect(continued.ignored).toBeUndefined();
      expect(await repo.getPlaybackProgress(m)).toMatchObject({ positionTicks: 90 * TICKS, played: false });

      // Remote projection update WITHOUT preservePlaybackWriterKeys MUST retire the local writer.
      const expectedRemote = await repo.readSyncProjection(accountId);
      const cur2 = expectedRemote.playback_progress.find((r) => Number(r.tmdb_id) === 8001)!;
      const committedRemote = await repo.commitSyncProjection({
        accountId,
        expected: expectedRemote,
        states: [],
        changes: [{ table: "playback_progress", before: cur2, after: { ...cur2, position_ticks: String(400 * TICKS) } }],
      });
      expect(committedRemote).not.toBeNull();
      const afterRemote = await writePlaybackReport(repo, {
        item: m, source: "web", event: "timeupdate", positionSeconds: 420, durationSeconds: 7200,
        session: "rewatch", order: 3, now: "2026-12-26T00:04:00.000Z",
      });
      expect(afterRemote.ignored).toBe("stale");
      expect(await repo.getPlaybackProgress(m)).toMatchObject({ positionTicks: 400 * TICKS });
    } finally {
      repo.close();
    }
  });

  it("B2 & M2: retires early below-floor candidates, blocks unsessioned sequence-less terminal packets, and replays exact duplicate retries", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediary-pw-b2-"));
    dirs.push(dir);
    const sqlite = createSqliteWorkflowRepository({ path: path.join(dir, "b2.db") });
    const mem = new InMemoryWorkflowRepository();
    try {
      for (const [idx, repo] of [mem, sqlite].entries()) {
        // B2.1: A below-floor (both ordered and unordered) -> B takes over 320s -> A late pause 75s rejected -> B seeks 80s.
        for (const orderA of [1, undefined]) {
          const m = { accountId, tmdbId: 8100 + idx * 10 + (orderA ?? 0), mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
          expect((await writePlaybackReport(repo, {
            item: m, source: "web", event: "timeupdate", positionSeconds: 10, durationSeconds: 7200,
            session: "sessA", ...(orderA !== undefined ? { order: orderA } : {}), now: "2026-12-26T00:01:00.000Z",
          })).ignored).toBe("below_floor");
          expect((await writePlaybackReport(repo, {
            item: m, source: "web", event: "timeupdate", positionSeconds: 320, durationSeconds: 7200,
            session: "sessB", order: 1, now: "2026-12-26T00:02:00.000Z",
          })).ignored).toBeUndefined();
          expect((await writePlaybackReport(repo, {
            item: m, source: "web", event: "pause", positionSeconds: 75, durationSeconds: 7200,
            session: "sessA", ...(orderA !== undefined ? { order: 2 } : {}), now: "2026-12-26T00:03:00.000Z",
          })).ignored).toBe("stale");
          expect((await writePlaybackReport(repo, {
            item: m, source: "web", event: "seek", positionSeconds: 80, durationSeconds: 7200,
            session: "sessB", order: 2, now: "2026-12-26T00:04:00.000Z",
          })).ignored).toBeUndefined();
          expect(await repo.getPlaybackProgress(m)).toMatchObject({ positionTicks: 80 * TICKS, played: false });
        }

        // B2.2: B saves 320s -> unsessioned sequence-less Emby stopped 500s rejected -> B seeks 75s.
        const m2 = { accountId, tmdbId: 8200 + idx, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1 };
        await writePlaybackReport(repo, {
          item: m2, source: "web", event: "timeupdate", positionSeconds: 320, durationSeconds: 7200,
          session: "sessB", order: 1, now: "2026-12-26T00:01:00.000Z",
        });
        for (const [src, ev] of [["emby", "stopped"], ["web", "close"], ["emby", "ended"]] as const) {
          expect((await writePlaybackReport(repo, {
            item: m2, source: src, event: ev, positionSeconds: 500, durationSeconds: 7200,
            now: "2026-12-26T00:02:00.000Z",
          })).ignored).toBe("stale");
        }
        expect((await writePlaybackReport(repo, {
          item: m2, source: "web", event: "seek", positionSeconds: 75, durationSeconds: 7200,
          session: "sessB", order: 2, now: "2026-12-26T00:03:00.000Z",
        })).ignored).toBeUndefined();
        expect(await repo.getPlaybackProgress(m2)).toMatchObject({ positionTicks: 75 * TICKS, played: false });

        // M2: exact duplicate retry with same session & order replays saved receipt without stale or double playCount.
        const retryFirst = await writePlaybackReport(repo, {
          item: m2, source: "web", event: "pause", positionSeconds: 125, durationSeconds: 7200,
          session: "sessB", order: 3, now: "2026-12-26T00:04:00.000Z",
        });
        expect(retryFirst.ignored).toBeUndefined();
        const retryDup = await writePlaybackReport(repo, {
          item: m2, source: "web", event: "pause", positionSeconds: 125, durationSeconds: 7200,
          session: "sessB", order: 3, now: "2026-12-26T00:04:05.000Z",
        });
        expect(retryDup.ignored).toBeUndefined();
        expect(retryDup.wake).toBe(false);
        expect(retryDup.row?.lastPlayedAt).toBe("2026-12-26T00:04:00.000Z");
        expect((await writePlaybackReport(repo, {
          item: m2, source: "web", event: "pause", positionSeconds: 99, durationSeconds: 7200,
          session: "sessB", order: 3, now: "2026-12-26T00:04:06.000Z",
        })).ignored).toBe("stale");
        const endFirst = await writePlaybackReport(repo, {
          item: m2, source: "emby", event: "ended", positionSeconds: 7200, durationSeconds: 7200,
          session: "sessEnd", order: 1, now: "2026-12-26T00:05:00.000Z",
        });
        expect(endFirst.row?.playCount).toBe(1);
        const endDup = await writePlaybackReport(repo, {
          item: m2, source: "emby", event: "ended", positionSeconds: 7200, durationSeconds: 7200,
          session: "sessEnd", order: 1, now: "2026-12-26T00:05:05.000Z",
        });
        expect(endDup.ignored).toBeUndefined();
        expect(endDup.wake).toBe(false);
        expect(endDup.row?.playCount).toBe(1);
      }
    } finally {
      sqlite.close();
    }
  });
});

it("keeps web receipts across anonymous Emby probes and ignored unnumbered web samples", async () => {
  const repo = new InMemoryWorkflowRepository();
  const base = { item, durationSeconds: 1200, now: "2026-12-27T12:00:00Z" };
  await repo.commitPlaybackReport({ ...base, source: "emby", event: "start", order: 100, positionSeconds: 0 });
  const web = { ...base, source: "web" as const, event: "timeupdate" as const, order: 1, positionSeconds: 320 };
  expect((await repo.commitPlaybackReport(web)).row?.positionTicks).toBe(320 * TICKS);
  const numbered = { ...web, order: 10, session: "player" };
  const saved = await repo.commitPlaybackReport(numbered);
  expect((await repo.commitPlaybackReport({ ...numbered, order: undefined, positionSeconds: 0 })).ignored).toBe("below_floor");
  expect(await repo.commitPlaybackReport(numbered)).toEqual({ row: saved.row, wake: false });
});

it("restores a pre-session-table anonymous terminal receipt without allowing a late tick to reset watched", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 0, durationTicks: 1200 * TICKS, played: true, playCount: 1, lastPlayedAt: now };
  const result = evaluatePlaybackReportDecision({
    report: { item, source: "emby", event: "timeupdate", positionSeconds: 60, durationSeconds: 1200, now },
    existing, sessionState: null,
    writer: { ...item, mediaNamespace: "movie", source: "emby", sessionId: "", generation: 5, lastOrder: null,
      terminal: true, resumed: false, updatedAt: now, lastReceiptJson: JSON.stringify({ ...existing, event: "stopped" }) },
  });
  expect(result.result).toMatchObject({ ignored: "stale", wake: false, row: existing });
  expect(result.upsertRow).toBeUndefined();
});

it("restores a legacy anonymous threshold crossing as live until stop, unlike a manual mark", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 0, durationTicks: 1200 * TICKS, played: true, playCount: 1, lastPlayedAt: now };
  const report = { item, source: "emby" as const, event: "seek" as const, positionSeconds: 75, durationSeconds: 1200, now };
  const writer = { ...item, mediaNamespace: "movie" as const, source: "emby" as const, sessionId: "", generation: 5, lastOrder: null,
    terminal: false, resumed: false, updatedAt: now, lastReceiptJson: JSON.stringify({ ...existing, event: "timeupdate" }) };
  const current = { existing, sessionState: null, writer };
  expect(evaluatePlaybackReportDecision({ ...current, report }).upsertRow?.positionTicks).toBe(75 * TICKS);
  const stop = evaluatePlaybackReportDecision({ ...current, report: { ...report, event: "stopped", positionSeconds: 0 } });
  expect(stop.nextWriter?.terminal).toBe(true);
  expect(stop.nextSession?.terminal).toBe(true);
  const mark = { ...writer, terminal: true, lastReceiptJson: JSON.stringify({ ...existing, event: "mark" }) };
  expect(evaluatePlaybackReportDecision({ ...current, writer: mark, report }).upsertRow).toBeUndefined();
});

it("scopes an anonymous Web close sequence independently from Emby", async () => {
  const repo = new InMemoryWorkflowRepository();
  const base = { item, durationSeconds: 1200, now: "2026-12-27T12:00:00Z" };
  await repo.commitPlaybackReport({ ...base, source: "emby", event: "timeupdate", order: 100, positionSeconds: 320 });
  const close = await repo.commitPlaybackReport({ ...base, source: "web", event: "close", order: 1, positionSeconds: 420 });
  expect(close.row?.positionTicks).toBe(420 * TICKS);
});

it("replays a legacy ordered Emby receipt without confusing it with an explicitly unnumbered receipt", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 320 * TICKS, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: now };
  const report = { item, source: "emby" as const, event: "timeupdate" as const, positionSeconds: 320,
    durationSeconds: 1200, session: "named", order: 10, now };
  const sessionState = { ...item, mediaNamespace: "movie" as const, source: "emby" as const, sessionId: "named",
    generation: 5, lastOrder: 10, terminal: false, resumed: true, retired: false, updatedAt: now };
  const retry = (fields: object) => evaluatePlaybackReportDecision({ existing, report, sessionState,
    writer: { ...sessionState, lastReceiptJson: JSON.stringify({ ...existing, event: report.event, ...fields }) } });
  expect(retry({})).toEqual({ result: { row: existing, wake: false } });
  expect(retry({ order: 10 })).toEqual({ result: { row: existing, wake: false } });
  for (const fields of [{ order: null }, { order: 9 }, { positionTicks: 75 * TICKS }]) {
    expect(retry(fields).result).toMatchObject({ ignored: "stale", wake: false });
  }
});

it("preserves a legacy terminal watch after a named Playing supplies its missing runtime", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 0, durationTicks: 0, played: true, playCount: 1, lastPlayedAt: now };
  const writer = { ...item, mediaNamespace: "movie" as const, source: "emby" as const, sessionId: "", generation: 5,
    lastOrder: null, terminal: true, resumed: false, updatedAt: now, lastReceiptJson: JSON.stringify({ ...existing, event: "ended" }) };
  const report = { item, source: "emby" as const, durationSeconds: 1200, now: "2026-12-27T12:01:00Z" };
  const probe = evaluatePlaybackReportDecision({ existing, writer, sessionState: null,
    report: { ...report, event: "start", positionSeconds: 0, session: "B" } });
  expect(probe.upsertRow).toEqual({ ...existing, durationTicks: 1200 * TICKS });
  const late = evaluatePlaybackReportDecision({ existing: probe.upsertRow!, writer, sessionState: null,
    report: { ...report, event: "timeupdate", positionSeconds: 60 } });
  expect(late.result).toEqual({ ignored: "stale", wake: false, row: probe.upsertRow });
  expect(late.upsertRow).toBeUndefined();
});

it("ignores a sessionless unordered web completion over a live anonymous Emby stream", async () => {
  const repo = new InMemoryWorkflowRepository();
  const report = { item, durationSeconds: 1200, now: "2026-12-27T12:00:00Z" };
  const saved = await repo.commitPlaybackReport({ ...report, source: "emby", event: "timeupdate", positionSeconds: 320 });
  const close = await repo.commitPlaybackReport({ ...report, source: "web", event: "ended", positionSeconds: 0 });
  expect(close).toEqual({ row: saved.row, wake: false, ignored: "stale" });
});

it("preserves a positive imported resume without a local writer from an isolated Emby EOF", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 320 * TICKS, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: now };
  const result = evaluatePlaybackReportDecision({ writer: null, sessionState: null, existing,
    report: { item, source: "emby", event: "ended", positionSeconds: 0, durationSeconds: 0, session: "late", now } });
  expect(result.result).toEqual({ row: existing, wake: false, ignored: "stale" });
  expect(result.upsertRow).toBeUndefined();
});

it("blocks a sessionless Web restart of someone else's progress but allows the owning session", async () => {
  const repo = new InMemoryWorkflowRepository();
  const report = { item, durationSeconds: 1200, source: "web" as const, now: "2026-12-27T12:00:00Z" };
  const saved = await repo.commitPlaybackReport({ ...report, session: "A", order: 1, event: "timeupdate", positionSeconds: 320 });
  const seek = { ...report, event: "seek" as const, positionSeconds: 0 };
  for (const positionSeconds of [0, 75, 1100]) {
    expect(await repo.commitPlaybackReport({ ...seek, positionSeconds })).toEqual({ row: saved.row, wake: false, ignored: "stale" });
  }
  expect((await repo.commitPlaybackReport({ ...seek, session: "A", order: 2 })).row?.positionTicks).toBe(0);
});

it("protects a stopped Emby resume from a legacy Web seek without a writer identity", async () => {
  const repo = new InMemoryWorkflowRepository();
  const base = { item, durationSeconds: 1200, now: "2026-12-27T12:00:00Z" };
  const saved = await repo.commitPlaybackReport({ ...base, source: "emby", session: "A", event: "stopped", positionSeconds: 320 });
  const reset = await repo.commitPlaybackReport({ ...base, source: "web", event: "seek", positionSeconds: 0 });
  expect(reset).toEqual({ row: saved.row, wake: false, ignored: "stale" });
});

it("an unowned seek cannot rewind an imported resume with or without an Emby start", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 320 * TICKS, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: now };
  for (const source of ["web", "emby"] as const) {
    const report = { item, source, session: source === "emby" ? "new" : undefined,
      event: "seek" as const, positionSeconds: source === "emby" ? 75 : 0, durationSeconds: 1200, now };
    const probe = evaluatePlaybackReportDecision({ existing, sessionState: null, writer: null,
      report: { ...report, event: "start", positionSeconds: 0 } });
    for (const sessionState of [null, probe.nextSession ?? null]) {
      const result = evaluatePlaybackReportDecision({ existing, sessionState, writer: null, report });
      expect(result.result).toEqual({ row: existing, ignored: "stale", wake: false });
      expect(result.upsertRow).toBeUndefined();
    }
  }
});

it("an empty writer left by sync invalidation cannot authorize a sessionless Web restart", async () => {
  const repo = new InMemoryWorkflowRepository();
  const now = "2026-12-27T12:00:00Z";
  const saved = { ...item, positionTicks: 320 * TICKS, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: now };
  await repo.upsertPlaybackProgress(saved);
  await repo.invalidatePlaybackWriters({ ...item, now });
  const result = await repo.commitPlaybackReport({ item, now, event: "seek", source: "web", positionSeconds: 0, durationSeconds: 1200 });
  expect(result).toEqual({ row: saved, wake: false, ignored: "stale" });
  expect(await repo.getPlaybackProgress(item)).toEqual(saved);
});

it("compares a foreign Web restart using the zero it would save, even for a short imported resume", () => {
  const now = "2026-12-27T12:00:00Z";
  const existing = { ...item, positionTicks: 10 * TICKS, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: now };
  const seek = evaluatePlaybackReportDecision({ existing, writer: null, sessionState: null,
    report: { item, source: "web", event: "seek", positionSeconds: 15, durationSeconds: 1200, now } });
  expect(seek.result).toEqual({ row: existing, ignored: "stale", wake: false });
  expect(seek.upsertRow).toBeUndefined();
});

it("an unowned Web seek cannot start a rewatch over a completed Emby writer", async () => {
  const repo = new InMemoryWorkflowRepository();
  const base = { item, durationSeconds: 1200, now: "2026-12-27T12:00:00Z" };
  const saved = await repo.commitPlaybackReport({ ...base, source: "emby", session: "A", event: "stopped", positionSeconds: 1200 });
  const reset = await repo.commitPlaybackReport({ ...base, source: "web", event: "seek", positionSeconds: 75 });
  expect(reset).toEqual({ row: saved.row, wake: false, ignored: "stale" });
});

it("rejects sessionless Web seeks over imported watched rows before and after invalidation", async () => {
  const repo = new InMemoryWorkflowRepository();
  const now = "2026-12-27T12:00:00Z";
  const saved = { ...item, positionTicks: 0, durationTicks: 1200 * TICKS, played: true, playCount: 1, lastPlayedAt: now };
  await repo.upsertPlaybackProgress(saved);
  for (const invalidate of [false, true]) {
    if (invalidate) await repo.invalidatePlaybackWriters({ ...item, now });
    const result = await repo.commitPlaybackReport({ item, now, event: "seek", source: "web", positionSeconds: 75, durationSeconds: 1200 });
    expect(result).toEqual({ row: saved, wake: false, ignored: "stale" });
  }
});
