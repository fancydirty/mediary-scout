import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  createEpisodeStates, DEFAULT_ACCOUNT_ID as accountId, InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY,
  type NotificationEvent, type SyncStateRow,
} from "@media-track/workflow";
import {
  acquireTicketLogicalKey, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY, parseMobileFeedDigest,
} from "@media-track/workflow/sync";
import { getActivityView, type ActivityCompletedItem } from "../activity-view";
import { notificationGroups } from "../notifications-seen";
import { DRIVE_MODES_KEY } from "../sync/drive-policy";
import { loadPrimaryMobileSettings } from "../sync/mobile-snapshots";
import { readViewerActivity, readViewerFeedDigest } from "../sync/viewer-activity";
import { buildFeedTimelineDays, shanghaiDateKeyFromIso } from "./feed-server-data";
import { mergeViewerTimeline } from "./viewer-timeline";

vi.mock("server-only", () => ({}));

const now = Date.parse("2026-12-30T10:00:00+08:00");
const time = (minute: number, day = 30) => new Date(Date.parse("2026-12-" + day + "T06:00:00+08:00") + minute * 60000).toISOString();
const subject = { title: "心诉", tmdbId: 279405, mediaType: "tv" as const, seasonLabel: "第 1 季", posterPath: null };
const driveKey = "quark:p56-private";
const item = (minute: number, changes: Partial<ActivityCompletedItem> = {}): ActivityCompletedItem => ({
  ...subject, workflowRunId: "run-" + minute, status: "no_coverage", trigger: "scheduled",
  addedRanges: [], missingRanges: [], driveLabels: [], sizeText: null, createdAt: time(minute), ...changes,
});
function notice(minute: number, status: "no_coverage" | "complete" | "partial" | "failed", trigger: "user" | "scheduled", day = 30): NotificationEvent {
  return { id: "n" + minute, workflowRunId: "r" + minute, kind: status, trigger, title: subject.title,
    createdAt: time(minute, day), connectedStorageId: "q", body: "", report: { ...subject, titleName: subject.title, status,
      newlyObtained: [], realMissing: status === "complete" ? [] : ["E30"], lines: [status === "complete" ? "全季已收齐" : "暂未找到可用资源"] } };
}

it("P5.6 folds the 3 + 7 patrol misses on their own Shanghai dates without an unread dot", () => {
  const rows = [
    ...[1, 6, 9].map(m => item(m, { title: "广州风云", tmdbId: 123 })),
    ...[4, 6, 9, 12, 15, 18, 20].map(m => item(m, { workflowRunId: "y" + m, createdAt: time(m, 29), resolved: true })),
  ];
  fc.assert(fc.property(fc.shuffledSubarray(rows, { minLength: rows.length }), input => {
    const inbox = notificationGroups(input, now, 0, 0);
    expect(inbox.pending).toEqual([]);
    expect(inbox.unread).toBe(0);
    expect(inbox.history.map(day => [day.label, day.items.map(x => x.workflowRunId)])).toEqual([
      ["今天", ["run-9"]], ["昨天", ["y20"]],
    ]);
    expect(notificationGroups(input, now, now, now).history).toEqual([]);
  }), { numRuns: 16 });
});

it("P5.6 folds background misses by work, season and day, while a later complete supersedes only its own season", () => {
  const rows = [item(10), item(11), item(12, { seasonLabel: "第 2 季" }), item(13, { status: "complete" })];
  const inbox = notificationGroups(rows, now, 0, 0);
  expect(inbox.history[0]?.items.map(x => x.workflowRunId)).toEqual(["run-13", "run-12"]);
  expect(inbox.unread).toBe(1);
  // Different seasons stay distinct on the same day; same-season patrol misses fold to newest.
  expect(notificationGroups(rows.slice(0, 3), now, 0, 0).history[0]?.items.map(x => x.workflowRunId)).toEqual(["run-12", "run-11"]);
});

it("P5.6 keeps only the newest actionable attempt per title, season and intent, and per frozen drive", () => {
  const rows = [
    item(10, { trigger: "user" }), item(11, { trigger: "user", status: "partial" }),
    item(12, { status: "failed" }), item(13, { trigger: "user", intent: "explicit" }),
    item(14, { trigger: "user", intent: "replace" }), item(15, { trigger: "user", seasonLabel: "第 2 季" }),
    item(16, { trigger: "user", mediaType: "movie", seasonLabel: null }), item(17),
    item(18, { status: "partial" }), item(19, { status: "retrying" }),
    ...["a", "a", "b"].map((key, i) => item(20 + i, { status: "failed", frozenDriveId: key, title: "夸克" })),
  ];
  fc.assert(fc.property(fc.shuffledSubarray(rows, { minLength: rows.length }), input => {
    const inbox = notificationGroups(input, now, 0, 0);
    expect(inbox.pending.map(x => x.workflowRunId)).toEqual([22, 21, 16, 15, 14, 13, 12].map(n => "run-" + n));
    expect(inbox.unread).toBe(7);
    expect(inbox.history.flatMap(d => d.items).map(x => x.workflowRunId)).toEqual([20, 19, 18, 17, 11, 10].map(n => "run-" + n));
    expect(notificationGroups(input, now, now, now).pending).toEqual(inbox.pending);
  }), { numRuns: 24 });
});

it("P5.6 a later completion closes older ordinary misses, never an explicit target or another season", async () => {
  const repo = new InMemoryWorkflowRepository();
  const rows = [notice(25, "no_coverage", "user"), notice(24, "complete", "scheduled"),
    notice(18, "no_coverage", "user", 29), notice(17, "partial", "user", 29),
    notice(16, "no_coverage", "user", 29), notice(15, "no_coverage", "user", 29)];
  rows[4]!.report!.seasonLabel = "第 2 季";
  rows[5]!.report!.intent = "explicit";
  vi.spyOn(repo, "listNotifications").mockResolvedValue(rows);
  const { recentCompleted } = await getActivityView({ repository: repo, accountId });
  expect(recentCompleted.filter(x => x.resolved).map(x => x.workflowRunId)).toEqual(["r18", "r17"]);
  expect(notificationGroups(recentCompleted, now, 0, 0).pending.map(x => x.workflowRunId)).toEqual(["r25", "r16", "r15"]);
  const digest = parseMobileFeedDigest((await loadPrimaryMobileSettings(repo, accountId, null, now)).get(MOBILE_FEED_DIGEST_SETTING_KEY))!;
  expect(digest.attention.find(a => a.id === "n18")).toMatchObject({ trigger: "user", resolved: true });
});

it("P5.6 preserves a real request alongside a later automatic retry, including across the snapshot", async () => {
  const repo = new InMemoryWorkflowRepository();
  const rows = [notice(9, "no_coverage", "scheduled"), notice(6, "no_coverage", "scheduled"), notice(4, "no_coverage", "user"),
    notice(3, "failed", "user", 29)];
  vi.spyOn(repo, "listNotifications").mockResolvedValue(rows);
  const view = await getActivityView({ repository: repo, accountId });
  expect(notificationGroups(view.recentCompleted, now, 0, 0).pending.map(x => x.workflowRunId)).toEqual(["r4"]);
  const days = buildFeedTimelineDays({ nowMs: now, notifications: rows, trackedStates: [] });
  expect(days.flatMap(d => d.attention).filter(n => n.needsAction).map(n => n.notificationId)).toEqual(["n4"]);
  const digest = parseMobileFeedDigest((await loadPrimaryMobileSettings(repo, accountId, null, now)).get(MOBILE_FEED_DIGEST_SETTING_KEY))!;
  expect(digest.attention.map(row => [row.id, row.trigger])).toEqual([["n9", "scheduled"], ["n4", "user"], ["n3", "user"]]);
  const timeline = buildFeedTimelineDays({ nowMs: now, notifications: [], trackedStates: [] });
  mergeViewerTimeline(timeline, digest, [], shanghaiDateKeyFromIso);
  expect(timeline.flatMap(d => d.attention).filter(n => n.needsAction).map(n => n.createdAt)).toEqual([time(4)]);
});

it("P5.6 a partial landing keeps the newly obtained episode but loses its action once a later receipt completes the season", () => {
  const partial = notice(3, "partial", "user", 29);
  partial.report!.newlyObtained = ["E29"];
  const completed = notice(4, "complete", "scheduled");
  completed.report!.newlyObtained = ["E30"];
  const read = (notifications: NotificationEvent[]) => buildFeedTimelineDays({ nowMs: now, notifications, trackedStates: [] })
    .find(day => day.offset === -1)!.landed[0]!;
  expect(read([partial])).toMatchObject({ addedRanges: ["E29"], missingRanges: ["E30"], needsAction: true });
  const history = read([completed, partial]);
  expect(history.addedRanges).toEqual(["E29"]);
  expect(history.missingRanges).toEqual([]);
  expect(history.needsAction).not.toBe(true);
});

const remote = { ...subject, titleKey: "tv:279405", driveKey, driveLabel: "夸克", seasonNumber: 1, backdropPath: null };
const gap = { ...remote, id: "old", kind: "no_coverage", trigger: "user", createdAt: time(7, 29), summary: "获取未完成 · 已有其他可播版本",
  resolved: true, resolvedByInventory: true };
const digest = { v: 1, generatedAt: time(9), patrol: null, attention: [gap], scheduled: [], landed: [] };
const membership = { managed: true, enabled: true, role: "follower", deviceId: "viewer", cinema: { hostId: "host", standbyIds: [] } };
async function replica() {
  const repo = new InMemoryWorkflowRepository();
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(membership));
  const save = async (coll: string, logicalKey: string, payload: unknown, patch?: Partial<SyncStateRow>, deviceId = "host") => {
    const envelopeJson = JSON.stringify({ logicalKey, deviceId, deleted: false, payload: coll === "setting" ? { value: JSON.stringify(payload) } : payload });
    await repo.upsertSyncStateRecord({ accountId, coll, logicalKey, remoteRev: 1, localHash: "x", pushedHash: "x", updatedAt: time(9), envelopeJson, ...patch });
  };
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, digest);
  const drive = { provider: "quark", providerUid: "p56-private", credentialEpoch: 1, credential: JSON.stringify({ cookie: "sid=p56-test" }) };
  await repo.upsertConnectedStorage({ accountId, id: "q", provider: "quark", providerUid: drive.providerUid, payload: {}, createdAt: time(1) });
  await save("drive", driveKey, drive);
  const season = { id: "season", mediaTitleId: "x", seasonNumber: 1, totalEpisodes: 30, latestAiredEpisode: 30, latestAiredSource: "metadata" as const,
    status: "completed" as const, qualityPreference: "any", storageDirectoryId: "dir" };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map(e => ({ ...e, obtained: true, verifiedFileIds: [e.episodeCode] }));
  const title = { ...subject, originalTitle: subject.title, aliases: [], year: 2026, id: "x", type: subject.mediaType };
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "q", title, season, episodes, decisions: [], resourceSnapshots: [], transferAttempts: [], notifications: [],
    workflowRun: { id: "landed", kind: "type3_monitor", status: "succeeded", startedAt: time(1), finishedAt: time(1), trackedSeasonId: season.id, auditEvents: [] } });
  const copies = episodes.map(e => ({ trackedSeasonId: season.id, storageId: "q", fileIds: [e.episodeCode], runId: "landed",
    recordedAt: time(1), episodeCode: e.episodeCode, sizeBytes: null, quality: null }));
  await repo.upsertEpisodeCopies(copies);
  const read = async (allow = true) => (await readViewerActivity(repo, accountId, undefined, false, allow))!;
  return { repo, drive, read, save, copies };
}

it("P5.6 an ordinary receipt does not swallow the failed order for an explicitly chosen drive", async () => {
  const { save, read } = await replica();
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [
    { ...gap, seasonNumber: 2, createdAt: time(6), resolved: false, resolvedByInventory: false },
  ] });
  await save("lease", acquireTicketLogicalKey(driveKey, remote.titleKey), { v: 1, kind: "acquire", op: "track_season",
    requestId: "pinned", driveKey, targetMode: "explicit", titleKey: remote.titleKey, requestedAt: Date.parse(time(2)),
    requestedBy: "viewer", targetDeviceId: null, state: "failed", holderDeviceId: null, claimNonce: null, expiresAt: null,
    attempt: 0, target: { ...remote, seasonNumber: 2, candidateId: "tmdb_tv_279405_s2" },
    outcome: { at: Date.parse(time(5)), code: "no_coverage", message: "无结果" } });
  expect(notificationGroups((await read()).recentCompleted, now, 0, 0).pending.map(row => row.intent)).toEqual([undefined, "explicit"]);
});

it("P5.6 does not revive a just-completed season from the 30-minute terminal run projection", async () => {
  const { save, read } = await replica();
  const season = { ...remote, seasonNumber: 2 };
  await save("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: time(5), runs: [
    { ...season, runId: "r", kind: "acquire", trigger: "user", status: "no_coverage", phase: "failed", phaseLabel: "暂无", percent: 0, updatedAt: time(5) },
  ] });
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [], landed: [
    { ...season, complete: true, id: "later", dateIso: "2026-12-30", createdAt: time(6), addedBadge: null,
      summary: "全季已收齐", driveLabels: ["夸克"], sizeLabel: null },
  ] });
  expect(notificationGroups((await read()).recentCompleted, now, 0, 0).pending).toHaveLength(0);
  expect(notificationGroups((await read(false)).recentCompleted, now, 0, 0).pending).toHaveLength(1);
});

it("P5.6 keeps partial runs v1-wire-compatible (failed + partial: true) and normalizes back on viewer", async () => {
  const { parseMobileActiveRuns } = await import("@media-track/workflow/sync");
  const repo = new InMemoryWorkflowRepository();
  await repo.upsertConnectedStorage({ accountId, id: "q", provider: "quark", providerUid: "p56-private", payload: { cookie: "sid=p56-test" }, createdAt: time(1) });
  const season = { id: "s1", mediaTitleId: "x", seasonNumber: 1, totalEpisodes: 10, latestAiredEpisode: 10,
    latestAiredSource: "metadata" as const, status: "active" as const, qualityPreference: "any", storageDirectoryId: "dir" };
  const title = { ...subject, originalTitle: subject.title, aliases: [], year: 2026, id: "x", type: subject.mediaType };
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: "q", title, season,
    episodes: createEpisodeStates({ ...season, trackedSeasonId: season.id }),
    decisions: [], resourceSnapshots: [], transferAttempts: [], notifications: [],
    workflowRun: { id: "r-partial", kind: "type2_init", status: "partial", startedAt: new Date(now - 10 * 60_000).toISOString(),
      finishedAt: new Date(now - 5 * 60_000).toISOString(), trackedSeasonId: season.id, auditEvents: [] } });
  const raw = (await loadPrimaryMobileSettings(repo, accountId, null, now)).get(MOBILE_ACTIVE_RUNS_SETTING_KEY)!;
  const parsed = parseMobileActiveRuns(raw)!;
  expect(parsed.runs[0]).toMatchObject({ runId: "r-partial", status: "failed", partial: true });
  // Legacy v1 parser accepts status === "failed" without dropping the record.
  expect(["queued", "running", "succeeded", "failed", "no_coverage"]).toContain(parsed.runs[0]!.status);
  // Stray partial: true on a succeeded run is stripped.
  const stripped = parseMobileActiveRuns({ v: 1, updatedAt: time(5), runs: [{ ...parsed.runs[0]!, status: "succeeded", partial: true }] })!;
  expect(stripped.runs[0]?.partial).toBeUndefined();

  const { save, read } = await replica();
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [] });
  await save("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: time(5), runs: [
    { ...remote, seasonNumber: 2, runId: "r-partial", kind: "acquire", trigger: "user", status: "failed", partial: true,
      phase: "failed", phaseLabel: "部分未收齐", percent: 50, updatedAt: time(5) },
  ] });
  const view = await read();
  expect(view.recentCompleted.find(r => r.status === "partial")).toMatchObject({ status: "partial", trigger: "user" });
});

it("P5.6 keeps legacy remote runs without trigger out of pending unless matched by a user ticket", async () => {
  const { save, read } = await replica();
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [] });
  await save("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: time(5), runs: [
    { ...remote, seasonNumber: 2, runId: "r-legacy", kind: "acquire", status: "no_coverage", phase: "failed", phaseLabel: "暂无", percent: 0, updatedAt: time(5) },
  ] });
  const withoutTicket = await read(false);
  expect(withoutTicket.recentCompleted[0]?.trigger).toBeUndefined();
  expect(notificationGroups(withoutTicket.recentCompleted, now, 0, 0).pending).toHaveLength(0);

  // Matching user ticket proves user initiation.
  await save("lease", acquireTicketLogicalKey(driveKey, remote.titleKey), { v: 1, kind: "acquire", op: "track_season",
    requestId: "u1", driveKey, titleKey: remote.titleKey, requestedAt: Date.parse(time(1)), requestedBy: "viewer",
    targetDeviceId: null, state: "failed", holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
    target: { ...remote, seasonNumber: 2, candidateId: "tmdb_tv_279405_s2" },
    outcome: { at: Date.parse(time(4)), code: "no_coverage", message: "无结果", workflowRunId: "r-legacy" } });
  const withTicket = await read(false);
  expect(notificationGroups(withTicket.recentCompleted, now, 0, 0).pending).toHaveLength(1);
});

it("P5.6 refuses to trust resolvedByInventory when no copies synced and no usable healthy drive exists", async () => {
  const { deviceInventory } = await import("./inventory");
  const repo = new InMemoryWorkflowRepository();
  await repo.upsertConnectedStorage({ accountId, id: "q", provider: "quark", providerUid: "u1", payload: { cookie: "x" }, createdAt: time(1) });
  await repo.setConnectedStorageStatus("q", "frozen", "expired", time(2));
  const [frozenDrive] = await repo.listConnectedStorages(accountId);
  const repo2 = new InMemoryWorkflowRepository();
  await repo2.upsertConnectedStorage({ accountId, id: "q2", provider: "quark", providerUid: "u2", payload: {}, createdAt: time(1) });
  const [activeNoCred] = await repo2.listConnectedStorages(accountId);
  const itemAlert = { ...gap, kind: "no_coverage" as const, trigger: "user" as const, resolved: true as const, resolvedByInventory: true as const };
  expect(deviceInventory([], [frozenDrive!], [], true, now).resolves(itemAlert)).toBe(false);
  expect(deviceInventory([], [activeNoCred!], [], true, now, new Map([["q2", false]])).resolves(itemAlert)).toBe(false);
  expect(deviceInventory([], [activeNoCred!], [], true, now, new Map([["q2", true]])).resolves(itemAlert)).toBe(true);
});

it("P5.6 normalizes anime/tv target keys, keeps distinct explicit/replace scopes, and takes max completion time", async () => {
  const { notificationTarget, patrolTarget } = await import("../notifications-seen");
  const { markTimelineActions } = await import("./viewer-timeline");
  expect(notificationTarget({ mediaType: "anime", tmdbId: 99, seasonLabel: "第 1 季" }))
    .toBe(notificationTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 1 季" }));
  expect(patrolTarget({ mediaType: "anime", tmdbId: 99, seasonLabel: "第 1 季" }))
    .not.toBe(patrolTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 2 季" }));
  expect(notificationTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 1 季", intent: "explicit", driveLabels: ["夸克"] }))
    .not.toBe(notificationTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 1 季", intent: "explicit", driveLabels: ["115"] }));
  expect(notificationTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 1 季", intent: "replace", summary: "第 2 集换源" }))
    .not.toBe(notificationTarget({ mediaType: "tv", tmdbId: 99, seasonLabel: "第 1 季", intent: "replace", summary: "第 3 集换源" }));

  const days = buildFeedTimelineDays({ nowMs: now, notifications: [], trackedStates: [] });
  const today = days.find(d => d.isToday)!;
  today.landed = [
    { key: "newer", tmdbId: 99, mediaType: "tv", title: "剧", seasonLabel: "第 1 季", year: null, posterPath: null,
      summary: "全季已收齐", complete: true, addedEpisodeBadge: null, addedRanges: [], missingRanges: [], agentLines: [],
      driveLabels: [], sizeLabel: null, playable: true, createdAt: time(20) },
    { key: "older", tmdbId: 99, mediaType: "tv", title: "剧", seasonLabel: "第 1 季", year: null, posterPath: null,
      summary: "全季已收齐", complete: true, addedEpisodeBadge: null, addedRanges: [], missingRanges: [], agentLines: [],
      driveLabels: [], sizeLabel: null, playable: true, createdAt: time(5) },
  ];
  today.attention = [
    { key: "miss", notificationId: "miss", workflowRunId: "miss", kind: "no_coverage", trigger: "scheduled",
      tmdbId: 99, mediaType: "tv", title: "剧", seasonLabel: "第 1 季", posterPath: null, summary: "暂未找到",
      missingBadge: null, missingRanges: [], agentLines: [], createdAt: time(10) },
  ];
  markTimelineActions(days);
  expect(today.attention).toHaveLength(0);
});

it("P5.6 tolerates viewer drive-access errors in getActivityView and respects allowProxyStreams", async () => {
  const repo = new InMemoryWorkflowRepository();
  await repo.upsertConnectedStorage({ accountId, id: "q", provider: "quark", providerUid: "u", payload: {}, createdAt: time(1) });
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(membership));
  vi.spyOn(repo, "getSyncStateRecord").mockRejectedValue(new Error("transient sync read error"));
  vi.spyOn(repo, "listNotifications").mockResolvedValue([notice(10, "failed", "user")]);
  const view = await getActivityView({ repository: repo, accountId, allowProxyStreams: false });
  expect(view.recentCompleted).toHaveLength(1);
});

it("P5.6 resolves all 30 shared Quark episodes locally, with public Web requiring a direct alternative", async () => {
  const { repo, save, read, copies } = await replica();
  const view = await read();
  expect(view.recentCompleted[0]).toMatchObject({ resolved: true, trigger: "user" });
  expect(JSON.stringify(view)).not.toMatch(/p56-private|sid=p56-test|credential/);
  expect((await read(false)).recentCompleted[0]?.resolved).not.toBe(true);
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [{ ...gap, resolved: false, resolvedByInventory: false }] });
  expect((await read()).recentCompleted[0]?.resolved).toBe(true);
  await repo.upsertConnectedStorage({ accountId, id: "d", provider: "pan115", providerUid: "b", payload: { cookie: "local" }, createdAt: time(1) });
  await repo.upsertEpisodeCopies(copies.map(c => ({ ...c, storageId: "d" })));
  expect((await read(false)).recentCompleted[0]?.resolved).toBe(true);
});

it("P5.6 an automatic replacement and a scheduled partial remain history even in the terminal run snapshot", async () => {
  const { save, read } = await replica();
  const runs = ["replace", "patrol"].map((kind, i) => ({
    ...remote, seasonNumber: 2, runId: "r" + i, kind, trigger: "scheduled", phase: "failed", percent: 0,
    status: i ? "partial" : "no_coverage", phaseLabel: "未收齐", updatedAt: time(9 + i),
  }));
  await save("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: time(10), runs });
  const inbox = notificationGroups((await read()).recentCompleted, now, 0, 0);
  expect(inbox.pending).toEqual([]);
  expect(inbox.unread).toBe(0);
  expect(inbox.history[0]?.items.map(x => x.status)).toEqual(["partial", "no_coverage"]);
});

it("P5.6 does not treat an unshared, invalidated or missing copy as confirmation", async () => {
  const { repo, read, save, drive, copies } = await replica();
  await repo.setAccountSetting(accountId, DRIVE_MODES_KEY, JSON.stringify({ [driveKey]: "local_override" }));
  expect((await read()).recentCompleted[0]?.resolved).not.toBe(true);
  await repo.setAccountSetting(accountId, DRIVE_MODES_KEY, "{}");
  for (const patch of [{ frozen: true }, { providerUid: "other" }, { credential: null }]) {
    await save("drive", driveKey, { ...drive, ...patch });
    expect((await read()).recentCompleted[0]?.resolved).not.toBe(true);
  }
  await save("drive", driveKey, drive, { pushedHash: null });
  expect((await read()).recentCompleted[0]?.resolved).not.toBe(true);
  await save("drive", driveKey, drive);
  await repo.upsertEpisodeCopies([{ ...copies[0]!, fileStatus: "missing_on_drive" }]);
  expect((await read()).recentCompleted[0]?.resolved).not.toBe(true);
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, digest, {}, "retired-host");
  expect(await readViewerFeedDigest(repo, accountId)).toBeNull();
});

it("P5.6 legacy patrol receipts are quiet, a confirmed remote order remains actionable and drive alerts are not dropped", async () => {
  const { read, save } = await replica();
  const { trigger: _trigger, resolved: _resolved, resolvedByInventory: _byInventory, ...legacy } = gap;
  const attach = (id: string, minute: number) => ({ ...legacy, id, createdAt: time(minute), seasonNumber: 2 });
  const frozen = { ...gap, kind: "drive_frozen", id: "drive_frozen:" + driveKey, title: "夸克", titleKey: null,
    tmdbId: null, mediaType: null, seasonNumber: null, resolved: false };
  await save("setting", MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, attention: [attach("old", 2), attach("recent", 3), frozen] });
  await save("setting", MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: time(4), runs: [
    { ...remote, seasonNumber: 2, runId: "r", kind: "patrol", status: "no_coverage", phase: "failed", phaseLabel: "暂无", percent: 0, updatedAt: time(4) },
  ] });
  const result = await read();
  const inbox = notificationGroups(result.recentCompleted, now, 0, 0);
  expect(inbox.pending).toHaveLength(0);
  expect(inbox.unread).toBe(0);
  expect(inbox.history[0]?.items).toHaveLength(1);
  expect(result.frozenDrives?.map(d => d.label)).toEqual(["夸克"]);
  expect(JSON.stringify(result)).not.toContain(driveKey);
  await save("lease", acquireTicketLogicalKey(driveKey, remote.titleKey), { v: 1, kind: "acquire", op: "track_season", requestId: "request", driveKey,
    titleKey: remote.titleKey, requestedAt: Date.parse(time(1)), requestedBy: "viewer", targetDeviceId: null,
    state: "failed", holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
    target: { ...remote, seasonNumber: 2, candidateId: "tmdb_tv_279405_s2" }, outcome: { at: Date.parse(time(5)), code: "no_coverage", message: "无结果" } });
  expect(notificationGroups((await read()).recentCompleted, now, 0, 0).pending).toMatchObject([{ trigger: "user", seasonLabel: "第 2 季" }]);
});
