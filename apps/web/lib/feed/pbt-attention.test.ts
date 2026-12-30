import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { createEpisodeStates, DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, movieAnchorSeason, type NotificationEvent } from "@media-track/workflow";
import { getActivityView } from "../activity-view";
import { buildFeedTimelineDays } from "./feed-server-data";
import { closedNotices, deviceInventory } from "./inventory";
import { notificationGroups } from "../notifications-seen";
import { loadPrimaryMobileSettings } from "../sync/mobile-snapshots";
import { MOBILE_FEED_DIGEST_SETTING_KEY, parseMobileFeedDigest } from "@media-track/workflow/sync";

vi.mock("server-only", () => ({}));
const at = (time: string) => "2026-12-" + time + "+08:00";
const old = at("28T08:00:00"), now = Date.parse(at("29T10:00:00"));
const createdAt = at("25T19:00:00");
const movie = { type: "movie" as const, title: "沙丘2", id: "tmdb_movie_693134", tmdbId: 693134, originalTitle: "Dune", year: 2024, aliases: [] };
const notice: NotificationEvent = { id: "attempt", kind: "transfer_failed", workflowRunId: "attempt", createdAt, connectedStorageId: "uc",
  title: "沙丘2", body: "获取失败", trigger: "user", report: { titleName: "沙丘2", tmdbId: movie.tmdbId, mediaType: "movie",
    seasonLabel: null, status: "failed", realMissing: [], newlyObtained: [], lines: ["获取失败"] } };

it("P4.5 shows one numbered miss in the bell, timeline and phone digest, including previous generic reports", async () => {
  const repo = new InMemoryWorkflowRepository();
  const line = "第 31–32 集暂未找到可用资源 · 将持续尝试";
  for (const raw of [line, "暂未找到可用资源 · 将持续尝试"]) {
    const n: NotificationEvent = { ...notice, kind: "no_coverage", trigger: "scheduled", title: "广州风云",
      report: { titleName: "广州风云", seasonLabel: "第 1 季", mediaType: "tv", tmdbId: 123,
        status: "no_coverage", realMissing: ["E31", "E32"], newlyObtained: [], lines: [raw] } };
    vi.spyOn(repo, "listNotifications").mockResolvedValue([n]);
    const view = await getActivityView({ repository: repo, accountId });
    expect(view.recentCompleted[0]?.summary).toBe(line);
    const days = buildFeedTimelineDays({ nowMs: now, trackedStates: [], notifications: [n] });
    expect(days.flatMap(d => d.attention)[0]).toMatchObject({ summary: line, missingBadge: null, missingRanges: [], agentLines: [line] });
    const settings = await loadPrimaryMobileSettings(repo, accountId, undefined, now);
    expect(parseMobileFeedDigest(settings.get(MOBILE_FEED_DIGEST_SETTING_KEY))?.attention[0]?.summary).toBe(line);
  }
});

async function setup() {
  const repo = new InMemoryWorkflowRepository();
  for (const provider of ["uc", "guangya"]) await repo.upsertConnectedStorage({ accountId, provider, providerUid: "a", id: provider, createdAt,
    payload: provider === "uc" ? { cookie: "test" } : { accessToken: "a", refreshToken: "b" } });
  const season = movieAnchorSeason({ titleId: movie.id, qualityPreference: "4K", storageDirectoryId: "dir" });
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "guangya", season, title: movie,
    workflowRun: { id: "first", kind: "movie_init", trackedSeasonId: season.id, status: "succeeded", startedAt: createdAt, finishedAt: createdAt, auditEvents: [] },
    episodes: createEpisodeStates({ ...season, trackedSeasonId: season.id }).map(e => ({ ...e, obtained: true, verifiedFileIds: ["good"] })),
    decisions: [], resourceSnapshots: [], transferAttempts: [], notifications: [] });
  const copy = { storageId: "guangya", fileIds: ["good"], episodeCode: "S01E01", trackedSeasonId: season.id, runId: "first",
    quality: "4K", sizeBytes: 3000000000, recordedAt: "2026-11-28T20:00:00+08:00" };
  await repo.upsertEpisodeCopies([copy]);
  return { repo, copy };
}

it("retains historical UC failure, clears only ordinary satisfied action, never trusts a tombstone or frozen drive", async () => {
  const { repo, copy } = await setup();
  const n = { ...notice };
  vi.spyOn(repo, "listNotifications").mockImplementation(async () => [n]);
  const activity = async () => (await getActivityView({ repository: repo, accountId })).recentCompleted[0]!;
  expect(await activity()).toMatchObject({ status: "failed", createdAt, resolved: true });
  const trackedStates = await repo.listTrackedSeasonStates(accountId);
  const inventory = deviceInventory(trackedStates, await repo.listConnectedStorages(accountId), [copy]);
  const days = buildFeedTimelineDays({ nowMs: now, trackedStates, notifications: [n], inventory });
  expect(days.find(d => d.dateIso === "2026-12-25")?.attention[0]).toMatchObject({ resolved: true, createdAt });
  n.report = { ...notice.report!, replaceContext: { requestId: "r" } };
  expect((await activity()).resolved).not.toBe(true);
  await repo.upsertEpisodeCopies([{ ...copy, recordedAt: old }]);
  expect((await activity()).resolved).not.toBe(true); // wrong target
  n.report = { ...notice.report!, intent: "explicit" };
  expect((await activity()).resolved).not.toBe(true);
  n.report = notice.report!;
  await repo.upsertEpisodeCopies([{ ...copy, fileStatus: "missing_on_drive" }]);
  expect((await activity()).resolved).not.toBe(true);
  await repo.upsertEpisodeCopies([{ ...copy, fileStatus: "present" }]);
  await repo.setConnectedStorageStatus("guangya", "frozen", "expired", old);
  expect((await activity()).resolved).not.toBe(true);
  expect((await getActivityView({ repository: repo, accountId })).frozenDrives).toHaveLength(1);
});

it("tracks the same authenticated secondary-drive inventory as playback, including remote proxy limits", async () => {
  const { repo, copy } = await setup();
  const tracked = await repo.listTrackedSeasonStates(accountId);
  const storages = await repo.listConnectedStorages(accountId);
  const second = { ...copy, storageId: "uc", fileIds: ["second"] };
  const missing = { ...copy, fileStatus: "missing_on_drive" as const };
  expect(deviceInventory(tracked, storages, [missing, second], true).meets(notice)).toBe(true);
  expect(deviceInventory(tracked, storages, [missing, second], false).meets(notice)).toBe(false);
  expect(deviceInventory(tracked, storages, [missing, { ...second, storageId: "other" }]).meets(notice)).toBe(false);
  const explicit = { ...notice, report: { ...notice.report!, intent: "explicit" as const } };
  expect(deviceInventory(tracked, storages, [second]).meets(explicit)).toBe(false);
  expect(deviceInventory(tracked, storages, [{ ...second, recordedAt: old }]).meets(explicit)).toBe(true);
});

it("keeps a same-day explicit miss separate from an ordinary acquisition and honors withdrawal", async () => {
  const { repo, copy } = await setup();
  const trackedStates = await repo.listTrackedSeasonStates(accountId);
  const inventory = deviceInventory(trackedStates, await repo.listConnectedStorages(accountId), [copy]);
  const arrival = { ...notice, id: "acquired", workflowRunId: "acquired", kind: "movie_obtained",
    connectedStorageId: "guangya", createdAt: at("25T18:00:00"), report: { ...notice.report!, status: "acquired" as const } };
  const specific = { ...notice, report: { ...notice.report!, replaceContext: { requestId: "r", messageId: "r" } } };
  const day = () => buildFeedTimelineDays({ nowMs: now, trackedStates, inventory, notifications: [specific, arrival] })
    .find(d => d.dateIso === "2026-12-25")!;
  expect(day().landed[0]?.createdAt).toBe(arrival.createdAt);
  expect(day().attention).toHaveLength(1);
  expect(day().attention[0]?.resolved).not.toBe(true);
  Object.assign(specific.report.replaceContext, { withdrawn: true });
  expect(day().attention[0]).toMatchObject({ resolved: true, summary: "换源请求已撤回" });
});

it("retires a withdrawn or superseded request without completing an unrelated target", async () => {
  const first = { ...notice, report: { ...notice.report!, replaceContext: { requestId: "old", messageId: "m1" } } };
  const later = { ...notice, id: "later", createdAt: at("29T08:00:00"), report: { ...notice.report!,
    replaceContext: { requestId: "new", requestedAt: Date.parse(at("29T07:00:00")) } } };
  const { repo } = await setup();
  const original = await closedNotices(repo, accountId, [{ ...later, connectedStorageId: "guangya" }, first]);
  expect(original.has(first.id)).toBe(false);
  expect((await closedNotices(repo, accountId, [first, later])).get(first.id)).toBe("已由后续请求接手");
  vi.spyOn(repo, "getUserMessage").mockResolvedValue({ status: "withdrawn" } as Awaited<ReturnType<typeof repo.getUserMessage>>);
  expect((await closedNotices(repo, accountId, [first, later])).get(first.id)).toBe("换源请求已撤回");
});

it("orders absolute instants before splitting Shanghai days and keeps pending items outside of history", () => {
  const rows = ["2026-12-28T22:00:00Z", createdAt, "2026-12-29T08:00:00+08:00", at("25T17:00:00")].map((stamp, i) =>
    ({ workflowRunId: String(i), createdAt: stamp, title: "记录", status: i === 3 ? "failed" as const : "acquired" as const,
      sizeText: null, seasonLabel: null, posterPath: null, addedRanges: [], missingRanges: [], driveLabels: [] }));
  fc.assert(fc.property(fc.shuffledSubarray(rows, { minLength: 4 }), input => {
    const inbox = notificationGroups(input, now, 0, 0);
    expect(inbox.pending.map(x => x.workflowRunId)).toEqual(["3"]);
    expect(inbox.history.map(g => g.label)).toEqual(["今天", "12月25日"]);
    expect(inbox.history.flatMap(g => g.items.map(x => x.workflowRunId))).toEqual(["2", "0", "1"]);
    const seen = notificationGroups(input, now, now, now);
    expect(seen.unread).toBe(0);
    expect(seen.pending).toHaveLength(1);
    expect(seen.history).toHaveLength(0);
    expect(notificationGroups(input.map(r => ({ ...r, resolved: true })), now, 0, 0).pending).toHaveLength(0);
  }), { numRuns: 30 });
});

it("skips unaired future seasons when checking unscoped ordinary TV demand", async () => {
  const { demandMet } = await import("@media-track/workflow/sync");
  expect(demandMet(
    { titleKey: "tv:100", driveKey: null, seasonNumber: null, createdAt: createdAt },
    [{ season: 1, episode: 1, driveKey: "115:a", recordedAt: Date.parse(old) }],
    [{ season: 1, aired: 1 }, { season: 2, aired: 0 }],
  )).toBe(true);
  expect(demandMet(
    { titleKey: "tv:100", driveKey: null, seasonNumber: 2, createdAt: createdAt },
    [{ season: 1, episode: 1, driveKey: "115:a", recordedAt: Date.parse(old) }],
    [{ season: 1, aired: 1 }, { season: 2, aired: 0 }],
  )).toBe(false);
});

it("filters invalid timestamps before sorting notification groups and scopes frozenDrives by connectedStorageId", async () => {
  const rows = [
    { workflowRunId: "bad", createdAt: "not-a-date", title: "无效", status: "acquired" as const,
      sizeText: null, seasonLabel: null, posterPath: null, addedRanges: [], missingRanges: [], driveLabels: [] },
    { workflowRunId: "old", createdAt: at("25T17:00:00"), title: "旧", status: "acquired" as const,
      sizeText: null, seasonLabel: null, posterPath: null, addedRanges: [], missingRanges: [], driveLabels: [] },
    { workflowRunId: "new", createdAt: at("29T08:00:00"), title: "新", status: "acquired" as const,
      sizeText: null, seasonLabel: null, posterPath: null, addedRanges: [], missingRanges: [], driveLabels: [] },
  ];
  const inbox = notificationGroups(rows, now, 0, 0);
  expect(inbox.history.flatMap(g => g.items.map(x => x.workflowRunId))).toEqual(["new", "old"]);

  const { repo } = await setup();
  await repo.setConnectedStorageStatus("guangya", "frozen", "expired", old);
  expect((await getActivityView({ repository: repo, accountId, connectedStorageId: "uc" })).frozenDrives).toBeUndefined();
  expect((await getActivityView({ repository: repo, accountId, connectedStorageId: "guangya" })).frozenDrives).toHaveLength(1);
});
