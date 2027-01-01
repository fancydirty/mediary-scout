import { randomUUID } from "node:crypto";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  DEFAULT_ACCOUNT_ID,

  type WorkflowRepository,
} from "@media-track/workflow";
import { casLeaseRecord, PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { readHostTicket } from "./v2-host";
import { managedFixture } from "./test-worker";

const BEIJING_DATE = "2026-12-13";
const PATROL_STATE_SYMBOL = Symbol.for("mediary-scout.patrol-state");

let activeRepo: WorkflowRepository | null = null;

vi.mock("server-only", () => ({}));
vi.mock("./v2-runtime", async load => ({
  ...await load<typeof import("./v2-runtime")>(), createProfile: () => activeRepo,
}));

function formatHhmm(totalMinutes: number): string {
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function beijingEpochMs(totalMinutes: number): number {
  return Date.parse(`${BEIJING_DATE}T${formatHhmm(totalMinutes)}:00.000+08:00`);
}

async function seedEligiblePrimaryState(repo: WorkflowRepository, nowIso: string) {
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
  await repo.setAccountSettingsBatch!(DEFAULT_ACCOUNT_ID, [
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
    broadcastStatus: "ongoing" as const,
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

async function countType3Runs(repo: WorkflowRepository) {
  const runs = await repo.listWorkflowRunActivity!({ accountId: DEFAULT_ACCOUNT_ID, finishedSince: "2000-01-01T00:00:00.000Z", limit: 200 });
  return runs.filter(r => r.workflowRun.kind === "type3_monitor").length;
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

it("P4.5 merges a same-host renewal at completion and skips the finished 06:00 slot on the next tick", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(beijingEpochMs(360) - 60_000);
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  const test = await managedFixture();
  try {
    const host = test.device("nas");
    activeRepo = host.repo;
    await host.local.setSetting("daily_sweep_times", '["06:00"]');
    await host.start();
    const schedule = await host.s.schedule(["06:00"]);
    const { grant, client } = await host.s["context"]();
    const { row, ticket } = await readHostTicket(host.repo, host.profile);
    // A renewal reached the mailbox before its local checkpoint was visible.
    expect((await casLeaseRecord({ client, deviceId: grant.slot, keys: grant.keys, logicalKey: "patrol",
      expectedRev: row!.remoteRev, expectedIncarnation: grant.incarnation,
      next: { payload: { ...ticket, completed: { date: BEIJING_DATE, slots: ["00:00"] } } } })).ok).toBe(true);
    expect(await host.s.completeSchedule(schedule!, BEIJING_DATE, ["06:00"])).toBe(true);
    expect((await readHostTicket(host.repo, host.profile)).ticket?.completed?.slots.sort()).toEqual(["00:00", "06:00"]);
    const rt = await import("../workflow-runtime");
    expect(await rt.runScheduledType3()).toMatchObject({ skipped: "already_swept_today", outcomes: [] });
  } finally { await test.close(); }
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
        const slotStart = scenario.slotMinutes[scenario.slotIdx]!;
        const firstAt = beijingEpochMs(slotStart + scenario.aRunOffsetMin);
        vi.setSystemTime(firstAt - 120000);
        vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
        vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
        vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "fake");
        vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "demo");
        const test = await managedFixture();
        const a = test.device(host === "desktop" ? "desktop" : "nas");
        const b = test.device(standby === "desktop" ? "desktop" : "nas");
        const load = async (device: typeof a) => {
          activeRepo = device.repo;
          Reflect.deleteProperty(globalThis, PATROL_STATE_SYMBOL);
          vi.resetModules();
          const [sync, rt] = await Promise.all([import("./index"), import("../workflow-runtime")]);
          async function runAndPublish() {
            const publish = vi.spyOn(sync, "runMediarySyncNow");
            try {
              const result = await rt.runScheduledType3();
              expect(publish).toHaveBeenCalledWith(DEFAULT_ACCOUNT_ID);
              for (const call of publish.mock.results) {
                if (call.type !== "return") throw new Error("Missing patrol publication");
                const snapshot = await call.value;
                if (!snapshot.ok) throw new Error(snapshot.code);
              }
              return result;
            } finally { publish.mockRestore(); }
          }
          return { sync, rt, runAndPublish };
        };
        try {
          await seedEligiblePrimaryState(a.local, new Date(firstAt).toISOString());
          await a.local.setSetting("daily_sweep_times", JSON.stringify(scenario.slots));
          await b.local.setSetting("daily_sweep_times", '["23:59"]');
          let first = await load(a);
          await a.start();
          if (standby === "desktop") {
            await b.joinCinema();
            const peer = await load(b);
            expect(await peer.rt.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
          } else {
            await b.login(); // An unseated NAS never becomes a viewer.
            expect((await b.s.summary()).enabled).toBe(false);
          }
          first = await load(a);
          await a.s.action({ op: "sync" });
          expect((await first.runAndPublish()).outcomes).toHaveLength(1);
          expect(await countType3Runs(a.repo)).toBe(1);
          const next = (index: number) => scenario.slots[index] ? {
            skipped: "before_scheduled_time", scheduledFor: scenario.slots[index], outcomes: [],
          } : { skipped: "already_swept_today", outcomes: [] };
          expect(await first.rt.runScheduledType3()).toEqual(next(scenario.slotIdx + 1));

          a.faults.offline = true;
          test.f.advance(PRESENCE_ONLINE_WINDOW_MS + scenario.leaseWaitExtraSec * 1000);
          const second = await load(b);
          if (standby === "desktop") {
            expect((await b.s.action({ op: "sync" })).role).toBe("viewer");
            expect(await second.rt.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
          }
          expect((await b.promote()).role).toBe("host");
          expect((await b.repo.listAllTrackedSeasonStates()).find(s => s.title.tmdbId === 99001)?.season)
            .toMatchObject({ status: "active", broadcastStatus: "ongoing" });
          expect(await second.rt.runScheduledType3()).toEqual(next(scenario.slotIdx + 1));
          expect(await countType3Runs(b.repo)).toBe(0);
          if (scenario.slotIdx + 1 < scenario.slots.length) {
            vi.setSystemTime(beijingEpochMs(scenario.slotMinutes[scenario.slotIdx + 1]! + 1));
            await b.s.action({ op: "sync" });
            expect((await second.runAndPublish()).outcomes).toHaveLength(1);
            expect(await countType3Runs(b.repo)).toBe(1);
            b.faults.offline = true;
            a.faults.offline = false;
            test.f.advance(second.sync.PATROL_LEASE_TTL_MS + 10000);
            const old = await a.s.action({ op: "check" });
            expect(old.mayRunCinemaJobs).toBe(false);
            expect(old.role).toBe(host === "desktop" ? "viewer" : "standalone");
            // A retired NAS no longer has a seat. Recovery uses a fresh
            // installation, never its removed slot or its previous write grant.
            const returning = host === "desktop" ? a : test.device("nas");
            const again = await load(returning);
            expect((await returning.promote()).role).toBe("host");
            expect(await again.rt.runScheduledType3()).toEqual(next(scenario.slotIdx + 2));
            expect(await countType3Runs(returning.repo)).toBe(host === "desktop" ? 1 : 0);
          }
          expect(test.f.routes.every(route => route.includes(" /v2/"))).toBe(true);
        } finally { await test.close(); }
      }),
      { numRuns: 7, seed: 520511, examples: [
        [{ customSchedule: false, slotMinutes: [360], slots: ["06:00"], slotIdx: 0, aRunOffsetMin: 0, leaseWaitExtraSec: 1 }],
        [{ customSchedule: false, slotMinutes: [360], slots: ["06:00"], slotIdx: 0, aRunOffsetMin: 2, leaseWaitExtraSec: 593 }],
        [{ customSchedule: true, slotMinutes: [360, 720], slots: ["06:00", "12:00"], slotIdx: 0, aRunOffsetMin: 5, leaseWaitExtraSec: 10 }],
      ] },
    );
  });
});

it("R1.02/R1.08 fences every old host write during drain and after a completed handoff", async () => {
  const t = await managedFixture();
  try {
    const old = t.device(), next = t.device();
    await old.start();
    await next.joinCinema();
    const before = old.s.signal;
    const writes = vi.fn(async () => "written");
    await old.s.action({ op: "drain", target: await next.slot() });
    const denied = async (signal: AbortSignal) => {
      await expect(old.s.write(writes, signal)).rejects.toMatchObject({ code: "write_ticket_required" });
    };
    await Promise.all(Array.from({ length: 5 }, () => denied(before)));
    expect((await next.promote("handoff")).role).toBe("host");
    await old.s.action({ op: "check" });
    await Promise.all([denied(before), denied(old.s.signal), denied(old.s.signal)]);
    expect(writes).not.toHaveBeenCalled();
    expect((await old.s.summary()).mayRunCinemaJobs).toBe(false);
    expect((await next.s.summary()).mayRunCinemaJobs).toBe(true);
    expect(await next.s.write(writes, next.s.signal)).toBe("written");
    expect(writes).toHaveBeenCalledTimes(1);
  } finally { await t.close(); }
});
