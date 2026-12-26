import { bindTestMembership } from "./sync/test-membership";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  DEFAULT_ACCOUNT_ID,
  SqliteWorkflowRepository,
  type CalibrationReader,
  type PackageTreeFile,
} from "@media-track/workflow";
import { cancelVirtualEmbyBackfill, getVirtualEmbyBackfillStatus, startVirtualEmbyBackfill } from "./virtual-emby-backfill-runner";

const data = vi.hoisted(() => ({
  repo: null as SqliteWorkflowRepository | null,
  read: vi.fn<CalibrationReader["listTree"]>(),
  model: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => data.repo!,
  getAccountScopedSettings: () => ({}),
  resolveAgentModelConfig: data.model,
  createScanExecutorForStorage: () => ({
    listChildDirectories: async (id: string) =>
      id === "tv"
        ? [{ name: "Show (2026) {tmdb-42}", id: "show" }]
        : id === "show"
          ? [{ name: "Season 01", id: "here" }]
          : [],
    listTree: data.read,
  }),
}));
vi.mock("./virtual-emby-proxy", () => ({ getVirtualEmbyCatalogCache: () => ({ invalidate: data.invalidate }) }));
const account = DEFAULT_ACCOUNT_ID;
const date = "2026-12-13";
const now = date + "T00:00:00Z";
const key = "virtual_emby_backfill_status";
let sql: Database.Database;
let repo: SqliteWorkflowRepository;
const job = (params: { dailyDate?: string; scope?: { tmdbId: number; mediaType: "tv" } } = {}) => {
  let task: Promise<void> | undefined;
  const start = startVirtualEmbyBackfill(account, {
    ...params,
    schedule: (value) => {
      task = value;
    },
  });
  return {
    start,
    async finish() {
      await start;
      await task;
      return getVirtualEmbyBackfillStatus(account);
    },
  };
};

beforeEach(async () => {
  vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "vercel-ai");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  sql = new Database(":memory:");
  repo = data.repo = new SqliteWorkflowRepository(sql);
  bindTestMembership(repo, "host");
  await repo.upsertConnectedStorage({
    accountId: account,
    id: "a",
    provider: "quark",
    providerUid: "owner",
    payload: {},
    rootCid: "root",
    tvCid: "tv",
    animeCid: "anime",
    moviesCid: "movies",
    createdAt: now,
  });
  const title = {
    id: "tmdb_tv_42",
    type: "tv" as const,
    title: "Show",
    originalTitle: "Show",
    year: 2026,
    tmdbId: 42,
    aliases: [],
  };
  const season = {
    id: "tmdb_tv_42_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "completed" as const,
    storageDirectoryId: "stale",
    qualityPreference: "any",
    totalEpisodes: 1,
    latestAiredEpisode: 1,
    latestAiredSource: "metadata" as const,
  };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map((e) => ({
    ...e,
    obtained: true,
  }));
  await repo.saveWorkflowRunSnapshot({
    title,
    season,
    episodes,
    accountId: account,
    connectedStorageId: "a",
    workflowRun: {
      id: "original",
      trackedSeasonId: season.id,
      startedAt: now,
      finishedAt: now,
      kind: "type2_init",
      status: "succeeded",
      auditEvents: [],
    },
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  data.read.mockResolvedValue([{ providerFileId: "file", path: "Show.S01E01.mkv", sizeBytes: 90000000 }]);
});
afterEach(() => {
  sql.close();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  (
    globalThis as typeof globalThis & { __mediaryVirtualEmbyBackfillJobs?: Map<string, unknown> }
  ).__mediaryVirtualEmbyBackfillJobs?.clear();
});

it("one daily rotation survives competing starts and intervening manual checks without using a model", async () => {
  const jobs = Array.from({ length: 5 }, () => job({ dailyDate: date }));
  const initial = await Promise.all(jobs.map((j) => j.start));
  expect(new Set(initial.map((s) => s.leaseId)).size).toBe(1);
  await Promise.all(jobs.map((j) => j.finish()));
  const saved = await getVirtualEmbyBackfillStatus(account);
  expect(saved).toMatchObject({
    mode: "daily",
    status: "completed",
    dailyDate: date,
    summary: { indexed: 1, correctedFolders: 1 },
  });
  expect(data.model).not.toHaveBeenCalled();
  expect(data.read).toHaveBeenCalledTimes(1);
  const manual = await job().finish();
  expect(manual).toMatchObject({
    mode: "full",
    status: "completed",
    summary: { indexed: 0, correctedFolders: 0 },
  });
  expect(await job({ dailyDate: date }).finish()).toEqual(manual);
  expect(data.read).toHaveBeenCalledTimes(2);
  const next = await job({ dailyDate: "2026-12-14" }).finish();
  expect(next.status).toBe("completed");
  expect(data.read).toHaveBeenCalledTimes(3);
  expect(data.invalidate).toHaveBeenCalledTimes(1);
  expect(await repo.listActiveWorkflowRuns(account)).toEqual([]);
});

it("rejects cloud viewers, standby and evicted devices before reading drives", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("viewer", "standby", "quarantined"),
      fc.boolean(),
      async (role, daily) => {
        bindTestMembership(repo, role);
        await expect(job(daily ? { dailyDate: date } : {}).start).rejects.toThrow("影院主机");
        expect(await repo.getAccountSetting(account, key)).toBeNull();
        expect(data.read).not.toHaveBeenCalled();
      },
    ),
    { numRuns: 10 },
  );
});

it.each(["demoted", "lease", "untracked"] as const)(
  "a %s change during a slow listing wins over the result",
  async (change) => {
    let release!: (files: PackageTreeFile[]) => void;
    let entered!: () => void;
    const gate = new Promise<PackageTreeFile[]>((resolve) => {
      release = resolve;
    });
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    data.read.mockImplementationOnce(() => {
      entered();
      return gate;
    });
    const pending = job({ scope: { tmdbId: 42, mediaType: "tv" } });
    await pending.start;
    await inside;
    if (change === "demoted") bindTestMembership(repo, "viewer");
    if (change === "lease") await repo.setAccountSetting(account, key, "other-owner");
    if (change === "untracked") await repo.untrackTitle(42, { accountId: account, connectedStorageId: "a" }, "tv");
    release([{ providerFileId: "file", path: "Show.S01E01.mkv", sizeBytes: 90000000 }]);
    const result = await pending.finish();
    if (change === "lease") expect(await repo.getAccountSetting(account, key)).toBe("other-owner");
    else expect(result.status).toBe("failed");
    expect(await repo.listEpisodeCopies("tmdb_tv_42_s1")).toEqual([]);
    expect(data.invalidate).not.toHaveBeenCalled();
    expect((await repo.listTrackedSeasonStates(account))[0]?.season.storageDirectoryId).toBe(
      change === "untracked" ? undefined : "stale",
    );
  },
);

it("cancels only the selected active scan, rejects a stale lease and preserves the pre-scan inventory", async () => {
  let release!: (files: PackageTreeFile[]) => void;
  let enter!: () => void;
  const gate = new Promise<PackageTreeFile[]>(done => { release = done; });
  const entered = new Promise<void>(done => { enter = done; });
  data.read.mockImplementationOnce(() => { enter(); return gate; });
  const scan = job();
  const { leaseId } = await scan.start;
  await entered;
  try {
    expect(await cancelVirtualEmbyBackfill(account, "older")).toBe(false);
    expect(await cancelVirtualEmbyBackfill("other", leaseId!)).toBe(false);
    bindTestMembership(repo, "viewer");
    expect(await cancelVirtualEmbyBackfill(account, leaseId!)).toBe(false);
    bindTestMembership(repo, "host");
    expect(await cancelVirtualEmbyBackfill(account, leaseId!)).toBe(true);
    expect(await cancelVirtualEmbyBackfill(account, leaseId!)).toBe(false);
  } finally {
    release([{ providerFileId: "file", path: "Show.S01E01.mkv", sizeBytes: 90000000 }]);
    await scan.finish();
  }
  expect(await getVirtualEmbyBackfillStatus(account)).toMatchObject({ status: "failed", fatalError: expect.stringContaining("中断") });
  expect(await repo.listEpisodeCopies("tmdb_tv_42_s1")).toEqual([]);
  expect(data.invalidate).not.toHaveBeenCalled();
  expect((await job().finish()).status).toBe("completed");
});
