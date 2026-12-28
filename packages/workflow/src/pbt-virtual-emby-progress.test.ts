import fc from "fast-check";
import { expect, it } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "./domain.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { computeResumeFloorSeconds, PLAYBACK_TICKS_PER_SECOND as TICKS } from "./playback-thresholds.js";
import { handleVirtualEmbyRequest, ensureVirtualEmbyToken, setVirtualEmbyEnabled, VirtualEmbyCatalogCache } from "./virtual-emby.js";

const movie = { accountId, mediaType: "movie", tmdbId: 550, seasonNumber: 1, episodeNumber: 1 } as const;
async function player() {
  const repository = new InMemoryWorkflowRepository();
  await repository.createAccount({ id: accountId, username: "owner", passwordHash: "unused", groupId: null,
    isOwner: true, createdAt: "2026-01-01T00:00:00Z" });
  await setVirtualEmbyEnabled(repository, true);
  const token = await ensureVirtualEmbyToken(repository, accountId);
  const catalogCache = new VirtualEmbyCatalogCache();
  const wakes: string[] = [];
  let clock = 1_800_000_000_000;
  async function request(path: string, body: Record<string, unknown>, method = "POST") {
    const response = await handleVirtualEmbyRequest({
      method, headers: new Headers({ "X-Emby-Token": token }), pathSegments: path.split("/"), query: new URLSearchParams(), body,
    }, { repository, catalogCache, onProgressBoundary: id => wakes.push(id),
      now: () => new Date(clock += 1000).toISOString(), resolveDownloadLink: async () => { throw Error(); } });
    expect(response).toMatchObject({ status: path.startsWith("Sessions") ? 204 : 200 });
    return repository.getPlaybackProgress(movie);
  }
  const sample = (seconds: number, duration: number, extra: Record<string, unknown> = {}, phase = "Progress") =>
    request("Sessions/Playing/" + phase, { ItemId: "mov_550", PositionTicks: Math.round(seconds * TICKS),
      RunTimeTicks: duration * TICKS, ...extra });
  const mark = (played: boolean) => request("Users/me/PlayedItems/mov_550", {}, played ? "POST" : "DELETE");
  return { sample, mark, changes: () => [catalogCache.currentVersion(accountId), wakes.length] };
}

it("Filmly: commits every forward checkpoint without Playing or sequence, including a reused Stopped id", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.integer({ min: 1, max: 180 }), { maxLength: 8 }),
    async (identified, steps) => {
      const { sample, changes } = await player();
      const session = identified ? { PlaySessionId: "filmly" } : {};
      let at = 4683;
      await sample(at, 10800, session, "Stopped");
      let writes = 1;
      for (const [n, step] of [151, ...steps, 1].entries()) {
        at += step;
        const phase = n === 0 || n === steps.length + 1 ? "Stopped" : "Progress";
        expect(await sample(at, 0, session, phase)).toMatchObject({ positionTicks: at * TICKS, played: false });
        writes++;
        expect(changes()).toEqual([writes, writes]);
      }
      for (const stale of [at, at - 1, 5, 0]) {
        expect(await sample(stale, 10800, session, "Stopped")).toMatchObject({ positionTicks: at * TICKS });
        expect(changes()).toEqual([writes, writes]);
      }
    }), { numRuns: 40, examples: [[true, [10, 12]], [false, [15, 10]]] });
});

it("Filmly: an unordered stop cannot rewind an active writer, revive a retired one or unwatch a film", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 30, max: 319 }), async low => {
    const { sample, changes } = await player();
    const a = { PlaySessionId: "A" }, b = { PlaySessionId: "B" };
    await sample(150, 7200, a, "Stopped");
    const active = await sample(320, 7200, b);
    const before = changes();
    for (const args of [a, b, {}, { PlaySessionId: "late" }, { PlaySessionId: "unseen", SequenceNumber: 1 }]) {
      expect(await sample(low, 7200, args, "Stopped")).toEqual(active);
    }
    for (const phase of ["Progress", "Stopped"]) {
      for (const at of [low, 500, 7200]) expect(await sample(at, 7200, a, phase)).toEqual(active);
    }
    expect(changes()).toEqual(before);
    expect(await sample(low, 7200, { ...b, EventName: "Seek" })).toMatchObject({ positionTicks: low * TICKS });
    const done = await sample(7200, 7200, b, "Stopped");
    expect(done).toMatchObject({ played: true, playCount: 1 });
    for (const at of [5, 30, 500]) expect(await sample(at, 7200, b, "Stopped")).toEqual(done);
    // The same id can start a natural rewatch. A running clock must reach
    // the floor, and closing during the probe still leaves the film watched.
    expect(await sample(5, 7200, b)).toEqual(done);
    expect(await sample(5, 7200, b, "Stopped")).toEqual(done);
    expect(await sample(29.99, 7200, b)).toEqual(done);
    expect(await sample(30, 7200, b)).toMatchObject({ played: false, playCount: 1, positionTicks: 30 * TICKS });
  }), { numRuns: 20 });
});

it("preserves the original resume time and recency on short Emby probes, including Stopped(0)", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 61, max: 8000 }), fc.integer({ min: 0, max: 999 }), async (duration, part) => {
    const { sample } = await player();
    const floor = computeResumeFloorSeconds(duration);
    const probe = floor * part / 1000;
    expect(await sample(probe, duration)).toMatchObject({ played: false, positionTicks: 0, playCount: 0 });
    const saved = await sample(duration / 2, duration);
    expect(saved).toMatchObject({ played: false, positionTicks: duration * TICKS / 2 });
    expect(await sample(probe, duration, { IsPaused: true })).toEqual(saved);
    expect(await sample(0, 0, {}, "Stopped")).toEqual(saved);
    expect(await sample(floor, duration)).toEqual(saved);
    expect(await sample(0, duration, {}, "")).toEqual(saved);
    expect(await sample(floor, duration, { EventName: "Seek" })).toMatchObject({ played: false, positionTicks: floor * TICKS });
  }), { numRuns: 60, examples: [[1440, 50], [400, 999], [61, 0]] });
});

it("uses the 90% finish and unified resume floor (30s for long films), counts each viewing once, ignores isolated close/stopped, and honors PlayedItems", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 8000 }), fc.integer({ min: 0, max: 999 }), async (duration, part) => {
    const { sample, mark } = await player();
    const floor = computeResumeFloorSeconds(duration);
    const belowFloor = Math.max(0, floor * part / 1000 - 0.001);
    const completed = await sample(duration * 0.9, duration);
    expect(completed).toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
    expect(await sample(belowFloor, duration)).toEqual(completed);
    expect(await sample(floor - 0.01, duration)).toEqual(completed);
    // Isolated Stopped on an already-played item never opens a rewatch cycle.
    expect(await sample(Math.max(floor, duration / 2), duration, {}, "Stopped")).toEqual(completed);
    expect(await sample(floor - 0.01, duration)).toEqual(completed);
    expect(await sample(floor, duration)).toMatchObject({ played: false, positionTicks: floor * TICKS, playCount: 1 });
    expect(await sample(floor + 1, duration)).toMatchObject({ played: false, positionTicks: (floor + 1) * TICKS, playCount: 1 });
    expect(await sample(duration, duration, {}, "Stopped")).toMatchObject({ played: true, positionTicks: 0, playCount: 2 });
    expect(await mark(true)).toMatchObject({ played: true, positionTicks: 0, playCount: 2 });
    expect(await mark(false)).toMatchObject({ played: false, positionTicks: 0 });
  }), { numRuns: 50, examples: [[7200, 999], [1440, 0], [400, 999], [1042, 0]] });
});

it("rejects late and duplicate reports both within the same session and from retired sessions after another session takes over", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("SequenceNumber", "ClientTimestampMs"), fc.integer({ min: 1, max: 99 }),
    async (field, old) => {
      const { sample } = await player();
      const event = (seq: number, id = "filmly") => ({ PlaySessionId: id, [field]: seq });
      const high = await sample(320, 7200, event(100));
      expect(await sample(75, 7200, event(old))).toEqual(high);
      expect(await sample(40, 7200, event(100), "Stopped")).toEqual(high);
      expect(await sample(80, 7200, event(101))).toMatchObject({ positionTicks: 80 * TICKS });
      const complete = await sample(6500, 7200, event(102));
      expect(await sample(0, 0, event(103), "Stopped")).toEqual(complete);
      expect(await sample(340, 7200, event(101))).toEqual(complete);
      expect(await sample(390, 7200, event(104))).toEqual(complete);
      // Brand new session takes over on a qualified >=30s rewatch sample.
      const infuse = await sample(45, 7200, event(1, "infuse"));
      expect(infuse).toMatchObject({ played: false, positionTicks: 45 * TICKS });
      // Retired session "filmly" cannot rewind, jump forward, or mark ended even with higher sequence numbers.
      expect(await sample(75, 7200, event(999, "filmly"), "Stopped")).toEqual(infuse);
      expect(await sample(500, 7200, event(1000, "filmly"))).toEqual(infuse);
      expect(await sample(7200, 7200, event(1001, "filmly"), "Stopped")).toEqual(infuse);
      // Active session "infuse" can still actively seek backward above floor.
      expect(await sample(35, 7200, event(2, "infuse"))).toMatchObject({ played: false, positionTicks: 35 * TICKS });
    }), { numRuns: 24 });
});

it("handles exact 90% boundary minus/plus 1 tick on long films", async () => {
  const { sample } = await player();
  const duration = 1440;
  const exact90Ticks = Math.round(duration * 0.9 * TICKS);
  expect(await sample((exact90Ticks - 1) / TICKS, duration, { PlaySessionId: "s1", SequenceNumber: 1 }))
    .toMatchObject({ played: false, playCount: 0 });
  expect(await sample(exact90Ticks / TICKS, duration, { PlaySessionId: "s1", SequenceNumber: 2 }))
    .toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
  expect(await sample((exact90Ticks + 1) / TICKS, duration, { PlaySessionId: "s1", SequenceNumber: 3 }))
    .toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
});

it("does not turn clips of up to one minute into continue-watching records", async () => {
  const { sample } = await player();
  for (const length of [30, 59, 60]) {
    expect(await sample(length - 1, length)).toMatchObject({ played: false, positionTicks: 0 });
  }
});

it("does not confuse an existing mid-film rewatch with permission to rewind on a fresh sub-floor probe", async () => {
  const { sample, mark } = await player();
  await mark(true);
  const prior = await sample(1800, 7200, { PlaySessionId: "rewatch" });
  expect(prior).toMatchObject({ played: false, playCount: 1, positionTicks: 1800 * TICKS });
  expect(await sample(20, 7200, { PlaySessionId: "probe" })).toEqual(prior);
  expect(await sample(31, 7200, { PlaySessionId: "probe" })).toMatchObject({ positionTicks: 31 * TICKS });
});

it("clears the active Emby checkpoint immediately on a sub-floor seek and keeps it cleared on stop", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 61, max: 9000 }), fc.integer({ min: 0, max: 999 }),
    async (duration, part) => {
      const { sample, changes } = await player();
      const seq = (SequenceNumber: number) => ({ PlaySessionId: "active", SequenceNumber });
      const floor = computeResumeFloorSeconds(duration);
      const target = floor * part / 1000;
      const from = Math.min(320, duration / 2);
      expect(await sample(from, duration, seq(1))).toMatchObject({ positionTicks: from * TICKS });
      const cleared = await sample(target, duration, { ...seq(2), EventName: "Seek" });
      const stopped = await sample(Math.min(target + 1, floor - 0.001), duration, seq(3), "Stopped");
      expect(cleared).toMatchObject({ positionTicks: 0, played: false, playCount: 0, durationTicks: duration * TICKS });
      expect(stopped).toEqual(cleared);
      expect(changes()).toEqual([2, 2]);
    }), { numRuns: 40, examples: [[7200, 0], [400, 999], [61, 500]] });
});

it("only the live writer's explicit 320s → Seek 5s → Stopped 6s clears the resume point", async () => {
  const { sample, changes } = await player();
  const seq = (PlaySessionId: string, SequenceNumber: number) => ({ PlaySessionId, SequenceNumber });
  const seek = { EventName: "Seek" };
  await sample(150, 7200, seq("old", 1));
  const saved = await sample(320, 7200, seq("live", 10));
  for (const id of ["old", "unstarted"]) {
    expect(await sample(5, 7200, { ...seq(id, 20), ...seek })).toEqual(saved);
    expect(await sample(6, 7200, seq(id, 21), "Stopped")).toEqual(saved);
  }
  expect(await sample(5, 7200, { ...seq("live", 9), ...seek })).toEqual(saved);
  expect(await sample(5, 7200, seq("live", 11))).toEqual(saved);
  expect(changes()).toEqual([2, 2]);
  const cleared = await sample(5, 7200, { ...seq("live", 12), ...seek });
  expect(await sample(5, 7200, { ...seq("live", 12), ...seek })).toEqual(cleared);
  const stopped = await sample(6, 7200, seq("live", 13), "Stopped");
  expect(stopped).toMatchObject({ positionTicks: 0, played: false, playCount: 0 });
  expect(cleared).toEqual(stopped);
  expect(await sample(320, 7200, seq("live", 11))).toEqual(cleared);
  expect(changes()).toEqual([3, 3]);
});

it("does not interpret missing or malformed Emby seek ticks as an explicit seek to zero", async () => {
  const { sample, changes } = await player();
  const id = { PlaySessionId: "active" };
  const saved = await sample(320, 7200, id);
  for (const PositionTicks of [undefined, null, "", " ", false, [], { toString: null }, -1, "invalid", 1.5, 1e20]) {
    expect(await sample(0, 7200, { ...id, EventName: "Seek", PositionTicks })).toEqual(saved);
  }
  expect(changes()).toEqual([1, 1]);
  expect(await sample(0, 7200, { ...id, EventName: "Seek", PositionTicks: "0" })).toMatchObject({ positionTicks: 0 });
});

it("does not mistake a forward seek clamped by a spurious clip duration for a restart", async () => {
  const { sample } = await player();
  const id = { PlaySessionId: "live" };
  const saved = await sample(320, 7200, id);
  expect(await sample(400, 10, { ...id, EventName: "Seek" })).toEqual(saved);
  expect(await sample(100, 7200, id)).toEqual(saved);
});

it("keeps the sequence watermark of a malformed seek without clearing or arming a rewind", async () => {
  const { sample, changes } = await player();
  const id = { PlaySessionId: "live" };
  const saved = await sample(320, 7200, { ...id, SequenceNumber: 10 });
  await sample(0, 7200, { ...id, SequenceNumber: 12, EventName: "Seek", PositionTicks: undefined });
  expect(await sample(5, 7200, { ...id, SequenceNumber: 11, EventName: "Seek" })).toEqual(saved);
  expect(await sample(100, 7200, id)).toEqual(saved);
  expect(changes()).toEqual([1, 1]);
});

it("replays only the original ordered restart target, with no new write or wake", async () => {
  const repo = new InMemoryWorkflowRepository();
  const base = { item: movie, source: "emby" as const, session: "A", durationSeconds: 7200, now: "2026-12-27T12:00:00Z" };
  await repo.commitPlaybackReport({ ...base, event: "timeupdate", positionSeconds: 320, order: 1 });
  const seek = { ...base, event: "seek" as const, order: 2, positionSeconds: 5 };
  const first = await repo.commitPlaybackReport(seek);
  expect(first.row?.positionTicks).toBe(0);
  expect(await repo.commitPlaybackReport({ ...seek, now: "2026-12-27T12:01:00Z" })).toEqual({ row: first.row, wake: false });
  for (const positionSeconds of [0, 6, 320]) {
    expect((await repo.commitPlaybackReport({ ...seek, positionSeconds })).ignored).toBe("stale");
  }
});

it("a paused Seek without position only records its sequence on a stopped writer", async () => {
  const { sample } = await player();
  const seq = (SequenceNumber: number) => ({ PlaySessionId: "reuse", SequenceNumber });
  const old = await sample(6500, 0, seq(10), "Stopped");
  await sample(0, 7200, { ...seq(11), EventName: "Seek", IsPaused: true, PositionTicks: undefined });
  expect(await sample(75, 7200, { ...seq(11), EventName: "Seek" })).toEqual(old);
  expect(await sample(75, 7200, { ...seq(12), EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
});

it("an unordered stop echoing the pre-seek position cannot restore the cleared checkpoint", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    await sample(320, 7200, id);
    const cleared = await sample(5, 7200, { ...id, EventName: "Seek" });
    expect(await sample(320, 7200, id, "Stopped")).toEqual(cleared);
    expect(await sample(45, 7200, id, "Stopped")).toMatchObject({ positionTicks: 45 * TICKS });
  }
});

it("retires an unnumbered malformed seek candidate when another writer takes over", async () => {
  const { sample } = await player();
  const old = { PlaySessionId: "old" };
  await sample(0, 7200, { ...old, EventName: "Seek", PositionTicks: undefined });
  const saved = await sample(320, 7200, { PlaySessionId: "live" });
  expect(await sample(100, 7200, old)).toEqual(saved);
});

it("a delayed pause cannot consume the first running clock after an explicit restart", async () => {
  for (const id of [{ PlaySessionId: "live" }, {}]) {
    const { sample } = await player();
    await sample(320, 7200, id);
    const cleared = await sample(5, 7200, { ...id, EventName: "Seek" });
    expect(await sample(100, 7200, { ...id, IsPaused: true })).toEqual(cleared);
    expect(await sample(320, 7200, { ...id, IsPaused: true })).toEqual(cleared);
    expect(await sample(30, 7200, id)).toMatchObject({ positionTicks: 30 * TICKS });
  }
});

it("an isolated competing stop or EOF cannot claim the live writer's cleared checkpoint", async () => {
  for (const flags of [{}, { PlaybackCompleted: true }]) {
    const { sample, changes } = await player();
    const a = { PlaySessionId: "A" };
    await sample(320, 7200, a);
    const cleared = await sample(5, 7200, { ...a, EventName: "Seek" });
    expect(await sample(100, 7200, { PlaySessionId: "B", ...flags }, "Stopped")).toEqual(cleared);
    expect(await sample(6, 7200, a, "Stopped")).toEqual(cleared);
    expect(changes()).toEqual([2, 2]);
  }
});

it("Filmly: a newer ordered seek can resume a cleared unfinished writer without Playing", async () => {
  const { sample } = await player();
  const seq = (SequenceNumber: number) => ({ PlaySessionId: "reuse", SequenceNumber });
  await sample(320, 7200, seq(1));
  await sample(5, 7200, { ...seq(2), EventName: "Seek" });
  await sample(6, 7200, seq(3), "Stopped");
  expect(await sample(31, 7200, { ...seq(4), EventName: "Seek" })).toMatchObject({ positionTicks: 31 * TICKS });
});

it("Filmly: Playing after stopping a cleared checkpoint does not authorize a tickless EOF", async () => {
  const { sample } = await player();
  const id = { PlaySessionId: "reuse" };
  await sample(320, 7200, id);
  const cleared = await sample(5, 7200, { ...id, EventName: "Seek" });
  await sample(6, 7200, id, "Stopped");
  await sample(0, 7200, id, "");
  expect(await sample(0, 7200, { ...id, PlaybackCompleted: true }, "Stopped")).toEqual(cleared);
});

it("Filmly: a new Playing may still advance beyond the pre-seek checkpoint on stop", async () => {
  const { sample } = await player();
  const a = { PlaySessionId: "A" }, b = { PlaySessionId: "B" };
  await sample(320, 7200, a);
  await sample(5, 7200, { ...a, EventName: "Seek" });
  await sample(0, 7200, b, "");
  expect(await sample(500, 7200, b, "Stopped")).toMatchObject({ positionTicks: 500 * TICKS });
});

it("a seek by the same owner does not retire a named player awaiting its first running sample", async () => {
  const { sample } = await player();
  const a = { PlaySessionId: "A" }, b = { PlaySessionId: "B" };
  await sample(320, 7200, a);
  await sample(0, 7200, b, "");
  await sample(5, 7200, { ...a, EventName: "Seek" });
  const next = await sample(400, 7200, b);
  expect(next?.positionTicks).toBe(400 * TICKS);
  expect(await sample(500, 7200, a, "Stopped")).toEqual(next);
});

it("Filmly: a late stop cannot restore a cleared closed checkpoint but its running clock can resume", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    await sample(320, 7200, id);
    const cleared = await sample(5, 7200, { ...id, EventName: "Seek" });
    await sample(6, 7200, id, "Stopped");
    expect(await sample(100, 7200, id, "Stopped")).toEqual(cleared);
    expect(await sample(30, 7200, id)).toMatchObject({ positionTicks: 30 * TICKS });
  }
});

it.each(["Progress", "Stopped"])("an old anonymous %s cannot displace a named writer after it seeks to the start", async phase => {
  const { sample } = await player();
  const a = { PlaySessionId: "A" };
  await sample(320, 7200, a);
  if (phase === "Stopped") await sample(5, 7200);
  const cleared = await sample(5, 7200, { ...a, EventName: "Seek" });
  expect(await sample(75, 7200, {}, phase)).toEqual(cleared);
  expect(await sample(320, 7200, {}, phase)).toEqual(cleared);
  expect(await sample(30, 7200, a)).toMatchObject({ positionTicks: 30 * TICKS });
});

it("clears below the rewatch floor and resumes at 30s without changing the play count", async () => {
  const { sample, mark } = await player();
  await mark(true);
  expect(await sample(45, 7200, { PlaySessionId: "rewatch", SequenceNumber: 1 })).toMatchObject({
    played: false, playCount: 1, positionTicks: 45 * TICKS,
  });
  expect(await sample(29.99, 7200, { PlaySessionId: "rewatch", SequenceNumber: 2, EventName: "Seek" })).toMatchObject({
    played: false, playCount: 1, positionTicks: 0,
  });
  expect(await sample(30, 7200, { PlaySessionId: "rewatch", SequenceNumber: 3, EventName: "Seek" })).toMatchObject({
    played: false, playCount: 1, positionTicks: 30 * TICKS,
  });
});

it("does not let a zero-runtime Emby start block a later positive runtime placeholder", async () => {
  const { sample } = await player();
  expect(await sample(1, 0, { PlaySessionId: "s1", SequenceNumber: 1 })).toBeNull();
  expect(await sample(1, 1200, { PlaySessionId: "s1", SequenceNumber: 2 })).toMatchObject({
    positionTicks: 0, durationTicks: 1200 * TICKS, played: false, playCount: 0, lastPlayedAt: "",
  });
  // Subsequent report omitting runtime uses the 1200s runtime (30s floor), not unknown-duration floor (15s).
  expect(await sample(16, 0, { PlaySessionId: "s1", SequenceNumber: 3 })).toMatchObject({
    positionTicks: 0, durationTicks: 1200 * TICKS, played: false,
  });
  // Also fills a pre-existing legacy zero-duration empty placeholder.
  const repository = new InMemoryWorkflowRepository();
  await repository.createAccount({ id: accountId, username: "owner", passwordHash: "unused", groupId: null,
    isOwner: true, createdAt: "2026-01-01T00:00:00Z" });
  await setVirtualEmbyEnabled(repository, true);
  const token = await ensureVirtualEmbyToken(repository, accountId);
  await repository.upsertPlaybackProgress({ ...movie, positionTicks: 0, durationTicks: 0, played: false, playCount: 0, lastPlayedAt: "" });
  const response = await handleVirtualEmbyRequest({
    method: "POST",
    headers: new Headers({ "X-Emby-Token": token }),
    pathSegments: ["Sessions", "Playing", "Progress"],
    query: new URLSearchParams(),
    body: { ItemId: "mov_550", PositionTicks: 1 * TICKS, RunTimeTicks: 1200 * TICKS, PlaySessionId: "legacy", SequenceNumber: 1 },
  }, { repository, now: () => "2026-01-01T00:00:01Z", resolveDownloadLink: async () => { throw Error(); } });
  expect(response).toMatchObject({ status: 204 });
  expect(await repository.getPlaybackProgress(movie)).toMatchObject({
    positionTicks: 0, durationTicks: 1200 * TICKS, played: false, lastPlayedAt: "",
  });
});

it("allows seeking back and stopping after an ordinary Emby progress report crosses 90%", async () => {
  const { sample } = await player();
  const finished = await sample(6550, 7200, { PlaySessionId: "s1", SequenceNumber: 10 });
  expect(finished).toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
  expect(await sample(3600, 7200, { PlaySessionId: "s1", SequenceNumber: 11 })).toMatchObject({
    played: false, positionTicks: 3600 * TICKS, playCount: 1,
  });
  expect(await sample(3600, 7200, { PlaySessionId: "s1", SequenceNumber: 12 }, "Stopped")).toMatchObject({
    played: false, positionTicks: 3600 * TICKS, playCount: 1,
  });
});

it("Filmly: preserves ordering through a rewatch probe and retires short stopped candidates on takeover", async () => {
  const { sample, changes } = await player();
  const seq = (id: string, n: number) => ({ PlaySessionId: id, SequenceNumber: n });
  const done = await sample(7200, 7200, seq("filmly", 10), "Stopped");
  expect(await sample(5, 7200, seq("filmly", 11))).toEqual(done);
  expect(await sample(500, 7200, seq("filmly", 10))).toEqual(done);
  expect(await sample(320, 7200, seq("filmly", 12))).toMatchObject({ played: false, positionTicks: 320 * TICKS });
  const before = changes();
  await sample(5, 7200, seq("probe", 10), "Stopped");
  await sample(75, 7200, seq("late", 10), "Stopped");
  expect(changes()).toEqual(before);
  const active = await sample(410, 7200, seq("other", 1));
  for (const id of ["probe", "late"]) {
    for (const n of [9, 11]) expect(await sample(500, 7200, seq(id, n))).toEqual(active);
  }
});

it("Filmly: wakes on ordered reopen, then coalesces further ordered ticks", async () => {
  const { sample, changes } = await player();
  const seq = (n: number) => ({ PlaySessionId: "one", SequenceNumber: n });
  await sample(320, 7200, seq(10), "Stopped");
  expect(await sample(400, 7200, seq(11))).toMatchObject({ positionTicks: 400 * TICKS });
  expect(changes()).toEqual([2, 2]);
  await sample(401, 7200, seq(12));
  expect(changes()).toEqual([3, 2]);
});

it("Filmly: accepts anonymous forward completion and an ordered stop after an anonymous backward seek", async () => {
  for (const flag of ["PlaybackCompleted", "Played"]) {
    const { sample } = await player();
    await sample(4683, 10800, {}, "Stopped");
    expect(await sample(10800, 10800, { [flag]: true }, "Stopped")).toMatchObject({ played: true, playCount: 1 });
  }
  const { sample } = await player();
  const prior = await sample(320, 7200, { SequenceNumber: 10 });
  expect(await sample(75, 7200, { SequenceNumber: 9 }, "Stopped")).toEqual(prior);
  expect(await sample(75, 7200, { SequenceNumber: 11 }, "Stopped")).toMatchObject({ positionTicks: 75 * TICKS });
});

it("Filmly: only a comparable sequence can rewind on stop, but the current writer can explicitly seek", async () => {
  const { sample } = await player();
  const session = { PlaySessionId: "one" };
  const prior = await sample(320, 7200, session);
  expect(await sample(75, 7200, { ...session, SequenceNumber: 1 }, "Stopped")).toEqual(prior);
  await sample(400, 7200, { ...session, SequenceNumber: 10 });
  const sought = await sample(75, 7200, { ...session, EventName: "Seek" });
  expect(sought).toMatchObject({ positionTicks: 75 * TICKS });
  expect(await sample(500, 7200, { ...session, SequenceNumber: 9 })).toEqual(sought);
});

it("Filmly: later short stops advance the watermark without changing a terminal checkpoint", async () => {
  const { sample, changes } = await player();
  const seq = (n: number) => ({ PlaySessionId: "one", SequenceNumber: n });
  const prior = await sample(320, 7200, seq(10), "Stopped");
  await sample(0, 7200, seq(20), "Stopped");
  expect(await sample(400, 7200, seq(15))).toEqual(prior);
  expect(changes()).toEqual([1, 1]);
  expect(await sample(420, 7200, seq(21))).toMatchObject({ positionTicks: 420 * TICKS });
});

it("Filmly: wakes once for reopening an ordered anonymous stream", async () => {
  const { sample, changes } = await player();
  await sample(320, 7200, { SequenceNumber: 10 }, "Stopped");
  await sample(400, 7200, { SequenceNumber: 11 });
  expect(changes()).toEqual([2, 2]);
  await sample(410, 7200, { SequenceNumber: 12 });
  expect(changes()).toEqual([3, 2]);
});

it("Filmly: preserves a newer probe watermark even when the previous checkpoint stays terminal", async () => {
  for (const id of [{ PlaySessionId: "ordered" }, {}]) {
    const { sample } = await player();
    const prior = await sample(320, 7200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(5, 7200, { ...id, SequenceNumber: 20 })).toEqual(prior);
    expect(await sample(400, 7200, { ...id, SequenceNumber: 15 })).toEqual(prior);
    const active = await sample(410, 7200, { ...id, SequenceNumber: 21 });
    expect(active?.positionTicks).toBe(410 * TICKS);
    const advanced = await sample(430, 7200, id);
    expect(advanced?.positionTicks).toBe(430 * TICKS);
    expect(await sample(500, 7200, { ...id, SequenceNumber: 19 }, "Stopped")).toEqual(advanced);
  }
});

it("Filmly: mixed-order stop, seek and completion respect the active writer and watched boundary", async () => {
  const session = { PlaySessionId: "mixed" };
  for (const flag of ["PlaybackCompleted", "Played"]) {
    const { sample } = await player();
    await sample(320, 7200, { ...session, SequenceNumber: 10 });
    expect(await sample(0, 0, { ...session, [flag]: true }, "Stopped")).toMatchObject({ played: true, playCount: 1 });
  }
  const { sample } = await player();
  await sample(6550, 7200, { ...session, SequenceNumber: 10 });
  expect(await sample(3600, 7200, { ...session, EventName: "Seek" })).toMatchObject({ positionTicks: 3600 * TICKS });
  const done = await sample(6550, 7200, { ...session, SequenceNumber: 11 });
  expect(await sample(0, 7200, session, "Stopped")).toEqual(done);
  expect(await sample(390, 7200, { ...session, SequenceNumber: 12 })).toEqual(done);
});

it("Filmly: a rejected rewind still records its first order for named and anonymous writers", async () => {
  for (const id of [{ PlaySessionId: "same" }, {}]) {
    const { sample, changes } = await player();
    const prior = await sample(320, 7200, id);
    expect(await sample(75, 7200, { ...id, SequenceNumber: 10 }, "Stopped")).toEqual(prior);
    expect(await sample(75, 7200, { ...id, SequenceNumber: 9 })).toEqual(prior);
    expect(changes()).toEqual([1, 1]);
  }
});

it("Filmly: handles a sequenced start followed by unsequenced progress and a paused explicit seek", async () => {
  const { sample, mark } = await player();
  const session = { PlaySessionId: "fresh" };
  const watched = await mark(true);
  expect(await sample(0, 7200, { ...session, SequenceNumber: 1 }, "")).toEqual({ ...watched, durationTicks: 7200 * TICKS });
  expect(await sample(30, 7200, session)).toMatchObject({ positionTicks: 30 * TICKS, played: false });
  const ahead = await sample(320, 7200, session);
  expect(ahead?.positionTicks).toBe(320 * TICKS);
  expect(await sample(75, 7200, { ...session, IsPaused: true })).toEqual(ahead);
  expect(await sample(75, 7200, { ...session, EventName: "Seek", IsPaused: true })).toMatchObject({ positionTicks: 75 * TICKS });
  const stopped = await sample(80, 7200, { ...session, SequenceNumber: 10 }, "Stopped");
  expect(await sample(0, 7200, { ...session, PlaybackCompleted: true, SequenceNumber: 11 }, "Stopped")).toEqual(stopped);
  await sample(90, 7200, { ...session, SequenceNumber: 12 });
  expect(await sample(0, 7200, { ...session, PlaybackCompleted: true, SequenceNumber: 13 }, "Stopped"))
    .toMatchObject({ played: true, playCount: 2 });
});

it("Filmly: resumes again after a numbered Playing and ignores retries at that first sequence", async () => {
  const { sample } = await player();
  const session = { PlaySessionId: "reuse" };
  await sample(0, 7200, { ...session, SequenceNumber: 1 }, "");
  await sample(320, 7200, session);
  await sample(320, 7200, session, "Stopped");
  expect(await sample(400, 7200, session)).toMatchObject({ positionTicks: 400 * TICKS });
  const stopped = await sample(420, 7200, session, "Stopped");
  expect(stopped?.positionTicks).toBe(420 * TICKS);
  expect(await sample(500, 7200, { ...session, SequenceNumber: 1 })).toEqual(stopped);
});

it("Filmly: an anonymous numbered Playing establishes order without creating a resume point", async () => {
  const { sample, changes } = await player();
  const placeholder = await sample(0, 7200, { SequenceNumber: 20 }, "");
  expect(await sample(400, 7200, { SequenceNumber: 15 })).toEqual(placeholder);
  expect(changes()).toEqual([1, 0]);
  expect(await sample(400, 7200, { SequenceNumber: 21 })).toMatchObject({ positionTicks: 400 * TICKS });
});

it("Filmly: accepts a newer runtime completing the saved position without treating a paused probe as rewatch", async () => {
  const { sample } = await player();
  const id = { PlaySessionId: "runtime" };
  await sample(6500, 0, { ...id, SequenceNumber: 10 }, "Stopped");
  expect(await sample(6500, 7200, { ...id, SequenceNumber: 11 }, "Stopped"))
    .toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
  const next = await player();
  const done = await next.sample(7200, 7200, id, "Stopped");
  await next.sample(5, 7200, id);
  expect(await next.sample(320, 7200, { ...id, IsPaused: true })).toEqual(done);
  expect(await next.sample(30, 7200, id)).toMatchObject({ played: false, positionTicks: 30 * TICKS });
});

it("Filmly: a live pending Playing can complete explicitly without ticks or order unless another writer owns the item", async () => {
  for (const flag of ["PlaybackCompleted", "Played"]) {
    const id = { PlaySessionId: "pending" };
    const { sample, changes } = await player();
    await sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
    expect(await sample(0, 0, { ...id, PositionTicks: undefined, [flag]: true }, "Stopped"))
      .toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
    expect(changes()).toEqual([2, 1]);

    const guarded = await player();
    const active = await guarded.sample(320, 1200, { PlaySessionId: "active" });
    await guarded.sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
    expect(await guarded.sample(0, 0, { ...id, PositionTicks: undefined, [flag]: true }, "Stopped")).toEqual(active);
    expect(guarded.changes()).toEqual([1, 1]);
  }
});

it("Filmly: a reopened watched writer accepts qualifying running progress without numbering every sample", async () => {
  const { sample, changes } = await player();
  const id = { PlaySessionId: "watched" };
  const done = await sample(1200, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
  expect(await sample(5, 1200, { ...id, SequenceNumber: 11 }, "")).toEqual(done);
  expect(await sample(60, 1200, { ...id, IsPaused: true })).toEqual(done);
  const resumed = await sample(60, 1200, id);
  expect(resumed).toMatchObject({ played: false, positionTicks: 60 * TICKS, playCount: 1 });
  expect(await sample(100, 1200, { ...id, SequenceNumber: 11 })).toEqual(resumed);
  expect(changes()).toEqual([2, 2]);
});

it("Filmly: a rejected paused rewatch probe advances only the watermark and keeps the running clock eligible", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 12, max: 19 }), async late => {
    const { sample, changes } = await player();
    const seq = (n: number) => ({ PlaySessionId: "watched", SequenceNumber: n });
    const done = await sample(1200, 1200, seq(10), "Stopped");
    expect(await sample(5, 1200, seq(11))).toEqual(done);
    expect(await sample(320, 1200, { ...seq(20), IsPaused: true })).toEqual(done);
    expect(await sample(60, 1200, seq(late))).toEqual(done);
    expect(await sample(60, 1200, seq(20))).toEqual(done);
    expect(changes()).toEqual([1, 1]);
    expect(await sample(60, 1200, seq(21))).toMatchObject({ played: false, positionTicks: 60 * TICKS, playCount: 1 });
  }), { numRuns: 10, examples: [[15]] });
});

it("Filmly: anonymous forward stops retain the initial Playing watermark for retries", async () => {
  const { sample, changes } = await player();
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  await sample(320, 1200, {}, "Stopped");
  const later = await sample(420, 1200, {}, "Stopped");
  expect(later).toMatchObject({ positionTicks: 420 * TICKS, played: false });
  expect(await sample(510, 1200, { SequenceNumber: 1 }, "Stopped")).toEqual(later);
  expect(await sample(320, 1200, {}, "Stopped")).toEqual(later);
  expect(changes()).toEqual([3, 2]);
});

it("Filmly: explicit start or a positive running clock reopens a reused watched id across mixed sequence modes", async () => {
  for (const [phase, at, numbered] of [["", 0, true], ["", 0, false], ["Progress", 5, false]] as const) {
    const { sample } = await player();
    const id = { PlaySessionId: "one" };
    await sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
    const done = await sample(1200, 1200, id, "Stopped");
    expect(await sample(0, 1200, id)).toEqual(done);
    expect(await sample(60, 1200, id)).toEqual(done);
    expect(await sample(at, 1200, numbered ? { ...id, SequenceNumber: 2 } : id, phase)).toEqual(done);
    const resumed = await sample(30, 1200, id);
    expect(resumed).toMatchObject({ played: false, positionTicks: 30 * TICKS });
    expect(await sample(400, 1200, { ...id, SequenceNumber: 1 })).toEqual(resumed);
  }
});

it("Filmly: pending ids cannot steal another writer's checkpoint with a tickless EOF or rewatch while paused", async () => {
  const id = { PlaySessionId: "pending" };
  for (const start of [id, { ...id, SequenceNumber: 1 }]) {
    const { sample } = await player();
    const active = await sample(320, 1200, { PlaySessionId: "other" });
    await sample(0, 1200, start, "");
    expect(await sample(0, 0, { ...id, PositionTicks: undefined, PlaybackCompleted: true }, "Stopped")).toEqual(active);
    const fresh = await player();
    const watched = { ...await fresh.mark(true), durationTicks: 1200 * TICKS };
    await fresh.sample(0, 1200, start, "");
    expect(await fresh.sample(320, 1200, { ...id, IsPaused: true, SequenceNumber: 3 })).toEqual(watched);
    expect(await fresh.sample(60, 1200, { ...id, SequenceNumber: 2 })).toEqual(watched);
    expect(await fresh.sample(60, 1200, { ...id, SequenceNumber: 4 })).toMatchObject({ positionTicks: 60 * TICKS });
  }
});

it("Filmly: anonymous mixed-order pauses and running samples cannot rewind without an explicit seek", async () => {
  const { sample } = await player();
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  const saved = await sample(320, 1200);
  expect(await sample(75, 1200, { IsPaused: true })).toEqual(saved);
  expect(await sample(75, 1200)).toEqual(saved);
  expect(await sample(75, 1200, { EventName: "Seek", IsPaused: true })).toMatchObject({ positionTicks: 75 * TICKS });
});

it("Filmly: reopened checkpoints ignore unnumbered delayed ticks and still accept explicit backward seeks", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    await sample(320, 1200, id, "Stopped");
    const resumed = await sample(420, 1200, id);
    expect(await sample(320, 1200, id)).toEqual(resumed);
    expect(await sample(320, 1200, { ...id, IsPaused: true })).toEqual(resumed);
    expect(await sample(75, 1200, { ...id, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: Playing is a probe, including on a threshold-crossed writer and a resumed checkpoint", async () => {
  const seq = (SequenceNumber: number) => ({ PlaySessionId: "one", SequenceNumber });
  const watched = await player();
  const done = await watched.sample(1100, 1200, seq(10));
  expect(await watched.sample(60, 1200, seq(11), "")).toEqual(done);
  expect(await watched.sample(60, 1200, seq(12), "Stopped")).toEqual(done);
  const resume = await player();
  const prior = await resume.sample(320, 1200, seq(10), "Stopped");
  expect(await resume.sample(320, 1200, seq(11), "")).toEqual(prior);
  expect(await resume.sample(75, 1200, { ...seq(12), EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
});

it("Filmly: a rejected first EOF cannot revive after another writer takes over", async () => {
  const { sample, changes } = await player();
  const active = await sample(320, 1200, { PlaySessionId: "A" });
  const b = { PlaySessionId: "B" };
  expect(await sample(0, 1200, { ...b, PlaybackCompleted: true }, "Stopped")).toEqual(active);
  const next = await sample(340, 1200, { PlaySessionId: "C" });
  expect(await sample(420, 1200, b, "Stopped")).toEqual(next);
  expect(changes()).toEqual([2, 2]);
});

it("Filmly: Playing flags never take ownership and a late runtime informs the next stop", async () => {
  for (const id of [{ PlaySessionId: "filmly" }, {}]) {
    const { sample, changes } = await player();
    const prior = await sample(320, 0, id);
    const learned = { ...prior, durationTicks: 1200 * TICKS };
    for (const flags of [{ IsPaused: true }, { EventName: "Seek" }, { Played: true }]) {
      expect(await sample(420, 1200, { ...id, ...flags }, "")).toEqual(learned);
      expect(changes()).toEqual([2, 1]);
    }
    expect(await sample(1100, 0, id, "Stopped")).toMatchObject({ played: true, playCount: 1 });
  }
});

it("Filmly: both streams require running progress after a terminal watch and ignore delayed pauses after crossing 90%", async () => {
  for (const id of [{ PlaySessionId: "filmly" }, {}]) {
    const { sample, changes } = await player();
    const finished = await sample(1100, 1200, id);
    expect(await sample(60, 1200, { ...id, IsPaused: true })).toEqual(finished);
    const closed = await sample(1200, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    const before = changes();
    expect(await sample(60, 1200, id)).toEqual(closed);
    expect(await sample(5, 1200, id)).toEqual(closed);
    expect(await sample(60, 1200, { ...id, IsPaused: true })).toEqual(closed);
    expect(changes()).toEqual(before);
    expect(await sample(60, 1200, id)).toMatchObject({ played: false, playCount: 1, positionTicks: 60 * TICKS });
  }
});

it("Filmly: a non-owning terminal id needs a new Playing before its clock can start a rewatch", async () => {
  const { sample } = await player();
  const done = await sample(1200, 1200, { PlaySessionId: "owner" }, "Stopped");
  const b = { PlaySessionId: "pending" };
  expect(await sample(120, 1200, b, "Stopped")).toEqual(done);
  expect(await sample(5, 1200, b)).toEqual(done);
  expect(await sample(60, 1200, b)).toEqual(done);
  await sample(0, 1200, b, "");
  expect(await sample(60, 1200, b)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
});

it("Filmly: a delayed pause cannot reopen a closed checkpoint", async () => {
  for (const id of [{ PlaySessionId: "filmly" }, {}]) {
    const { sample } = await player();
    const closed = await sample(320, 1200, id, "Stopped");
    expect(await sample(420, 1200, { ...id, IsPaused: true })).toEqual(closed);
    expect(await sample(430, 1200, id)).toMatchObject({ positionTicks: 430 * TICKS });
  }
});

it("Filmly: a seek while paused during a rewatch probe is not an active writer's seek", async () => {
  for (const id of [{ PlaySessionId: "named" }, {}]) {
    const { sample } = await player();
    const done = await sample(1200, 1200, id, "Stopped");
    expect(await sample(0, 1200, id, "")).toEqual(done);
    expect(await sample(60, 1200, { ...id, EventName: "Seek", IsPaused: true })).toEqual(done);
    expect(await sample(60, 1200, id)).toMatchObject({ played: false, playCount: 1, positionTicks: 60 * TICKS });
  }
});

it("Filmly: unidentified and named rewatch probes stop before 30s without reopening on delayed progress", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    const watched = await sample(1200, 1200, id, "Stopped");
    await sample(5, 1200, id);
    expect(await sample(5, 1200, id, "Stopped")).toEqual(watched);
    expect(await sample(60, 1200, id)).toEqual(watched);
    await sample(0, 1200, id, "");
    expect(await sample(60, 1200, id)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
  }
});

it("Filmly: a pause cannot reopen an unfinished checkpoint or a stopped short probe", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    for (const position of [5, 320]) {
      const { sample } = await player();
      const prior = await sample(position, 1200, id, "Stopped");
      expect(await sample(60, 1200, { ...id, IsPaused: true })).toEqual(prior);
      if (position === 5) continue; // A new start on an empty item can then save its first real pause.
      await sample(position, 1200, id, "");
      expect(await sample(420, 1200, { ...id, IsPaused: true })).toEqual(prior);
      expect(await sample(75, 1200, { ...id, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
    }
    const active = await player();
    await active.sample(1100, 1200, { ...id, SequenceNumber: 10 });
    await active.sample(60, 1200, { ...id, SequenceNumber: 11, IsPaused: true });
    expect(await active.sample(75, 1200, { ...id, SequenceNumber: 12, EventName: "Seek" }))
      .toMatchObject({ played: false, positionTicks: 75 * TICKS });
  }
});

it("Filmly: an earlier probe cannot survive a manual mark, and a fresh probe is independent", async () => {
  const { sample, mark, changes } = await player();
  await sample(0, 1200, { SequenceNumber: 100 }, "");
  const cleared = await mark(false);
  expect(await sample(320, 1200, {}, "Stopped")).toEqual(cleared);
  expect(await sample(320, 1200, { SequenceNumber: 101 }, "Stopped")).toEqual(cleared);
  expect(changes()).toEqual([2, 1]);
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  expect(await sample(320, 1200, {}, "Stopped")).toMatchObject({ positionTicks: 320 * TICKS });
});

it("Filmly: pause and seek without ownership cannot replace a checkpoint, even after a probe", async () => {
  for (const start of [true, false]) {
    const { sample } = await player();
    const active = { PlaySessionId: "owner" };
    const prior = await sample(320, 1200, active);
    for (const other of [{ PlaySessionId: "pending" }, {}]) {
      if (start) await sample(0, 1200, other, "");
      for (const at of [75, 425]) {
        expect(await sample(at, 1200, { ...other, IsPaused: true })).toEqual(prior);
        expect(await sample(at, 1200, { ...other, EventName: "Seek", IsPaused: true })).toEqual(prior);
      }
    }
    expect(await sample(75, 1200, { ...active, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a closed checkpoint needs forward evidence or an explicit seek after another start", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    const seq = (SequenceNumber: number) => ({ ...id, SequenceNumber });
    const prior = await sample(320, 1200, seq(10), "Stopped");
    await sample(0, 1200, seq(11), "");
    expect(await sample(75, 1200, seq(12))).toEqual(prior);
    expect(await sample(100, 1200, seq(13), "Stopped")).toEqual(prior);
    expect(await sample(75, 1200, { ...seq(14), EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a newer stop confirms equal-position completion with a learned runtime after a short stop", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    const seq = (SequenceNumber: number) => ({ ...id, SequenceNumber });
    await sample(6500, 0, seq(10), "Stopped");
    await sample(0, 7200, seq(11), "");
    const checkpoint = await sample(0, 0, seq(12), "Stopped");
    expect(checkpoint).toMatchObject({ played: false, durationTicks: 7200 * TICKS });
    expect(await sample(6500, 0, seq(13), "Stopped")).toMatchObject({ played: true, playCount: 1 });
  }
});

it("Filmly: a closed resume rejects a tickless completion after a probe until the clock advances", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    const prior = await sample(320, 1200, id, "Stopped");
    await sample(320, 1200, id, "");
    expect(await sample(0, 0, { ...id, PlaybackCompleted: true, PositionTicks: undefined }, "Stopped")).toEqual(prior);
    expect(await sample(420, 1200, id)).toMatchObject({ positionTicks: 420 * TICKS });
  }
});

it("Filmly: anonymous probes are retired on takeover and stop even when a different writer owns the movie", async () => {
  const { sample } = await player();
  await sample(320, 1200, { PlaySessionId: "A" });
  await sample(60, 1200, {}, "");
  const next = await sample(390, 1200, { PlaySessionId: "B" });
  expect(await sample(500, 1200)).toEqual(next);
  const done = await sample(1200, 1200, { PlaySessionId: "B" }, "Stopped");
  await sample(0, 1200, {}, "");
  expect(await sample(5, 1200, {}, "Stopped")).toEqual(done);
  expect(await sample(60, 1200)).toEqual(done);
});

it("Filmly: an anonymous claim following a mark retires other pending ids", async () => {
  const { sample, mark } = await player();
  await mark(false);
  await sample(0, 1200, { PlaySessionId: "B" }, "");
  await sample(0, 1200, {}, "");
  const claimed = await sample(320, 1200);
  expect(claimed?.positionTicks).toBe(320 * TICKS);
  expect(await sample(500, 1200, { PlaySessionId: "B" })).toEqual(claimed);
});

it("Filmly: after a manual mark a retired anonymous probe cannot rewatch without a fresh start", async () => {
  const { sample, mark } = await player();
  await sample(0, 1200, { SequenceNumber: 100 }, "");
  const watched = await mark(true);
  expect(await sample(320, 1200, { SequenceNumber: 101 })).toEqual(watched);
  expect(await sample(330, 1200)).toEqual(watched);
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  expect(await sample(60, 1200)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
});

it("Filmly: paused seeks in the credits cannot grant rewatch authority", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample, changes } = await player();
    const watched = await sample(1200, 1200, id, "Stopped");
    await sample(0, 1200, id, "");
    const seek = { ...id, IsPaused: true, EventName: "Seek" };
    expect(await sample(1100, 1200, seek)).toEqual(watched);
    expect(await sample(60, 1200, seek)).toEqual(watched);
    expect(changes()).toEqual([1, 1]);
    expect(await sample(60, 1200, id)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
  }
});

it("Filmly: a delayed positive short stop does not revoke the live writer's backward seek", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 29 }), fc.boolean(), async (seconds, named) => {
    const id = named ? { PlaySessionId: "active" } : {};
    const { sample, changes } = await player();
    const prior = await sample(320, 1200, id);
    expect(await sample(seconds, 1200, id, "Stopped")).toEqual(prior);
    expect(changes()).toEqual([1, 1]);
    expect(await sample(75, 1200, { ...id, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }), { numRuns: 20, examples: [[5, true], [5, false]] });
});

it("Filmly: a generation-zero probe cannot undo a manual unplayed mark with a seek", async () => {
  for (const id of [{ PlaySessionId: "new" }, {}]) {
    const { sample, mark } = await player();
    const cleared = await mark(false);
    await sample(0, 1200, id, "");
    expect(await sample(75, 1200, { ...id, IsPaused: true, EventName: "Seek" })).toEqual({ ...cleared, durationTicks: 1200 * TICKS });
    expect(await sample(90, 1200, id)).toMatchObject({ positionTicks: 90 * TICKS });
  }
});

it("Filmly: running tail samples do not authorize an unfinished rewatch after a fresh probe", async () => {
  for (const id of [{ PlaySessionId: "new" }, {}]) {
    const { sample } = await player();
    const watched = await sample(1200, 1200, id, "Stopped");
    await sample(0, 1200, id, "");
    expect(await sample(1100, 1200, id)).toEqual(watched);
    expect(await sample(60, 1200, { ...id, EventName: "Seek", IsPaused: true })).toEqual(watched);
    expect(await sample(75, 1200, id)).toMatchObject({ played: false, positionTicks: 75 * TICKS });
  }
});

it("Filmly: a retained start watermark cannot authenticate a later unnumbered receipt", async () => {
  const { sample, changes } = await player();
  const id = { PlaySessionId: "id" };
  await sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
  const current = await sample(320, 1200, id);
  expect(await sample(320, 1200, { ...id, SequenceNumber: 1 })).toEqual(current);
  expect(changes()).toEqual([2, 1]);
});

it("Filmly: a first real pause may save a fresh checkpoint with or without Playing", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    for (const start of [true, false]) {
      const { sample } = await player();
      if (start) await sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
      expect(await sample(320, 1200, { ...id, IsPaused: true })).toMatchObject({ positionTicks: 320 * TICKS });
    }
  }
});

it("Filmly: a rejected pause with runtime cannot reopen a terminal writer", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample } = await player();
    const saved = await sample(6500, 0, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(6500, 7200, { ...id, SequenceNumber: 11, IsPaused: true })).toEqual(saved);
    expect(await sample(75, 7200, { ...id, SequenceNumber: 12, EventName: "Seek" })).toEqual(saved);
  }
});

it("Filmly: a first sequence on delayed pause or clock records order without implying a backward seek", async () => {
  for (const id of [{ PlaySessionId: "one" }, {}]) {
    for (const IsPaused of [true, false]) {
      const { sample, changes } = await player();
      const prior = await sample(320, 1200, id);
      expect(await sample(75, 1200, { ...id, SequenceNumber: 10, IsPaused })).toEqual(prior);
      expect(await sample(410, 1200, { ...id, SequenceNumber: 9 })).toEqual(prior);
      expect(changes()).toEqual([1, 1]);
      expect(await sample(75, 1200, { ...id, SequenceNumber: 11, EventName: "Seek" }))
        .toMatchObject({ positionTicks: 75 * TICKS });
    }
  }
});

it("Filmly: a numbered but tickless completion cannot erase a closed unfinished checkpoint", async () => {
  for (const id of [{ PlaySessionId: "one" }, {}]) {
    const { sample, changes } = await player();
    const saved = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(0, 0, { ...id, SequenceNumber: 11, PlaybackCompleted: true, PositionTicks: undefined }, "Stopped"))
      .toEqual(saved);
    expect(changes()).toEqual([1, 1]);
    expect(await sample(420, 1200, { ...id, SequenceNumber: 12 })).toMatchObject({ positionTicks: 420 * TICKS });
    expect(await sample(0, 0, { ...id, SequenceNumber: 13, PlaybackCompleted: true, PositionTicks: undefined }, "Stopped"))
      .toMatchObject({ played: true, playCount: 1 });
  }
});

it("Filmly: takeover retires the active anonymous stream even if a later mark reuses its empty slot", async () => {
  const { sample, mark } = await player();
  await sample(320, 1200);
  await sample(410, 1200, { PlaySessionId: "other" });
  const watched = await mark(true);
  expect(await sample(5, 1200)).toEqual(watched);
  expect(await sample(60, 1200)).toEqual(watched);
  await sample(0, 1200, {}, "");
  expect(await sample(60, 1200)).toMatchObject({ positionTicks: 60 * TICKS, played: false });
});

it("Filmly: a second completion closes an armed probe without refreshing watched recency or waking sync", async () => {
  for (const id of [{ PlaySessionId: "named" }, {}]) {
    for (const stop of [{}, { PlaybackCompleted: true, PositionTicks: undefined }]) {
      const { sample, changes } = await player();
      const watched = await sample(1200, 1200, id, "Stopped");
      await sample(0, 1200, id, "");
      expect(await sample(1200, 1200, { ...id, ...stop }, "Stopped")).toEqual(watched);
      expect(await sample(60, 1200, id)).toEqual(watched);
      expect(changes()).toEqual([1, 1]);
    }
  }
});

it("Filmly: another equal stop closes a start probe and a paused seek cannot complete that probe", async () => {
  for (const id of [{ PlaySessionId: "same" }, {}]) {
    const { sample, changes } = await player();
    const prior = await sample(320, 1200, id, "Stopped");
    expect(await sample(320, 1200, id, "")).toEqual(prior);
    expect(await sample(1100, 1200, { ...id, EventName: "Seek", IsPaused: true })).toEqual(prior);
    expect(await sample(320, 1200, id, "Stopped")).toEqual(prior);
    expect(await sample(75, 1200, { ...id, EventName: "Seek" })).toEqual(prior);
    expect(changes()).toEqual([1, 1]);
  }
});

it("Filmly: an active below-floor seek permits the next qualifying playback clock, not later delayed ticks", async () => {
  for (const id of [{ PlaySessionId: "same" }, {}]) {
    const { sample } = await player();
    await sample(0, 1200, { ...id, SequenceNumber: 1 }, "");
    await sample(320, 1200, id);
    const cleared = await sample(5, 1200, { ...id, EventName: "Seek" });
    expect(cleared?.positionTicks).toBe(0);
    expect(await sample(29.99, 1200, id)).toEqual(cleared);
    expect(await sample(30, 1200, id)).toMatchObject({ positionTicks: 30 * TICKS });
    const resumed = await sample(60, 1200, id);
    expect(resumed?.positionTicks).toBe(60 * TICKS);
    expect(await sample(40, 1200, id)).toEqual(resumed);
  }
});

it("Filmly: an explicit sub-floor seek survives a repeated Playing until a running tick or close", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    for (const stopped of [true, false]) {
      const { sample } = await player();
      const prior = await sample(320, 1200, id, stopped ? "Stopped" : "Progress");
      if (stopped) await sample(320, 1200, id, "");
      const sought = await sample(5, 1200, { ...id, EventName: "Seek" });
      if (stopped) expect(sought).toEqual(prior);
      else expect(sought?.positionTicks).toBe(0);
      expect(await sample(320, 1200, id, "")).toEqual(sought);
      expect(await sample(30, 1200, id)).toMatchObject({ positionTicks: 30 * TICKS });
      await sample(320, 1200, id);
      await sample(5, 1200, { ...id, EventName: "Seek" });
      expect(await sample(5, 1200, id, "Stopped")).toMatchObject({ positionTicks: 0 });
      await sample(0, 1200, id, "");
      expect(await sample(30, 1200, id)).toMatchObject({ positionTicks: 30 * TICKS });
    }
  }
});

it("Filmly: a first anonymous short stop after a watched mark cannot authorize delayed progress", async () => {
  const { sample, mark } = await player();
  const done = await mark(true);
  expect(await sample(5, 1200, {}, "Stopped")).toEqual(done);
  expect(await sample(60, 1200)).toEqual(done);
});

it("Filmly: a fresh Playing supplies the missing runtime without changing the manual watched mark", async () => {
  for (const id of [{ PlaySessionId: "id" }, {}]) {
    const { sample, mark, changes } = await player();
    const done = await mark(true);
    const expected = { ...done, durationTicks: 1200 * TICKS };
    expect(await sample(0, 1200, id, "")).toEqual(expected);
    expect(await sample(16, 0, id)).toEqual(expected);
    expect(changes()).toEqual([2, 1]);
    expect(await sample(30, 0, id)).toMatchObject({ positionTicks: 30 * TICKS, played: false, playCount: 1 });
  }
});

it("Filmly: an anonymous candidate with Playing may rewatch after a named writer crosses 90%", async () => {
  const { sample } = await player();
  const watched = await sample(1100, 1200, { PlaySessionId: "named" });
  expect(await sample(60, 1200)).toEqual(watched);
  await sample(0, 1200, {}, "");
  expect(await sample(5, 1200)).toEqual(watched);
  expect(await sample(60, 1200, { IsPaused: true })).toEqual(watched);
  expect(await sample(60, 1200)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
});

it("Filmly: repeated anonymous stops cannot authorize one another after a manual mark", async () => {
  const { sample, mark } = await player();
  const cleared = await mark(false);
  for (const at of [320, 320, 420]) expect(await sample(at, 1200, {}, "Stopped")).toEqual(cleared);
  await sample(0, 1200, {}, "");
  expect(await sample(420, 1200, {}, "Stopped")).toMatchObject({ positionTicks: 420 * TICKS });
});

it("Filmly: a different id can supply a missing runtime without taking over on Playing", async () => {
  const { sample, changes } = await player();
  const prior = await sample(320, 0, { PlaySessionId: "A" }, "Stopped");
  const id = { PlaySessionId: "B" };
  expect(await sample(0, 1200, id, "")).toEqual({ ...prior, durationTicks: 1200 * TICKS });
  expect(changes()).toEqual([2, 1]);
  expect(await sample(1100, 0, id, "Stopped")).toMatchObject({ played: true, playCount: 1 });
});

it("Filmly: rejected anonymous actions do not authorize a later stop over a mark", async () => {
  for (const flags of [{ IsPaused: true }, { EventName: "Seek" }]) {
    const { sample, mark } = await player();
    const cleared = await mark(false);
    expect(await sample(75, 1200, flags)).toEqual(cleared);
    expect(await sample(320, 1200, {}, "Stopped")).toEqual(cleared);
  }
});

it("Filmly: a fresh anonymous running probe after a named completion can qualify without Playing", async () => {
  const { sample } = await player();
  const watched = await sample(1200, 1200, { PlaySessionId: "first" }, "Stopped");
  expect(await sample(0, 1200)).toEqual(watched);
  expect(await sample(5, 1200)).toEqual(watched);
  expect(await sample(60, 1200)).toMatchObject({ played: false, playCount: 1, positionTicks: 60 * TICKS });
});

it("Filmly: a registered anonymous session can finish a different writer's unfinished movie", async () => {
  const { sample } = await player();
  const prior = await sample(320, 1200, { PlaySessionId: "first" }, "Stopped");
  expect(await sample(1100, 1200, {}, "Stopped")).toEqual(prior);
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  expect(await sample(1100, 1200, {}, "Stopped")).toMatchObject({ played: true, playCount: 1 });
});

it("Filmly: an anonymous sequence is local to its stream and cannot rewind a live named session", async () => {
  for (const other of [{}, { SequenceNumber: 1 }]) {
    const { sample, changes } = await player();
    const owner = { PlaySessionId: "A" };
    const saved = await sample(320, 1200, owner);
    expect(await sample(75, 1200, other)).toEqual(saved);
    expect(changes()).toEqual([1, 1]);
    expect(await sample(75, 1200, { ...owner, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: Playing after an anonymous stop starts a new sequence scope", async () => {
  for (const first of [{}, { SequenceNumber: 1 }]) {
    const { sample } = await player();
    const saved = await sample(320, 1200, { SequenceNumber: 500 }, "Stopped");
    expect(await sample(0, 1200, first, "")).toEqual(saved);
    const next = await sample(370, 1200, { SequenceNumber: 2 });
    expect(next?.positionTicks).toBe(370 * TICKS);
    expect(await sample(420, 1200, { SequenceNumber: 1 })).toEqual(next);
  }
});

it("Filmly: a stop after an explicit seek below the floor can save the new clock once", async () => {
  for (const id of [{}, { PlaySessionId: "current" }]) {
    const { sample } = await player();
    await sample(320, 1200, id);
    await sample(5, 1200, { ...id, EventName: "Seek" });
    const saved = await sample(45, 1200, id, "Stopped");
    expect(saved?.positionTicks).toBe(45 * TICKS);
    expect(await sample(40, 1200, id, "Stopped")).toEqual(saved);
  }
});

it("Filmly: a stopped candidate needs Playing before it can replace a live writer", async () => {
  const { sample } = await player();
  const owner = await sample(320, 1200, { PlaySessionId: "A" });
  const b = { PlaySessionId: "B" };
  await sample(5, 1200, b, "Stopped");
  expect(await sample(400, 1200, b)).toEqual(owner);
  await sample(0, 1200, b, "");
  expect(await sample(400, 1200, b)).toMatchObject({ positionTicks: 400 * TICKS });
});

it("Filmly: an ordered anonymous takeover wakes once after its probe", async () => {
  const { sample, changes } = await player();
  await sample(120, 1200, { PlaySessionId: "owner" });
  await sample(0, 1200, { SequenceNumber: 1 }, "");
  await sample(150, 1200, { SequenceNumber: 2 });
  expect(changes()).toEqual([2, 2]);
  await sample(160, 1200, { SequenceNumber: 3 });
  expect(changes()).toEqual([3, 2]);
});

it("Filmly: a new named Playing after a closed writer can report explicit completion without ticks", async () => {
  const { sample } = await player();
  const stopped = await sample(320, 1200, { PlaySessionId: "owner" }, "Stopped");
  const done = { PlaybackCompleted: true, PositionTicks: undefined };
  expect(await sample(0, 1200, { ...done, PlaySessionId: "unknown" }, "Stopped")).toEqual(stopped);
  await sample(0, 1200, { PlaySessionId: "next", SequenceNumber: 1 }, "");
  expect(await sample(0, 1200, { ...done, PlaySessionId: "next" }, "Stopped")).toMatchObject({ played: true });
});

it("Filmly: a Playing before the owner closes cannot finish the later checkpoint", async () => {
  const { sample } = await player();
  const a = { PlaySessionId: "A" }, b = { PlaySessionId: "B" };
  await sample(320, 1200, a);
  await sample(0, 1200, b, "");
  const closed = await sample(350, 1200, a, "Stopped");
  expect(await sample(0, 1200, { ...b, PlaybackCompleted: true }, "Stopped")).toEqual(closed);
  await sample(0, 1200, {}, "");
  expect(await sample(75, 1200)).toEqual(closed);
  expect(await sample(380, 1200)).toMatchObject({ positionTicks: 380 * TICKS });
});

it("Filmly: a sub-floor seek alone cannot confirm EOF after a stop", async () => {
  const { sample } = await player();
  const prior = await sample(320, 1200, {}, "Stopped");
  await sample(0, 1200, {}, "");
  await sample(5, 1200, { EventName: "Seek" });
  expect(await sample(0, 1200, { PlaybackCompleted: true }, "Stopped")).toEqual(prior);
});

it("Filmly: repeated credits pauses keep the first watched time and the live writer's seek", async () => {
  const { sample, changes } = await player();
  const watched = await sample(1100, 1200);
  for (const n of [1, 2]) expect(await sample(1100, 1200, { SequenceNumber: n, IsPaused: true })).toEqual(watched);
  expect(changes()).toEqual([1, 1]);
  expect(await sample(75, 1200, { EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
});

it("Filmly: the owner's resumed clock invalidates a pending EOF tied to its old stop", async () => {
  const { sample } = await player();
  const a = { PlaySessionId: "A" }, b = { PlaySessionId: "B" };
  await sample(320, 1200, a, "Stopped");
  await sample(0, 1200, b, "");
  await sample(420, 1200, a);
  const next = await sample(450, 1200, a, "Stopped");
  expect(await sample(0, 1200, { ...b, PlaybackCompleted: true }, "Stopped")).toEqual(next);
});

it("Filmly: a moving probe can fill missing runtime without Playing or a new sync boundary", async () => {
  const { sample, changes } = await player();
  const first = await sample(320, 0);
  expect(await sample(5, 1200)).toEqual({ ...first, durationTicks: 1200 * TICKS });
  expect(changes()).toEqual([2, 1]);
  expect(await sample(1100, 0, {}, "Stopped")).toMatchObject({ played: true });
});

it("Filmly: a post-stop moving probe can supply a missing runtime without reopening the slot", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample, changes } = await player();
    const first = await sample(320, 0, id, "Stopped");
    const learned = { ...first, durationTicks: 1200 * TICKS };
    expect(await sample(5, 1200, id)).toEqual(learned);
    expect(await sample(60, 0, id)).toEqual(learned);
    expect(changes()).toEqual([2, 1]);
    expect(await sample(1100, 0, id, "Stopped")).toMatchObject({ played: true });
  }
});

it("Filmly: an explicit newer seek can reopen the current unfinished writer without Playing", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const stop = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    const seek = { ...id, EventName: "Seek" };
    expect(await sample(75, 1200, { ...seek, SequenceNumber: 9 })).toEqual(stop);
    expect(await sample(75, 1200, { ...seek, SequenceNumber: 11 })).toMatchObject({ positionTicks: 75 * TICKS });
    const done = await sample(1200, 1200, { ...id, SequenceNumber: 12 }, "Stopped");
    expect(await sample(75, 1200, { ...seek, SequenceNumber: 13 })).toEqual(done);
  }
});

it("Filmly: a rejected clock advances order but does not consume an ordered seek after stop", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const stop = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(75, 1200, { ...id, SequenceNumber: 11 })).toEqual(stop);
    const seek = { ...id, EventName: "Seek" };
    expect(await sample(75, 1200, { ...seek, SequenceNumber: 11 })).toEqual(stop);
    expect(await sample(75, 1200, { ...seek, SequenceNumber: 12 })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a rejected pause in the same unfinished runtime only consumes the sequence number", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const stop = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(320, 1200, { ...id, SequenceNumber: 11, IsPaused: true })).toEqual(stop);
    expect(await sample(75, 1200, { ...id, EventName: "Seek", SequenceNumber: 12 })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a rejected EOF cannot revoke the current writer's newer ordered seek", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const stop = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(0, 1200, { ...id, SequenceNumber: 11, PlaybackCompleted: true }, "Stopped")).toEqual(stop);
    expect(await sample(75, 1200, { ...id, EventName: "Seek", SequenceNumber: 12 })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: ignored regressing stops cannot revoke a newer seek on the current unfinished writer", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const stop = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(100, 1200, { ...id, SequenceNumber: 11 }, "Stopped")).toEqual(stop);
    expect(await sample(75, 1200, { ...id, EventName: "Seek", SequenceNumber: 12 })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a rejected stop over a closed checkpoint keeps order, but a stop after Playing closes its probe", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    for (const at of [0, 5, 75, 320]) {
      const { sample, changes } = await player();
      const saved = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
      expect(await sample(at, 1200, { ...id, SequenceNumber: 11 }, "Stopped")).toEqual(saved);
      expect(await sample(60, 1200, { ...id, SequenceNumber: 11, EventName: "Seek" })).toEqual(saved);
      expect(changes()).toEqual([1, 1]);
      expect(await sample(75, 1200, { ...id, SequenceNumber: 12, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
      const next = await sample(320, 1200, id, "Stopped");
      await sample(0, 1200, id, "");
      expect(await sample(at, 1200, id, "Stopped")).toEqual(next);
      expect(await sample(60, 1200, { ...id, EventName: "Seek" })).toEqual(next);
    }
  }
});

it("Filmly: a rejected tickless EOF after a short seek leaves the current writer eligible for a newer seek", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const saved = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(5, 1200, { ...id, SequenceNumber: 11, EventName: "Seek" })).toEqual(saved);
    expect(await sample(0, 1200, { ...id, SequenceNumber: 12, PlaybackCompleted: true }, "Stopped")).toEqual(saved);
    expect(await sample(75, 1200, { ...id, SequenceNumber: 13, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: a credits pause does not revoke ordered seeks for a genuinely unfinished checkpoint", async () => {
  for (const id of [{ PlaySessionId: "A" }, {}]) {
    const { sample } = await player();
    const saved = await sample(320, 1200, { ...id, SequenceNumber: 10 }, "Stopped");
    expect(await sample(1100, 1200, { ...id, SequenceNumber: 11, IsPaused: true })).toEqual(saved);
    expect(await sample(75, 1200, { ...id, SequenceNumber: 12, EventName: "Seek" })).toMatchObject({ positionTicks: 75 * TICKS });
  }
});

it("Filmly: an unfinished short trial without a checkpoint can continue on a reused id without Playing", async () => {
  for (const id of [{}, { PlaySessionId: "A" }]) {
    const { sample } = await player();
    await sample(5, 1200, id, "Stopped");
    expect(await sample(45, 1200, id, "Stopped")).toMatchObject({ positionTicks: 45 * TICKS });
    expect(await sample(60, 1200, id)).toMatchObject({ positionTicks: 60 * TICKS });
  }
});

it("Filmly: anonymous rewatch after a named completion needs a clock or a new Playing", async () => {
  const { sample } = await player();
  const done = await sample(1200, 1200, { PlaySessionId: "A" }, "Stopped");
  expect(await sample(60, 1200)).toEqual(done);
  expect(await sample(5, 1200)).toEqual(done);
  expect(await sample(60, 1200)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
});

it("Filmly: an anonymous late sample cannot reset a manual watched mark", async () => {
  const { sample, mark } = await player();
  const saved = await mark(true);
  expect((await sample(60, 1200))?.played).toBe(true);
  expect(await sample(5, 1200)).toMatchObject({ played: true, lastPlayedAt: saved?.lastPlayedAt });
  expect(await sample(60, 1200)).toMatchObject({ played: false, positionTicks: 60 * TICKS });
});

it("Filmly: a fresh named start after a manual reset can explicitly complete without a position", async () => {
  const { sample, mark } = await player();
  const early = { PlaySessionId: "early" };
  await sample(0, 1200, early, "");
  const saved = await mark(false);
  const finish = { PositionTicks: undefined, PlaybackCompleted: true };
  expect(await sample(0, 1200, { ...early, ...finish }, "Stopped")).toEqual(saved);
  expect(await sample(0, 1200, { PlaySessionId: "other", ...finish }, "Stopped")).toEqual(saved);
  await sample(0, 1200, { PlaySessionId: "B" }, "");
  expect(await sample(0, 1200, { PlaySessionId: "B", ...finish }, "Stopped")).toMatchObject({ played: true });
});

it("Filmly: distinguishes moving and paused credit seeks after restarting the same slot", async () => {
  for (const id of [{}, { PlaySessionId: "A" }]) {
    const { sample } = await player();
    const prior = await sample(320, 1200, id, "Stopped");
    await sample(320, 1200, id, "");
    expect(await sample(1100, 1200, { ...id, EventName: "Seek", IsPaused: true })).toEqual(prior);
    expect(await sample(1100, 1200, { ...id, EventName: "Seek", IsPaused: false })).toMatchObject({ played: true });
  }
});
