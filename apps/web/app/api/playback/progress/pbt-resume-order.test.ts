import fc from "fast-check";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, PLAYBACK_TICKS_PER_SECOND as TICKS,
  computeResumeFloorSeconds,
} from "@media-track/workflow";
import { managedSession } from "../../../../lib/sync/v2-access";
import { continuation } from "../../../../lib/episode-continuation";
import { POST } from "./route";

vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../../lib/agent-api/auth", () => ({ verifyAgentApiToken: async () => true }));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => accountId,
  getWorkflowRepository: () => repo,
}));

let repo: InMemoryWorkflowRepository;
const wakeProgressSync = vi.fn();
const item = { accountId, tmdbId: 42, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 } as const;
const current = () => repo.getPlaybackProgress(item);
function reset() {
  repo = new InMemoryWorkflowRepository();
  wakeProgressSync.mockClear();
  Object.assign(repo, { [managedSession]: {
    signal: new AbortController().signal, partitionId: "home", attached: true,
    decision: async () => ({ access: { view: "cinema", role: "host" } }),
    wakeProgressSync,
  } });
}
beforeEach(reset);
async function report(event: string, positionSeconds: number, clientTimestampMs: number, extra: Record<string, unknown> = {}) {
  const response = await POST(new NextRequest("http://localhost/api/playback/progress", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ ...item, durationSeconds: 1440, event, positionSeconds, clientTimestampMs, clientSessionId: "first", ...extra }),
  }));
  expect(response.status).toBe(200);
  return response.json();
}

it("orders every event by the same session clock and accepts a fresh backward seek from either device", async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray(["pause", "close", "timeupdate", "seek", "ended"], { minLength: 5 }),
    fc.integer({ min: 30, max: 319 }), async (events, earlier) => {
      reset();
      await report("timeupdate", 320, 1000);
      for (const [i, event] of events.entries()) {
        expect(await report(event, earlier, i === 4 ? 1000 : 100 + i)).toMatchObject({
          ignored: "stale", positionTicks: 320 * TICKS, played: false,
        });
      }
      expect((await current())?.positionTicks).toBe(320 * TICKS);
      expect(wakeProgressSync).toHaveBeenCalledTimes(1);
      await report("seek", earlier, 1001);
      expect((await current())?.positionTicks).toBe(earlier * TICKS);
      await report("pause", 45, 1, { clientSessionId: "other" });
      expect((await current())?.positionTicks).toBe(45 * TICKS);
      expect((await report("close", 75, 999)).ignored).toBe("stale");
      expect((await current())?.positionTicks).toBe(45 * TICKS);
    }), { numRuns: 32, seed: 1225 });
});

it("a short E02 and startup noise never change the household E01 position, recency or last-played episode", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(1440, 7200, 400), fc.double({ min: 0, max: 1, noNaN: true }),
    async (durationSeconds, fraction) => {
      reset();
      const position = fraction * (computeResumeFloorSeconds(durationSeconds) - 0.001);
      await report("timeupdate", 320, 1, { durationSeconds });
      const previous = await current();
      for (const episodeNumber of [2, 1]) {
        for (const [i, event] of ["timeupdate", "pause", "close"].entries()) {
          const response = await report(event, position, i + 2, { durationSeconds, episodeNumber });
          expect(response.ignored).toBe("below_floor");
        }
      }
      const rows = await repo.listPlaybackProgress(accountId);
      expect(rows).toEqual([previous]);
      expect(continuation(rows, [])).toMatchObject({ episodeNumber: 1, mode: "resume", startSeconds: 320 });
      expect(wakeProgressSync).toHaveBeenCalledTimes(1);
    }), { numRuns: 32, examples: [[1440, 2 / 29.999], [7200, 1], [400, 1]] });
});

it("retains completion until an active 30s rewatch, blocks isolated close, and wakes only for meaningful boundaries", async () => {
  await report("timeupdate", 29.999, 1);
  expect(wakeProgressSync).not.toHaveBeenCalled();
  await report("timeupdate", 30, 2);
  for (let i = 3; i < 60; i++) await report("timeupdate", 30 + i, i);
  expect(wakeProgressSync).toHaveBeenCalledTimes(1);
  for (const [i, event] of ["pause", "seek", "close", "ended"].entries()) {
    await report(event, 90 + i, 60 + i);
    expect(wakeProgressSync).toHaveBeenCalledTimes(i + 2);
  }
  const watched = await current();
  expect(watched).toMatchObject({ played: true, playCount: 1, positionTicks: 0 });
  for (const trial of [0, 2, 3, 5, 14.99, 15, 20, 29.99]) {
    const res = await report("timeupdate", trial, 70 + Math.round(trial * 10), { clientSessionId: "probe_" + trial });
    expect(res.ignored).toBe("below_floor");
    expect(await current()).toEqual(watched);
  }
  // Isolated close on an already-played film must never open a rewatch even >= 30s.
  expect((await report("close", 120, 400, { clientSessionId: "orphan_close" })).ignored).toBe("stale");
  expect(await current()).toEqual(watched);
  expect(wakeProgressSync).toHaveBeenCalledTimes(5);
  const response = await report("timeupdate", 30, 500, { clientSessionId: "rewatch_ok" });
  expect(response).toMatchObject({ played: false, playCount: 1, positionTicks: 30 * TICKS, progressPercent: 2 });
  expect(continuation([response], [])).toMatchObject({ mode: "resume", startSeconds: 30 });
  expect(wakeProgressSync).toHaveBeenCalledTimes(6);
  await report("timeupdate", 31, 501, { clientSessionId: "rewatch_ok" });
  expect((await current())?.positionTicks).toBe(31 * TICKS);
  for (const [i, played] of [true, false, true, false].entries()) {
    await report("pause", 0, 520 + i, { played, applyToTitle: i >= 2, clientSessionId: "rewatch_ok" });
    expect(wakeProgressSync).toHaveBeenCalledTimes(i + 7);
  }
});

it("blocks late close/timeupdate/ended from retired session A even after >1,000 sessions replace it", async () => {
  await report("timeupdate", 120, 1, { clientSessionId: "sessionA" });
  for (let i = 1; i <= 1050; i++) {
    await report("timeupdate", 150 + (i % 60), 10 + i, { clientSessionId: `session_${i}` });
  }
  await report("timeupdate", 320, 2000, { clientSessionId: "sessionB" });
  expect((await current())?.positionTicks).toBe(320 * TICKS);
  for (const [ev, pos, ts] of [["close", 75, 9999], ["timeupdate", 500, 10000], ["ended", 1440, 10001]] as const) {
    expect((await report(ev, pos, ts, { clientSessionId: "sessionA" })).ignored).toBe("stale");
    expect(await current()).toMatchObject({ positionTicks: 320 * TICKS, played: false, playCount: 0 });
  }
  // Active session B CAN actively seek backward to 75s.
  await report("seek", 75, 2001, { clientSessionId: "sessionB" });
  expect(await current()).toMatchObject({ positionTicks: 75 * TICKS, played: false });
});

it("serializes the database write itself, releases after failure and never acknowledges a failed write", async () => {
  const write = repo.commitPlaybackReport.bind(repo);
  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(repo, "commitPlaybackReport").mockImplementationOnce(async entry => {
    await blocker;
    return write(entry);
  });
  const first = report("pause", 75, 1);
  await vi.waitFor(() => expect(spy).toHaveBeenCalled());
  const second = report("timeupdate", 320, 2);
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  expect((await current())?.positionTicks).toBe(320 * TICKS);
  wakeProgressSync.mockClear();
  spy.mockRejectedValueOnce(new Error("unavailable"));
  await expect(report("pause", 400, 3)).rejects.toThrow("unavailable");
  expect(wakeProgressSync).not.toHaveBeenCalled();
  expect(await report("pause", 400, 3)).toMatchObject({ positionTicks: 400 * TICKS });
  expect(wakeProgressSync).toHaveBeenCalledTimes(1);
});

it("does not interpret an ordinary false sample as a manual reset or accept a previous partition's beacon", async () => {
  await report("pause", 320, 100);
  const previous = await current();
  expect((await report("timeupdate", 2, 101, { played: false })).ignored).toBe("below_floor");
  expect(await current()).toEqual(previous);
  // Event-less legacy payload with played=false and positive position must be saved as progress, not treated as mark.
  const legacyRes = await POST(new NextRequest("http://localhost/api/playback/progress", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ ...item, durationSeconds: 1440, positionSeconds: 600, played: false, clientTimestampMs: 102, clientSessionId: "legacy" }),
  }));
  expect(legacyRes.status).toBe(200);
  expect(await current()).toMatchObject({ positionTicks: 600 * TICKS, played: false });
  const beacon = await POST(new NextRequest("http://localhost/api/playback/progress", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ ...item, positionSeconds: 700, event: "close", viewScope: "previous" }),
  }));
  expect(beacon.status).toBe(403);
  expect(await current()).toMatchObject({ positionTicks: 600 * TICKS, played: false });
  expect(wakeProgressSync).toHaveBeenCalledTimes(2);
});

it("keeps 30s on a backward web seek during a long-film rewatch and restarts to zero below floor", async () => {
  await report("ended", 1440, 1);
  await report("timeupdate", 45, 2, { clientSessionId: "rewatch" });
  await report("seek", 30, 3, { clientSessionId: "rewatch" });
  expect(await current()).toMatchObject({ played: false, playCount: 1, positionTicks: 30 * TICKS });
  await report("seek", 20, 4, { clientSessionId: "rewatch" });
  expect(await current()).toMatchObject({ played: false, playCount: 1, positionTicks: 0 });
});
