import fc from "fast-check";
import { expect, it } from "vitest";
import { DEFAULT_ACCOUNT_ID as accountId } from "./domain.js";
import { InMemoryWorkflowRepository } from "./repository.js";
import { computeResumeFloorSeconds, PLAYBACK_TICKS_PER_SECOND as TICKS } from "./playback-thresholds.js";
import { handleVirtualEmbyRequest, ensureVirtualEmbyToken, setVirtualEmbyEnabled } from "./virtual-emby.js";

const movie = { accountId, mediaType: "movie", tmdbId: 550, seasonNumber: 1, episodeNumber: 1 } as const;
async function player() {
  const repository = new InMemoryWorkflowRepository();
  await repository.createAccount({ id: accountId, username: "owner", passwordHash: "unused", groupId: null,
    isOwner: true, createdAt: "2026-01-01T00:00:00Z" });
  await setVirtualEmbyEnabled(repository, true);
  const token = await ensureVirtualEmbyToken(repository, accountId);
  let clock = 1_800_000_000_000;
  async function request(path: string, body: Record<string, unknown>, method = "POST") {
    const response = await handleVirtualEmbyRequest({
      method, headers: new Headers({ "X-Emby-Token": token }), pathSegments: path.split("/"), query: new URLSearchParams(), body,
    }, { repository, now: () => new Date(clock += 1000).toISOString(), resolveDownloadLink: async () => { throw Error(); } });
    expect(response).toMatchObject({ status: path.startsWith("Sessions") ? 204 : 200 });
    return repository.getPlaybackProgress(movie);
  }
  const sample = (seconds: number, duration: number, extra: Record<string, unknown> = {}, phase = "Progress") =>
    request("Sessions/Playing/" + phase, { ItemId: "mov_550", PositionTicks: Math.round(seconds * TICKS),
      RunTimeTicks: duration * TICKS, ...extra });
  const mark = (played: boolean) => request("Users/me/PlayedItems/mov_550", {}, played ? "POST" : "DELETE");
  return { sample, mark };
}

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
    expect(await sample(floor, duration)).toMatchObject({ played: false, positionTicks: floor * TICKS });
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

it("enforces the unified 30s floor when seeking backward during a rewatch of a long film", async () => {
  const { sample, mark } = await player();
  await mark(true);
  expect(await sample(45, 7200, { PlaySessionId: "rewatch", SequenceNumber: 1 })).toMatchObject({
    played: false, playCount: 1, positionTicks: 45 * TICKS,
  });
  expect(await sample(29.99, 7200, { PlaySessionId: "rewatch", SequenceNumber: 2, EventName: "Seek" })).toMatchObject({
    played: false, playCount: 1, positionTicks: 45 * TICKS,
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
