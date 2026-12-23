import { InMemoryWorkflowRepository, SYNC_LOCAL_CONFIG_KEY, type SyncStateRow } from "@media-track/workflow";
import { acquireTicketLogicalKey, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY } from "@media-track/workflow/sync";
import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { createActivityObserver } from "../activity-observation";
import { readViewerActivity, readViewerFeedDigest } from "./viewer-activity";

const accountId = "viewer";
const now = Date.now();
const at = new Date(now).toISOString();
const config = { managed: true, enabled: true, role: "follower", deviceId: "viewer", cinema: { hostId: "host", standbyIds: ["standby"] } };
const item = { tmdbId: 23, titleKey: "movie:23", mediaType: "movie", title: "片名", posterPath: null, seasonNumber: null };
const driveKey = "115:private-account";
const receipt = { ...item, id: "notice", dateIso: at.slice(0, 10), summary: "已入库", createdAt: at, backdropPath: null,
  addedBadge: null, driveLabels: ["夸克"], sizeLabel: null };
const digest = { v: 1, generatedAt: at, patrol: null, landed: [receipt], attention: [], scheduled: [] };
const run = { ...item, runId: "host-run", kind: "acquire", status: "running", driveKey, driveLabel: "115",
  phase: "transferring", phaseLabel: "转存", percent: 53, updatedAt: at };
const ticket = { kind: "acquire", v: 1, requestId: "request", op: "track_movie", driveKey, titleKey: item.titleKey,
  target: { ...item, seasonNumber: 1, candidateId: "tmdb_movie_23" }, requestedAt: now - 1000, requestedBy: "viewer",
  targetDeviceId: null, state: "queued", holderDeviceId: null, claimNonce: null, expiresAt: null, attempt: 0,
  note: "private note" };
const key = acquireTicketLogicalKey(driveKey, item.titleKey);

async function fixture(settings: unknown = config) {
  const repo = new InMemoryWorkflowRepository();
  vi.spyOn(repo, "listSyncStateRecords").mockImplementation(async () => { throw new Error("unexpected full replica scan"); });
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(settings));
  await repo.upsertConnectedStorage({ id: "local-115", provider: "pan115", providerUid: "private-account", payload: {}, createdAt: at, accountId });
  async function save(logicalKey: string, payload: unknown, deviceId = "host", patch?: Partial<SyncStateRow>) {
    const coll = logicalKey.startsWith("acquire:") ? "lease" : "setting";
    const value = coll === "lease" ? payload : { value: JSON.stringify(payload) };
    await repo.upsertSyncStateRecord({ accountId, coll, logicalKey, remoteRev: 1, localHash: "x", pushedHash: "x", updatedAt: at,
      envelopeJson: JSON.stringify({ deviceId, logicalKey, deleted: false, payload: value }), ...patch });
  }
  return { repo, save, read: (storageId?: string) => readViewerActivity(repo, accountId, storageId) };
}

it("joins a local encrypted order to the host phase and terminal result once, across drive aliases", async () => {
  const { read, save } = await fixture();
  const observe = createActivityObserver();
  await save(key, ticket, "viewer");
  const queued = (await read())!;
  expect(queued.active).toMatchObject([{ remote: true, status: "queued", connectedStorageId: "local-115", queueLabel: "等待主设备上线" }]);
  expect(JSON.stringify(queued)).not.toMatch(/private-account|private note/);
  expect((await read("other"))?.active).toEqual([]);
  observe(queued);
  await save(key, { ...ticket, state: "claimed", holderDeviceId: "host", claimNonce: "private nonce", expiresAt: now + 600000 });
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [run] });
  const running = (await read("local-115"))!;
  expect(running.active).toMatchObject([{ remote: true, runId: queued.active[0]?.runId, status: "running", progress: { percent: 53, activity: "转存" } }]);
  expect(observe(running).completed).toBe(false);
  await save(key, { ...ticket, state: "done", outcome: { at: now + 10, workflowRunId: run.runId, message: "完成", code: "completed" } });
  await save(MOBILE_FEED_DIGEST_SETTING_KEY, digest);
  const done = (await read())!;
  expect(done.active).toEqual([]);
  expect(done.recentCompleted).toMatchObject([{ remote: true, tmdbId: 23, status: "acquired", driveLabels: ["夸克"] }]);
  expect(observe(done)).toMatchObject({ completed: true, changedKeys: ["movie:23"] });
  expect(observe((await read())!).completed).toBe(false);
  expect((await read("other"))?.recentCompleted).toEqual([]);
});

it("reads host-authored acknowledged records only on viewers and standbys", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("viewer", "standby", "host"), fc.boolean(), fc.boolean(), fc.boolean(),
    async (deviceId, enabled, fromHost, acknowledged) => {
      const { repo, save, read } = await fixture({ ...config, deviceId, enabled });
      for (const [id, payload] of [[MOBILE_FEED_DIGEST_SETTING_KEY, digest],
        [MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [run] }]] as const) {
        await save(id, payload, fromHost ? "host" : "old-host", { pushedHash: acknowledged ? "x" : "dirty" });
      }
      const allowed = deviceId !== "host" && enabled && fromHost && acknowledged;
      expect(await readViewerFeedDigest(repo, accountId)).toEqual(allowed ? digest : null);
      expect((await read())?.active.length ?? 0).toBe(allowed ? 1 : 0);
    }), { numRuns: 36 });
});

it("never equates a finished ticket with a file, and never revives the previous attempt on a new queued order", async () => {
  const { save, read } = await fixture();
  await save(key, { ...ticket, state: "failed", outcome: { at: now, code: "no_coverage", message: "无结果" } });
  const failed = (await read())!;
  expect(failed.active).toEqual([]);
  expect(failed.recentCompleted).toMatchObject([{ remote: true, status: "no_coverage" }]);
  await save(key, { ...ticket, state: "done", outcome: { at: now, code: "already_tracked", message: "已追踪" } });
  expect((await read())?.recentCompleted.some(item => item.status === "acquired")).toBe(false);
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [{ ...run, status: "failed", phase: "failed" }] });
  await save(key, { ...ticket, requestId: "next", requestedAt: now + 1000 });
  expect((await read())?.active).toMatchObject([{ status: "queued" }]);
});

it("ignores quarantined, malformed and uncommitted data", async () => {
  const { repo, save, read } = await fixture();
  await save(key, { ...ticket, titleKey: "tv:23" });
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, {}, "host", { envelopeJson: "bad json" });
  await save(MOBILE_FEED_DIGEST_SETTING_KEY, digest, "host", { remoteRev: 0 });
  expect((await read())?.active).toEqual([]);
  expect(await readViewerFeedDigest(repo, accountId)).toBeNull();
  await save(key, ticket);
  await repo.setAccountSetting(accountId, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({ ...config, evictionNotice: { quarantined: true } }));
  expect(await read()).toBeNull();
});

it("does not treat a first-season landing as a receipt for the second season's failed order", async () => {
  const { save, read } = await fixture();
  const title = { ...item, titleKey: "tv:23", mediaType: "tv" };
  await save(acquireTicketLogicalKey(driveKey, title.titleKey), {
    ...ticket, op: "track_season", titleKey: title.titleKey, target: { ...title, candidateId: "tmdb_tv_23_s2", seasonNumber: 2 },
    state: "failed", outcome: { at: now + 10, code: "failed", message: "未成功" },
  });
  await save(MOBILE_FEED_DIGEST_SETTING_KEY, { ...digest, landed: [{ ...receipt, ...title, seasonNumber: 1 }] });
  expect((await read())?.recentCompleted).toMatchObject([
    { seasonLabel: "第 2 季", status: "failed" }, { seasonLabel: "第 1 季", status: "acquired" },
  ]);
});

it("does not roll a stale terminal ticket over a later retry, even if the host reuses a workflow id", async () => {
  const { save, read } = await fixture();
  await save(key, { ...ticket, state: "failed", outcome: { at: now, workflowRunId: run.runId, code: "failed", message: "失败" } });
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [{ ...run, updatedAt: new Date(now + 5000).toISOString() }] });
  expect((await read())?.active).toMatchObject([{ status: "running", tmdbId: 23 }]);
});

it("does not announce successful no-op patrols or conflate active and completed jobs on a standby", async () => {
  const { save, read } = await fixture({ ...config, deviceId: "standby" });
  await save(key, { ...ticket, state: "claimed", holderDeviceId: "standby", claimNonce: "mine", expiresAt: now + 600000 }, "standby");
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [{ ...run, kind: "patrol", status: "succeeded" }] });
  expect(await read()).toMatchObject({ active: [], recentCompleted: [] });
});

it("does not announce parent and cross-drive persistence as two completions", async () => {
  const { save, read } = await fixture();
  await save(key, { ...ticket, state: "done", outcome: { at: now + 10, workflowRunId: run.runId, message: "完成", code: "completed" } });
  const finished = { ...run, status: "succeeded", phase: "completed", updatedAt: new Date(now + 3).toISOString() };
  await save(MOBILE_ACTIVE_RUNS_SETTING_KEY, { v: 1, updatedAt: at, runs: [
    { ...finished, runId: run.runId + "_drv_12345678", driveKey: "quark:another-account" }, finished,
  ] });
  await save(MOBILE_FEED_DIGEST_SETTING_KEY, digest);
  expect((await read())?.recentCompleted).toMatchObject([{ status: "acquired", driveLabels: ["夸克"] }]);
});
