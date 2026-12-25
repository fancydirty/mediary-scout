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

it("uses the 90% finish and exact 15s rewatch boundary, counts each viewing once and honors PlayedItems", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 8000 }), fc.integer({ min: 0, max: 14999 }), async (duration, ms) => {
    const { sample, mark } = await player();
    const completed = await sample(duration * 0.9, duration);
    expect(completed).toMatchObject({ played: true, positionTicks: 0, playCount: 1 });
    expect(await sample(ms / 1000, duration)).toEqual(completed);
    expect(await sample(15, duration)).toMatchObject({ played: false, positionTicks: 15 * TICKS, playCount: 1 });
    expect(await sample(16, duration)).toMatchObject({ played: false, positionTicks: 16 * TICKS, playCount: 1 });
    expect(await sample(duration, duration, {}, "Stopped")).toMatchObject({ played: true, positionTicks: 0, playCount: 2 });
    expect(await mark(true)).toMatchObject({ played: true, positionTicks: 0, playCount: 2 });
    expect(await mark(false)).toMatchObject({ played: false, positionTicks: 0 });
  }), { numRuns: 50, examples: [[7200, 14999], [1440, 0], [1042, 0]] });
});

it("rejects late and duplicate reports only for the same ordered play session", async () => {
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
      expect(await sample(45, 7200, event(1, "infuse"))).toMatchObject({ played: false, positionTicks: 45 * TICKS });
    }), { numRuns: 24 });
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

it("keeps the 15s rewatch floor when seeking backward in the same rewatch session", async () => {
  const { sample, mark } = await player();
  await mark(true);
  expect(await sample(45, 7200, { PlaySessionId: "rewatch", SequenceNumber: 1 })).toMatchObject({
    played: false, playCount: 1, positionTicks: 45 * TICKS,
  });
  expect(await sample(20, 7200, { PlaySessionId: "rewatch", SequenceNumber: 2, EventName: "Seek" })).toMatchObject({
    played: false, playCount: 1, positionTicks: 20 * TICKS,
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
