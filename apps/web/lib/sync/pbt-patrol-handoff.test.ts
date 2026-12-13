import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  DEFAULT_ACCOUNT_ID,
  SqliteWorkflowRepository,
  type WorkflowRepository,
} from "@media-track/workflow";
import { PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { workerFixture } from "./test-worker";

const SERVER_URL = "http://sync.test";
const BEIJING_DATE = "2026-12-13";
const PATROL_STATE_SYMBOL = Symbol.for("mediary-scout.patrol-state");

let activeRepo: WorkflowRepository | null = null;

vi.mock("server-only", () => ({}));
vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    createSqliteWorkflowRepository: () => {
      if (!activeRepo) throw new Error("No active test SQLite repository bound");
      return activeRepo;
    },
  };
});

function formatHhmm(totalMinutes: number): string {
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function beijingEpochMs(totalMinutes: number): number {
  return Date.parse(`${BEIJING_DATE}T${formatHhmm(totalMinutes)}:00.000+08:00`);
}

async function seedEligiblePrimaryState(repo: SqliteWorkflowRepository, nowIso: string) {
  const driveId = "cs_patrol_handoff_115";
  await repo.upsertConnectedStorage({
    id: driveId,
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "pan115",
    providerUid: "shared-home-115",
    label: "家庭共享 115",
    rootCid: "cid_root",
    moviesCid: "cid_movies",
    tvCid: "cid_tv",
    animeCid: "cid_anime",
    payload: { cookie: "UID=fake_uid; CID=fake_cid; SEID=fake_seid", meta: { credentialEpoch: 1 } },
    createdAt: nowIso,
  });

  const connectorId = randomUUID();
  const origin = "https://connector.example.test";
  await repo.setAccountSettingsBatch(DEFAULT_ACCOUNT_ID, [
    {
      key: "discovery:v1:registry",
      value: JSON.stringify({
        v: 1,
        rev: 1,
        items: [
          {
            id: connectorId,
            origin,
            baseUrl: origin,
            networkClass: "public",
            hasToken: true,
            enabled: true,
            rev: 1,
            manifest: {
              protocol: "mediary-connector",
              protocolVersion: 1,
              name: "Group Public Connector",
              version: "1.0.0",
              capabilities: { media: ["115"], subtitles: "none" },
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      }),
    },
    {
      key: `discovery:v1:secret:${connectorId}`,
      value: JSON.stringify({ v: 1, origin, token: "fake-connector-token" }),
    },
  ]);

  // Seed an airing tracked TV season with S01E01 obtained and S01E02 aired-but-missing
  // (no fake resource candidates exist for tmdbId 99001, so each real patrol sweep runs
  // type3_monitor -> no_coverage and leaves S01E02 missing for any duplicate sweep).
  const title = {
    id: "tmdb_tv_99001",
    tmdbId: 99001,
    type: "tv" as const,
    title: "双机巡检接管测试剧",
    originalTitle: "Patrol Handoff Show",
    year: 2026,
    aliases: [],
  };
  const season = {
    id: "tmdb_tv_99001_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "active" as const,
    qualityPreference: "any",
    storageDirectoryId: "cid_show_s1",
    totalEpisodes: 4,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata" as const,
  };
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: 4,
    latestAiredEpisode: 2,
  }).map((ep) =>
    ep.episodeCode === "S01E01" ? { ...ep, obtained: true, verifiedFileIds: ["file_s01e01"] } : ep,
  );
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: driveId,
    title,
    season,
    episodes,
    workflowRun: {
      id: "run_seed_init",
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: season.id,
      startedAt: nowIso,
      finishedAt: nowIso,
      auditEvents: [],
    },
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

function countType3Runs(db: Database.Database): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM workflow_runs WHERE json_extract(payload, '$.kind') = 'type3_monitor'")
    .get() as { count: number };
  return row.count;
}

const scheduleCaseArb = fc
  .record({
    customSchedule: fc.boolean(),
    halfHourSlots: fc.uniqueArray(fc.integer({ min: 0, max: 44 }), { minLength: 1, maxLength: 4 }),
    slotChoiceSeed: fc.nat({ max: 16 }),
    aRunOffsetMin: fc.integer({ min: 0, max: 5 }),
    leaseWaitExtraSec: fc.integer({ min: 1, max: 600 }),
  })
  .map(({ customSchedule, halfHourSlots, slotChoiceSeed, aRunOffsetMin, leaseWaitExtraSec }) => {
    const slotMinutes = customSchedule
      ? [...halfHourSlots].sort((a, b) => a - b).map((idx) => idx * 30)
      : [6 * 60];
    const slots = slotMinutes.map(formatHhmm);
    const slotIdx = slotChoiceSeed % slots.length;
    return {
      customSchedule,
      slotMinutes,
      slots,
      slotIdx,
      aRunOffsetMin,
      leaseWaitExtraSec,
    };
  });

afterEach(() => {
  activeRepo = null;
  Reflect.deleteProperty(globalThis, PATROL_STATE_SYMBOL);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Mediary Sync 双主备巡检租约接管属性测试", () => {
  // Exercise every pairing, including a full return to A.
  // Re-importing after a restart isolates process-local leases and schedulers.
  // Budget for all cold starts here without changing the simulated lease TTL.
  it.each([
    ["container", "container"], ["container", "desktop"],
    ["desktop", "container"], ["desktop", "desktop"],
  ] as const)("%s → %s 接管追更，交接前后都不重复已完成时段", { timeout: 30_000 }, async (host, standby) => {
    // Progress publishes schedule a trailing flush after four seconds.
    // A suspended process cannot keep publishing on another device's clock.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

    await fc.assert(
      fc.asyncProperty(scheduleCaseArb, async (scenario) => {
        const dbA = new Database(":memory:");
        const dbB = new Database(":memory:");
        const repoA = new SqliteWorkflowRepository(dbA);
        const repoB = new SqliteWorkflowRepository(dbB);
        const worker = workerFixture(() => Date.now(), { requireDeviceHeader: true });
        const online = new Set<"A" | "B">(["A", "B"]);
        let currentDevice: "A" | "B" = "A";

        vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
        vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
        vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
        vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
        vi.stubEnv("MEDIARY_SYNC_URL", SERVER_URL);

        vi.stubGlobal(
          "fetch",
          vi.fn<typeof globalThis.fetch>(async (input, init) => {
            const url = new URL(String(input));
            if (url.origin !== SERVER_URL) {
              throw new Error(`Unexpected external fetch in isolated test: ${url.href}`);
            }
            if (!online.has(currentDevice)) {
              throw new TypeError("Device offline");
            }
            return worker.transport(input, init);
          }),
        );

        async function loadDeviceProcess(which: "A" | "B") {
          currentDevice = which;
          activeRepo = which === "A" ? repoA : repoB;
          const desktop = (which === "A" ? host : standby) === "desktop";
          vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop ? "1" : "0");
          Reflect.deleteProperty(globalThis, PATROL_STATE_SYMBOL);
          vi.resetModules();
          const [sync, rt] = await Promise.all([import("./index"), import("../workflow-runtime")]);
          // A finished sweep publishes asynchronously. Await that actual
          // promise before switching the test's process, network or clock.
          // A separate manual sync can overtake the background publication.
          async function runAndPublish() {
            const publish = vi.spyOn(sync, "runMediarySyncNow");
            try {
              const result = await rt.runScheduledType3();
              expect(publish).toHaveBeenCalledWith(DEFAULT_ACCOUNT_ID);
              for (const [index, call] of publish.mock.results.entries()) {
                if (call.type !== "return") throw new Error("Missing patrol publication");
                const hostSnapshot = publish.mock.calls[index]![1]?.primaryOnly;
                expect(await call.value).toMatchObject(hostSnapshot && which === "B"
                  ? { ok: false, code: "not_enabled" } : { ok: true });
              }
              return result;
            } finally { publish.mockRestore(); }
          }
          return { sync, rt, runAndPublish };
        }

        try {
          const slotStartMin = scenario.slotMinutes[scenario.slotIdx]!;
          const tAMs = beijingEpochMs(slotStartMin + scenario.aRunOffsetMin);
          vi.setSystemTime(tAMs);

          // 1. 甲初始化片库、共享网盘与公开连接器，开启同步组并完成首轮同步。
          await seedEligiblePrimaryState(repoA, new Date(tAMs).toISOString());
          if (scenario.customSchedule) {
            const rawTimes = JSON.stringify(scenario.slots);
            await repoA.setSetting("daily_sweep_times", rawTimes);
            // B has a different standalone schedule. Only A's times may drive its standby.
            await repoB.setSetting("daily_sweep_times", JSON.stringify(["23:59"]));
          }

          let procA = await loadDeviceProcess("A");
          const enabled = await procA.sync.enableMediarySync({
            accountId: DEFAULT_ACCOUNT_ID,
            deviceLabel: "甲主机",
            driveModes: { cs_patrol_handoff_115: "synced" },
            role: "primary",
          });
          if (!enabled.ok) throw new Error(enabled.message);
          expect(await procA.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });

          // 2. 乙以观影设备加入，随后甲明确指定乙为备机。
          let procB = await loadDeviceProcess("B");
          expect(
            await procB.sync.pairMediarySync({
              accountId: DEFAULT_ACCOUNT_ID,
              keyOrUri: enabled.reveal.pairingUri,
              deviceLabel: "乙备机",
              role: "follower",
            }),
          ).toMatchObject({ ok: true });
          expect(await procB.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
          const deviceId = (await procB.sync.getSyncStatusSnapshot(DEFAULT_ACCOUNT_ID)).deviceId;
          procA = await loadDeviceProcess("A");
          const active = await procA.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID);
          if (!active.ok) throw new Error(active.message);
          expect(await procA.sync.changeMediaryCinema({ accountId: DEFAULT_ACCOUNT_ID, operation: "standby", deviceId,
            enabled: true, revision: active.status.cinema!.rev })).toMatchObject({ ok: true });
          procB = await loadDeviceProcess("B");
          expect(await procB.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true, status: { cinemaRole: "standby" } });
          expect(await procB.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
          const bStatusBefore = await procB.sync.getSyncStatusSnapshot(DEFAULT_ACCOUNT_ID);
          expect(bStatusBefore.group?.devices.find((d) => d.isSelf)?.canAcquire).toBe(true);
          expect(await procB.rt.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });

          // 3. 甲在当前时段完成今日巡检，并在离线前把最新状态同步到 Sync Worker。
          procA = await loadDeviceProcess("A");
          const aFirstSweep = await procA.runAndPublish();
          expect(aFirstSweep.skipped).toBeUndefined();
          expect(aFirstSweep.outcomes).toHaveLength(1);
          expect(countType3Runs(dbA)).toBe(1);
          const hasLaterSlotToday = scenario.slotIdx + 1 < scenario.slots.length;
          const expectedSameSlotSkip = hasLaterSlotToday
            ? { skipped: "before_scheduled_time", scheduledFor: scenario.slots[scenario.slotIdx + 1], outcomes: [] }
            : { skipped: "already_swept_today", outcomes: [] };
          expect(await procA.rt.runScheduledType3()).toEqual(expectedSameSlotSkip);

          // 4. 甲离线；时间推进超过在线心跳窗口和租约，但仍处于同一天、同一巡检时段内。
          online.delete("A");
          const tBMs = tAMs + PRESENCE_ONLINE_WINDOW_MS + scenario.leaseWaitExtraSec * 1000;
          vi.setSystemTime(tBMs);

          // 5. 乙先同步拉取最新组状态，随后触发定时巡检：乙合法接管租约，但绝不应在同一已完成时段重跑一轮。
          procB = await loadDeviceProcess("B");
          expect(await procB.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
          const bHandoffSweep = await procB.rt.runScheduledType3();
          const bStatusAfter = await procB.sync.getSyncStatusSnapshot(DEFAULT_ACCOUNT_ID);
          expect(bStatusAfter.group?.devices.find(d => d.deviceId === enabled.status.deviceId)?.lastSeenAt).toBe(tAMs);
          expect(bStatusAfter.patrolLease).toMatchObject({ holderIsSelf: true, active: true });

          expect(bHandoffSweep).toEqual(expectedSameSlotSkip);
          expect(countType3Runs(dbB)).toBe(0);

          // 6. 若当天还有后续未到点时段，到点后接管租约的乙应正常执行一次后续时段巡检；
          //    乙完成后同步并离线、甲重新上线接回租约时，甲同样不得重跑乙已完成的该时段。
          if (hasLaterSlotToday) {
            const nextSlotMin = scenario.slotMinutes[scenario.slotIdx + 1]!;
            const tNextMs = beijingEpochMs(nextSlotMin + 1);
            vi.setSystemTime(tNextMs);
            expect(await procB.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
            const bNextSlotSweep = await procB.runAndPublish();
            expect(bNextSlotSweep.skipped).toBeUndefined();
            expect(bNextSlotSweep.outcomes).toHaveLength(1);
            expect(countType3Runs(dbB)).toBe(1);

            online.delete("B");
            online.add("A");
            vi.setSystemTime(tNextMs + procB.sync.PATROL_LEASE_TTL_MS + 10_000);
            procA = await loadDeviceProcess("A");
            expect(await procA.sync.runMediarySyncNow(DEFAULT_ACCOUNT_ID)).toMatchObject({ ok: true });
            const aFailbackSweep = await procA.rt.runScheduledType3();
            const aStatusAfterFailback = await procA.sync.getSyncStatusSnapshot(DEFAULT_ACCOUNT_ID);
            expect(aStatusAfterFailback.patrolLease).toMatchObject({ holderIsSelf: true, active: true });
            const expectedAfterNextSlot =
              scenario.slotIdx + 2 < scenario.slots.length
                ? { skipped: "before_scheduled_time", scheduledFor: scenario.slots[scenario.slotIdx + 2], outcomes: [] }
                : { skipped: "already_swept_today", outcomes: [] };
            expect(aFailbackSweep).toEqual(expectedAfterNextSlot);
            expect(countType3Runs(dbA)).toBe(1);
          }
        } finally {
          worker.close();
          dbA.close();
          dbB.close();
        }
      }),
      { numRuns: 7, examples: [
        [{ customSchedule: false, slotMinutes: [360], slots: ["06:00"], slotIdx: 0, aRunOffsetMin: 0, leaseWaitExtraSec: 1 }],
        [{ customSchedule: false, slotMinutes: [360], slots: ["06:00"], slotIdx: 0, aRunOffsetMin: 2, leaseWaitExtraSec: 593 }],
        [{ customSchedule: true, slotMinutes: [360, 720], slots: ["06:00", "12:00"], slotIdx: 0, aRunOffsetMin: 5, leaseWaitExtraSec: 10 }],
      ] },
    );
  });
});
