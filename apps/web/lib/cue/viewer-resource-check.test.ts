import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  DEFAULT_ACCOUNT_ID,
  FakeResourceProvider,
  setVirtualEmbyEnabled,
  SqliteWorkflowRepository,
  SYNC_LOCAL_CONFIG_KEY,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  advanceHlcLocal,
  CINEMA_KEY,
  CUE_ANSWER_PREFIX,
  CUE_QUERY_PREFIX,
  CUE_QUERY_TTL,
  cueAnswerKey,
  cueQueryKey,
  type CinemaPolicy,
  type SyncEnvelope,
} from "@media-track/workflow/sync";
import { workerFixture } from "../sync/test-worker";

const SERVER_URL = "http://sync.test";
const ACCOUNT_ID = DEFAULT_ACCOUNT_ID;
const T0_ISO = "2026-12-13T08:00:00.000Z";
const T0_MS = Date.parse(T0_ISO);

// WebCrypto runs on native threads. Poll the committed receipt with real
// timers while the fake clock controls only the protocol's own deadlines.
async function waitUntil(predicate: () => boolean | Promise<boolean>) {
  await expect.poll(predicate, { interval: 5, timeout: 3_000 }).toBe(true);
}

type DeviceTag = "host" | "standby" | "viewer";

let activeRepo: WorkflowRepository | null = null;
let tmdbRefreshResult: { latestAiredEpisode: number; totalEpisodes: number } | null | undefined = undefined;
let hostMockProvider: FakeResourceProvider | null = null;
let hostProviderResolver: ((providers: readonly string[]) => FakeResourceProvider | null) | null = null;
let hostProviderCalls: string[][] = [];
let hostMockModel: MockLanguageModelV3 | null = null;

vi.mock("server-only", () => ({}));
vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    createSqliteWorkflowRepository: () => {
      if (!activeRepo) throw new Error("No active SQLite repo bound");
      return activeRepo;
    },
    createAgentModel: (...args: Parameters<typeof actual.createAgentModel>) => {
      if (hostMockModel) return hostMockModel as unknown as ReturnType<typeof actual.createAgentModel>;
      return actual.createAgentModel(...args);
    },
  };
});
vi.mock("../workflow-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflow-runtime")>();
  return {
    ...actual,
    getWorkflowRepository: () => {
      if (!activeRepo) throw new Error("No active SQLite repo bound");
      return activeRepo;
    },
    tmdbSeasonMetadataSync: () =>
      tmdbRefreshResult === undefined
        ? null
        : async () => tmdbRefreshResult ?? null,
    getWorkerResourceProvider: async (...args: Parameters<typeof actual.getWorkerResourceProvider>) => {
      const providers = Array.isArray(args[1]) ? [...args[1]] : [];
      hostProviderCalls.push(providers);
      if (hostProviderResolver) {
        const resolved = hostProviderResolver(providers);
        if (resolved) return resolved;
      }
      if (hostMockProvider) return hostMockProvider;
      return actual.getWorkerResourceProvider(...args);
    },
    resolveAgentModelConfig: async () => ({
      baseURL: "https://llm.example.test/v1",
      apiKey: "fake-host-llm-key",
      modelId: "fake-host-model",
      isFreePreset: false,
    }),
  };
});

interface ClusterHarness {
  repos: Record<DeviceTag, SqliteWorkflowRepository>;
  dbs: Record<DeviceTag, Database.Database>;
  online: Set<DeviceTag>;
  workerRequests: Array<{ device: DeviceTag; url: string; method: string }>;
  switchTo: (which: DeviceTag, options?: { desktop?: boolean | undefined }) => Promise<{
    sync: typeof import("../sync/index");
    checkCueResources: typeof import("./resource-check").checkCueResources;
    directCueActions: typeof import("./direct-action").directCueActions;
    createCueTurnGuard: typeof import("./turn-guard").createCueTurnGuard;
    repo: SqliteWorkflowRepository;
  }>;
  setCinemaPolicyOnHost: (policy: Omit<CinemaPolicy, "v" | "times" | "completed"> & { rev?: number }) => Promise<void>;
  close: () => void;
}

function createClusterHarness(): ClusterHarness {
  const dbs: Record<DeviceTag, Database.Database> = {
    host: new Database(":memory:"),
    standby: new Database(":memory:"),
    viewer: new Database(":memory:"),
  };
  const repos: Record<DeviceTag, SqliteWorkflowRepository> = {
    host: new SqliteWorkflowRepository(dbs.host),
    standby: new SqliteWorkflowRepository(dbs.standby),
    viewer: new SqliteWorkflowRepository(dbs.viewer),
  };
  const online = new Set<DeviceTag>(["host", "standby", "viewer"]);
  const worker = workerFixture(() => Date.now(), { requireDeviceHeader: true });
  const workerRequests: Array<{ device: DeviceTag; url: string; method: string }> = [];
  let currentDevice: DeviceTag = "host";

  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "fake");
  vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
  vi.stubEnv("MEDIARY_SYNC_URL", SERVER_URL);

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== SERVER_URL) {
        throw new Error(`Unexpected outbound fetch to ${url.href} from ${currentDevice}`);
      }
      if (!online.has(currentDevice)) {
        throw new TypeError(`${currentDevice} cannot reach sync worker`);
      }
      workerRequests.push({
        device: currentDevice,
        url: url.pathname + url.search,
        method: init?.method ?? "GET",
      });
      return worker.transport(input, init);
    }),
  );

  let cachedModules: {
    sync: typeof import("../sync/index");
    checkCueResources: typeof import("./resource-check").checkCueResources;
    directCueActions: typeof import("./direct-action").directCueActions;
    createCueTurnGuard: typeof import("./turn-guard").createCueTurnGuard;
  } | null = null;

  async function switchTo(which: DeviceTag, options?: { desktop?: boolean | undefined }) {
    currentDevice = which;
    activeRepo = repos[which];
    vi.stubEnv("MEDIA_TRACK_DESKTOP", options?.desktop ? "1" : "0");
    if (!cachedModules) {
      vi.resetModules();
      const [sync, rc, da, tg] = await Promise.all([
        import("../sync/index"),
        import("./resource-check"),
        import("./direct-action"),
        import("./turn-guard"),
      ]);
      cachedModules = {
        sync,
        checkCueResources: rc.checkCueResources,
        directCueActions: da.directCueActions,
        createCueTurnGuard: tg.createCueTurnGuard,
      };
    }
    return { ...cachedModules, repo: repos[which] };
  }

  async function setCinemaPolicyOnHost(input: Omit<CinemaPolicy, "v" | "times" | "completed">) {
    const h = await switchTo("host");
    let snap = await h.sync.getSyncStatusSnapshot(ACCOUNT_ID);
    if (!snap.cinema) {
      const synced = await h.sync.runMediarySyncNow(ACCOUNT_ID);
      if (!synced.ok) throw new Error(synced.message);
      snap = synced.status;
    }
    for (const standbyId of input.standbyIds) {
      const changed = await h.sync.changeMediaryCinema({
        accountId: ACCOUNT_ID,
        revision: snap.cinema!.rev,
        operation: "standby",
        deviceId: standbyId,
        enabled: true,
      });
      if (!changed.ok) throw new Error(changed.message);
      snap = changed.status;
    }
    if (input.hostId !== snap.deviceId) {
      const transferred = await h.sync.changeMediaryCinema({
        accountId: ACCOUNT_ID,
        revision: snap.cinema!.rev,
        operation: "transfer",
        deviceId: input.hostId,
      });
      if (!transferred.ok) throw new Error(transferred.message);
    }
  }

  return {
    repos,
    dbs,
    online,
    workerRequests,
    switchTo,
    setCinemaPolicyOnHost,
    close: () => {
      worker.close();
      dbs.host.close();
      dbs.standby.close();
      dbs.viewer.close();
    },
  };
}

async function seedTrackedShowOnHost(
  repo: SqliteWorkflowRepository,
  options?: {
    driveId?: string;
    provider?: "pan115" | "pan123" | "quark";
    providerUid?: string;
    credentialPayload?: Record<string, unknown>;
    tmdbId?: number;
    mediaType?: "tv" | "anime";
    seasonNumber?: number;
    totalEpisodes?: number;
    latestAiredEpisode?: number;
    obtainedUpTo?: number;
  },
) {
  const driveId = options?.driveId ?? "cs_shared_115";
  const provider = options?.provider ?? "pan115";
  const providerUid = options?.providerUid ?? "uid_shared_115";
  const credentialPayload =
    options?.credentialPayload ??
    (provider === "pan123"
      ? { token: "tok_123_valid", meta: { credentialEpoch: 1 } }
      : { cookie: "UID=1; CID=2; SEID=3", meta: { credentialEpoch: 1 } });
  const tmdbId = options?.tmdbId ?? 283428;
  const mediaType = options?.mediaType ?? "anime";
  const seasonNumber = options?.seasonNumber ?? 2;
  const totalEpisodes = options?.totalEpisodes ?? 14;
  const latestAiredEpisode = options?.latestAiredEpisode ?? 11;
  const obtainedUpTo = options?.obtainedUpTo ?? 10;

  await repo.upsertConnectedStorage({
    id: driveId,
    accountId: ACCOUNT_ID,
    provider,
    providerUid,
    label: "家庭影院盘",
    rootCid: "root",
    moviesCid: "movies",
    tvCid: "tv",
    animeCid: "anime",
    payload: credentialPayload,
    createdAt: T0_ISO,
  });

  const title = {
    id: `tmdb_tv_${tmdbId}`,
    tmdbId,
    type: mediaType,
    title: "冰之城墙",
    originalTitle: "氷の城壁",
    year: 2026,
    aliases: [],
  };
  const season = {
    id: `${title.id}_s${seasonNumber}`,
    mediaTitleId: title.id,
    seasonNumber,
    status: "active" as const,
    qualityPreference: "4K" as const,
    storageDirectoryId: `dir_s${seasonNumber}`,
    totalEpisodes,
    latestAiredEpisode,
    latestAiredSource: "metadata" as const,
  };
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber,
    totalEpisodes,
    latestAiredEpisode,
  }).map((ep, idx) =>
    idx < obtainedUpTo ? { ...ep, obtained: true, verifiedFileIds: [`file_${ep.episodeCode}`] } : ep,
  );

  await repo.saveWorkflowRunSnapshot({
    accountId: ACCOUNT_ID,
    connectedStorageId: driveId,
    title,
    season,
    episodes,
    workflowRun: {
      id: `seed_${driveId}_s${seasonNumber}`,
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: season.id,
      startedAt: T0_ISO,
      finishedAt: T0_ISO,
      auditEvents: [],
    },
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });

  const seededCopies = episodes
    .filter((ep) => ep.obtained)
    .map((ep) => ({
      trackedSeasonId: season.id,
      episodeCode: ep.episodeCode,
      storageId: driveId,
      fileIds: ep.verifiedFileIds,
      sizeBytes: 1_500_000_000,
      quality: "4K",
      runId: `seed_${driveId}_s${seasonNumber}`,
      recordedAt: T0_ISO,
      fileStatus: "present" as const,
      verifiedAt: T0_ISO,
    }));
  if (seededCopies.length > 0) {
    await repo.upsertEpisodeCopies(seededCopies);
  }

  return { driveId, title, season };
}

afterEach(() => {
  activeRepo = null;
  tmdbRefreshResult = undefined;
  hostMockProvider = null;
  hostProviderResolver = null;
  hostProviderCalls = [];
  hostMockModel = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

// Each case starts independent SQLite replicas and the Worker. Leave time
// for their cold imports without relaxing the per-receipt or query deadline.
describe("Cinema viewer & unpromoted standby remote Cue resource lookup", { timeout: 15_000 }, () => {
  it("routes both viewer and unpromoted standby episode & latest-episode lookups to the online official host without leaking extra fields, running local search, or creating orders", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      await seedTrackedShowOnHost(cluster.repos.host);

      // Host enables sync and publishes initial state
      let hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({
        accountId: ACCOUNT_ID,
        deviceLabel: "正式主机",
        driveModes: { cs_shared_115: "synced" },
      });
      if (!enabled.ok) throw new Error(enabled.message);
      const hostId = enabled.status.deviceId;
      expect(await hostProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      // Standby and viewer join
      let standbyProc = await cluster.switchTo("standby");
      const standbyPaired = await standbyProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "备用电脑",
      });
      if (!standbyPaired.ok) throw new Error(standbyPaired.message);
      const standbyId = standbyPaired.status.deviceId;
      expect(await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      let viewerProc = await cluster.switchTo("viewer");
      const viewerPaired = await viewerProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "书房观影端",
      });
      if (!viewerPaired.ok) throw new Error(viewerPaired.message);
      expect(await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      // Designate standby in cinema:v1 while keeping hostId on host
      await cluster.setCinemaPolicyOnHost({ hostId, standbyIds: [standbyId] });
      hostProc = await cluster.switchTo("host");
      expect(await hostProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });
      standbyProc = await cluster.switchTo("standby");
      expect(await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });
      viewerProc = await cluster.switchTo("viewer");
      expect(await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      // Configure private search candidates ONLY on the host; attach forbidden spy provider & model on viewer/standby
      hostMockProvider = new FakeResourceProvider({
        keywordResults: {
          冰之城墙: [
            { title: "冰之城墙 S02E12 2160p WEB-DL 中字 [http://reel-hub:8787/private]" },
            { title: "冰之城墙 S02 01-12 合集 4K" },
            { title: "同名无关电影" },
          ],
        },
      });
      hostMockModel = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text", text: "[1, 2]" }],
          finishReason: { unified: "stop", raw: undefined },
          warnings: [],
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 4, reasoning: 0 },
          },
        }),
      });
      // Host's TMDB refresh advances latestAiredEpisode from 11 -> 12!
      tmdbRefreshResult = { latestAiredEpisode: 12, totalEpisodes: 14 };

      for (const requester of ["viewer", "standby"] as const) {
        const forbiddenLocalProvider = new FakeResourceProvider({ keywordResults: {} });
        const localSearchSpy = vi.spyOn(forbiddenLocalProvider, "search");
        const forbiddenLocalModelDoGenerate = vi.fn();
        const forbiddenLocalModel = new MockLanguageModelV3({ doGenerate: forbiddenLocalModelDoGenerate });

        const reqProc = await cluster.switchTo(requester);
        // Smuggle extra untrusted properties onto target at runtime to assert strict whitelist
        const pollutedTarget = {
          tmdbId: 283428,
          mediaType: "anime" as const,
          seasonNumber: 2,
          chatMessage: "看看最新一集有没有片源 token=sk-secret-999 https://evil.test",
          apiKey: "sk-leak-check",
          link: "magnet:?xt=urn:btih:deadbeef",
        };

        const reqSnap = await reqProc.sync.getSyncStatusSnapshot(ACCOUNT_ID);
        const lookupPromise = reqProc.checkCueResources({
          repo: reqProc.repo,
          accountId: ACCOUNT_ID,
          target: pollutedTarget,
          provider: forbiddenLocalProvider,
          model: forbiddenLocalModel,
        });

        // Wait for WebCrypto push of cueQueryKey to finish before switching activeRepo to host
        await waitUntil(async () => {
          const row = await reqProc.repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(reqSnap.deviceId),
          });
          return Boolean(row && row.pushedHash === row.localHash);
        });
        const hProc = await cluster.switchTo("host");
        expect(await hProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });
        await cluster.switchTo(requester);
        await vi.advanceTimersByTimeAsync(2_500);

        const answer = await lookupPromise;
        expect(answer).toMatchObject({
          tmdbId: 283428,
          mediaType: "anime",
          seasonNumber: 2,
          episodeNumber: 12,
          aired: true,
          obtained: false,
          playable: false,
          busy: false,
          status: "found",
          count: 2,
        });

        // Zero local search / zero local LLM execution on viewer or unpromoted standby
        expect(localSearchSpy).not.toHaveBeenCalled();
        expect(forbiddenLocalModelDoGenerate).not.toHaveBeenCalled();

        // Zero orders, zero workflow runs, zero user messages created anywhere
        for (const tag of ["host", "standby", "viewer"] as const) {
          const r = cluster.repos[tag];
          expect(await r.listActiveWorkflowRuns({ accountId: ACCOUNT_ID, connectedStorageId: null })).toEqual([]);
          expect(
            await r.listUserMessages({ accountId: ACCOUNT_ID, drive: "cs_shared_115", titleKey: "tmdb_tv_283428" }),
          ).toEqual([]);
          const syncRows = await r.listSyncStateRecords(ACCOUNT_ID);
          expect(syncRows.filter((row) => row.coll === "lease" && row.logicalKey.startsWith("acquire:"))).toEqual([]);

          // Inspect plaintext of all cue:lookup:* records in sync_state: strict field whitelist, zero leaks
          for (const row of syncRows) {
            if (row.coll === "setting" && row.logicalKey.startsWith(CUE_QUERY_PREFIX)) {
              const env = JSON.parse(row.envelopeJson) as SyncEnvelope<{ value: string }>;
              const parsed = JSON.parse(env.payload!.value) as Record<string, unknown>;
              expect(Object.keys(parsed).sort()).toEqual(
                ["hostId", "mediaType", "requestId", "seasonNumber", "sentAt", "tmdbId"],
              );
              expect(row.envelopeJson).not.toMatch(/sk-secret|sk-leak|evil\.test|magnet:|看看最新一集|冰之城墙/);
            }
            if (row.coll === "setting" && row.logicalKey.startsWith(CUE_ANSWER_PREFIX)) {
              expect(row.envelopeJson).not.toMatch(/reel-hub|8787|WEB-DL|冰之城墙|cookie|SEID/);
            }
          }
        }
      }
    } finally {
      cluster.close();
    }
  });

  it("preserves local viewer playback and credential semantics instead of trusting the host's playable flag", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      // Seed two drives on host:
      // 1) Shared Quark drive (proxy-only brand: host answers playable=false because allowProxyStreams=false)
      // 2) Host-only local_override 123 drive (direct brand: host answers playable=true, but viewer has no credential!)
      await seedTrackedShowOnHost(cluster.repos.host, {
        driveId: "cs_quark_shared",
        provider: "quark",
        providerUid: "uid_quark",
        tmdbId: 1001,
        seasonNumber: 1,
        obtainedUpTo: 5,
      });
      await seedTrackedShowOnHost(cluster.repos.host, {
        driveId: "cs_123_private",
        provider: "pan123",
        providerUid: "uid_123_priv",
        tmdbId: 1002,
        seasonNumber: 1,
        obtainedUpTo: 5,
      });

      const hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({
        accountId: ACCOUNT_ID,
        deviceLabel: "主机",
        driveModes: { cs_123_private: "local_override", cs_quark_shared: "synced" },
      });
      if (!enabled.ok) throw new Error(enabled.message);
      expect(await hostProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      let viewerProc = await cluster.switchTo("viewer");
      expect(
        await viewerProc.sync.pairMediarySync({
          accountId: ACCOUNT_ID,
          keyOrUri: enabled.reveal.pairingUri,
          deviceLabel: "观影机",
        }),
      ).toMatchObject({ ok: true });
      expect(await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      hostMockProvider = new FakeResourceProvider({ keywordResults: {} });

      const viewerId = (await viewerProc.sync.getSyncStatusSnapshot(ACCOUNT_ID)).deviceId;
      const queryFromViewer = async (
        tmdbId: number,
        opts: { desktop?: boolean; allowProxyStreams?: boolean } = {},
      ) => {
        viewerProc = await cluster.switchTo("viewer", { desktop: opts.desktop });
        const prevRow = await viewerProc.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        const prevRev = prevRow?.remoteRev ?? 0;
        const promise = viewerProc.checkCueResources({
          repo: viewerProc.repo,
          accountId: ACCOUNT_ID,
          target: { tmdbId, mediaType: "anime", seasonNumber: 1, episodeNumber: 2 },
          ...(opts.allowProxyStreams !== undefined ? { allowProxyStreams: opts.allowProxyStreams } : {}),
        });
        await waitUntil(async () => {
          const row = await viewerProc.repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(viewerId),
          });
          return Boolean(row && row.pushedHash === row.localHash && row.remoteRev > prevRev);
        });
        const hp = await cluster.switchTo("host");
        await hp.sync.runMediarySyncNow(ACCOUNT_ID);
        await cluster.switchTo("viewer", { desktop: opts.desktop });
        await vi.advanceTimersByTimeAsync(2_500);
        return promise;
      };

      // Case A: Shared Quark drive on Web viewer with Virtual Emby OFF -> playable: false
      expect(await queryFromViewer(1001, { desktop: false, allowProxyStreams: true })).toMatchObject({
        obtained: true,
        playable: false,
      });

      // Turn Virtual Emby ON on viewer:
      // - LAN viewer (allowProxyStreams: true) CAN play Quark even though host answered playable=false!
      // - Remote viewer (allowProxyStreams: false) CANNOT play Quark (proxy-only brand).
      await setVirtualEmbyEnabled(cluster.repos.viewer, true);
      vi.advanceTimersByTime(3_000);
      expect(await queryFromViewer(1001, { desktop: false, allowProxyStreams: true })).toMatchObject({
        obtained: true,
        playable: true,
      });
      vi.advanceTimersByTime(3_000);
      expect(await queryFromViewer(1001, { desktop: false, allowProxyStreams: false })).toMatchObject({
        obtained: true,
        playable: false,
      });

      // Case B: Host-only local_override 123 drive -> host answered playable=true,
      // but viewer has empty credential payload -> viewer MUST report obtained=true, playable=false!
      vi.advanceTimersByTime(3_000);
      expect(await queryFromViewer(1002, { desktop: true, allowProxyStreams: true })).toMatchObject({
        obtained: true,
        playable: false,
      });
    } finally {
      cluster.close();
    }
  });

  it("strictly distinguishes offline, unknown_episode, empty, abort, and expired/stale or spoofed replies", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      await seedTrackedShowOnHost(cluster.repos.host, { obtainedUpTo: 3, latestAiredEpisode: 5, totalEpisodes: 12 });
      const hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({ accountId: ACCOUNT_ID, deviceLabel: "正式主机", driveModes: { cs_shared_115: "synced" } });
      if (!enabled.ok) throw new Error(enabled.message);
      const hostId = enabled.status.deviceId;
      await hostProc.sync.runMediarySyncNow(ACCOUNT_ID);

      const standbyProc = await cluster.switchTo("standby");
      const standbyPaired = await standbyProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "备用机",
      });
      if (!standbyPaired.ok) throw new Error(standbyPaired.message);
      await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID);

      let viewerProc = await cluster.switchTo("viewer");
      const viewerPaired = await viewerProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "观影机",
      });
      if (!viewerPaired.ok) throw new Error(viewerPaired.message);
      const viewerId = viewerPaired.status.deviceId;
      await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID);

      await cluster.setCinemaPolicyOnHost({ hostId, standbyIds: [standbyPaired.status.deviceId] });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("standby")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("viewer")).sync.runMediarySyncNow(ACCOUNT_ID);

      hostMockProvider = new FakeResourceProvider({ keywordResults: { 冰之城墙: [] } });

      // 1. Unknown season / out-of-range episode -> unknown_episode (never empty or offline)
      viewerProc = await cluster.switchTo("viewer");
      expect(
        await viewerProc.checkCueResources({
          repo: viewerProc.repo,
          accountId: ACCOUNT_ID,
          target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 0 },
        }),
      ).toMatchObject({ status: "unknown_episode" });

      const waitViewerQueryPushed = async (minRev: number) => {
        await waitUntil(async () => {
          const row = await cluster.repos.viewer.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(viewerId),
          });
          return Boolean(row && row.pushedHash === row.localHash && row.remoteRev >= minRev);
        });
      };

      const unknownSeasonPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 9, episodeNumber: 1 },
      });
      await waitViewerQueryPushed(1);
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await unknownSeasonPromise).toMatchObject({ status: "unknown_episode" });

      // 2. Healthy search with 0 matches -> empty, and leaves a real reply in cueAnswerKey(viewerId)
      vi.advanceTimersByTime(3_000);
      viewerProc = await cluster.switchTo("viewer");
      const emptyPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 4 },
      });
      await waitViewerQueryPushed(2);
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await emptyPromise).toMatchObject({ status: "empty", episodeNumber: 4, count: 0 });

      // 3. Stale reply & spoofed sender immunity + bounded timeout:
      // Now query episode 5 while host does NOT answer, and standby tries to forge an answer!
      vi.advanceTimersByTime(3_000);
      viewerProc = await cluster.switchTo("viewer");
      const requestsBeforeTimeout = cluster.workerRequests.length;
      const timeoutPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 5 },
      });
      await waitViewerQueryPushed(3);

      // Standby reads viewer's query and attempts to forge a reply under cueAnswerKey(viewerId)
      const sb = await cluster.switchTo("standby");
      await sb.sync.runMediarySyncNow(ACCOUNT_ID);
      const askRow = await sb.repo.getSyncStateRecord({
        accountId: ACCOUNT_ID,
        coll: "setting",
        logicalKey: cueQueryKey(viewerId),
      });
      const askVal = JSON.parse((JSON.parse(askRow!.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
      const { commitRuntimeRecord } = await import("../sync/repository-adapter");
      const sbRaw = (await sb.repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
      const sbPrior = await sb.repo.getSyncStateRecord({
        accountId: ACCOUNT_ID,
        coll: "setting",
        logicalKey: cueAnswerKey(viewerId),
      });
      await commitRuntimeRecord({
        repo: sb.repo,
        accountId: ACCOUNT_ID,
        expectedConfig: sbRaw,
        coll: "setting",
        prior: sbPrior ?? undefined,
        remoteRev: sbPrior?.remoteRev ?? 0,
        acknowledged: false,
        envelope: {
          logicalKey: cueAnswerKey(viewerId),
          deviceId: standbyPaired.status.deviceId,
          deleted: false,
          hlc: advanceHlcLocal(null, Date.now() + 1_000, standbyPaired.status.deviceId),
          payload: {
            value: JSON.stringify({
              requestId: askVal.requestId,
              tmdbId: 283428,
              mediaType: "anime",
              seasonNumber: 2,
              episodeNumber: 5,
              status: "found",
              count: 99,
              obtained: false,
              playable: false,
              aired: true,
              busy: false,
              checkedAt: Date.now(),
            }),
          },
        },
      });
      await sb.sync.runMediarySyncNow(ACCOUNT_ID);

      // Prove the stale answer actually reached the viewer before expiry.
      // Advancing the fake clock must not outrun its decryption.
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID, coll: "setting", logicalKey: cueAnswerKey(viewerId),
        });
        return !!row && JSON.parse(row.envelopeJson).deviceId === standbyPaired.status.deviceId;
      });
      for (let elapsed = 2_500; elapsed < CUE_QUERY_TTL; elapsed += 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        await viewerProc.sync.withMediarySyncAccountLock(ACCOUNT_ID, async () => undefined);
      }
      const timedOut = await timeoutPromise;
      expect(timedOut).toMatchObject({ status: "unavailable", episodeNumber: 5, obtained: false });
      const pollRequests = cluster.workerRequests.length - requestsBeforeTimeout;
      expect(pollRequests).toBeLessThanOrEqual(45);

      // 4. Caller AbortSignal immediately aborts waiting and stops polling
      const abortController = new AbortController();
      viewerProc = await cluster.switchTo("viewer");
      const abortedPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 5 },
        signal: abortController.signal,
      });
      await waitViewerQueryPushed(4);
      abortController.abort(new DOMException("User stopped generation", "AbortError"));
      await expect(abortedPromise).rejects.toThrow(/User stopped generation|AbortError/);
      const countAfterAbort = cluster.workerRequests.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(cluster.workerRequests.length).toBe(countAfterAbort);

      // 5. Official host offline (even while standby is still online!) -> reports offline, never empty/unavailable
      cluster.online.delete("host");
      vi.advanceTimersByTime(240_000); // > PRESENCE_ONLINE_WINDOW_MS (180s)
      await (await cluster.switchTo("standby")).sync.runMediarySyncNow(ACCOUNT_ID);
      viewerProc = await cluster.switchTo("viewer");
      // Latest-episode lookup with host offline cannot invent a stale episodeNumber
      const offlineLatest = await viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2 },
      });
      expect(offlineLatest).toMatchObject({ status: "offline" });
      expect("checkedAt" in offlineLatest).toBe(false);

      // Specific known episode with host offline preserves local obtained/playable facts with status: "offline"
      await setVirtualEmbyEnabled(cluster.repos.viewer, true);
      const offlineKnown = await viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 1 },
      });
      expect(offlineKnown).toMatchObject({
        status: "offline",
        episodeNumber: 1,
        obtained: true,
        playable: true,
        count: 0,
      });
    } finally {
      cluster.close();
    }
  });

  it("serializes concurrent viewer lookups without cross-talk, seamlessly follows cinema host transfer, and blocks quarantined devices from running local search", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      await seedTrackedShowOnHost(cluster.repos.host, { obtainedUpTo: 2, latestAiredEpisode: 5, totalEpisodes: 12 });
      let hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({ accountId: ACCOUNT_ID, deviceLabel: "甲主机", driveModes: { cs_shared_115: "synced" } });
      if (!enabled.ok) throw new Error(enabled.message);
      const hostId = enabled.status.deviceId;
      await hostProc.sync.runMediarySyncNow(ACCOUNT_ID);

      let standbyProc = await cluster.switchTo("standby");
      const standbyPaired = await standbyProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "乙备机",
      });
      if (!standbyPaired.ok) throw new Error(standbyPaired.message);
      const standbyId = standbyPaired.status.deviceId;
      await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID);

      let viewerProc = await cluster.switchTo("viewer");
      const viewerPaired = await viewerProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "丙观影端",
      });
      if (!viewerPaired.ok) throw new Error(viewerPaired.message);
      const viewerId = viewerPaired.status.deviceId;
      await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID);

      await cluster.setCinemaPolicyOnHost({ hostId, standbyIds: [standbyId] });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("standby")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("viewer")).sync.runMediarySyncNow(ACCOUNT_ID);

      // Host matches ONLY S02E03 (candidate 1), while S02E04 has 0 matching candidates
      hostMockProvider = new FakeResourceProvider({
        keywordResults: {
          冰之城墙: [{ title: "冰之城墙 S02E03 1080p 中字" }],
        },
      });
      hostMockModel = new MockLanguageModelV3({
        doGenerate: async (opts) => {
          const promptText = JSON.stringify(opts.prompt);
          const isEp3 = promptText.includes('\\"episode\\":\\"S02E03\\"') || promptText.includes('"episode":"S02E03"');
          return {
            content: [{ type: "text", text: isEp3 ? "[1]" : "[]" }],
            finishReason: { unified: "stop", raw: undefined },
            warnings: [],
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          };
        },
      });

      // 1. Concurrent parallel lookups on the same viewer (S02E03 & S02E04) must not overwrite or cross-talk
      viewerProc = await cluster.switchTo("viewer");
      const pEp3 = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 3 },
      });
      const pEp4 = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 4 },
      });

      // Resolve first queued lookup (S02E03)
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        return Boolean(row && row.pushedHash === row.localHash && row.remoteRev === 1);
      });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);

      // Now second queued lookup (S02E04) automatically takes the slot and pushes rev 2
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        return Boolean(row && row.pushedHash === row.localHash && row.remoteRev === 2);
      });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);

      const [resEp3, resEp4] = await Promise.all([pEp3, pEp4]);
      expect(resEp3).toMatchObject({ episodeNumber: 3, status: "found", count: 1 });
      expect(resEp4).toMatchObject({ episodeNumber: 4, status: "empty", count: 0 });

      // 2. Official cinema transfer: host transfers official host role to standby!
      // Before viewer syncs (still within fresh window), viewer queries S02E03 -> seamlessly redirects to new host (standby)!
      hostProc = await cluster.switchTo("host");
      const hSnap = await hostProc.sync.getSyncStatusSnapshot(ACCOUNT_ID);
      expect(
        await hostProc.sync.changeMediaryCinema({
          accountId: ACCOUNT_ID,
          revision: hSnap.cinema!.rev,
          operation: "transfer",
          deviceId: standbyId,
        }),
      ).toMatchObject({ ok: true });
      await (await cluster.switchTo("standby")).sync.runMediarySyncNow(ACCOUNT_ID);

      viewerProc = await cluster.switchTo("viewer");
      const afterTransferPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 3 },
      });
      // First push discovers standbyId is now host and redirects immediately (pushing rev 4 addressed to standbyId)
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        if (!row || row.pushedHash !== row.localHash) return false;
        const env = JSON.parse(row.envelopeJson) as SyncEnvelope<{ value: string }>;
        return JSON.parse(env.payload!.value).hostId === standbyId;
      });
      // Old host ignores it; new host (standby) answers it without recursion!
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      standbyProc = await cluster.switchTo("standby");
      expect(await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await afterTransferPromise).toMatchObject({ episodeNumber: 3, status: "found", count: 1 });

      // Promoted standby itself now uses the local host path directly without writing any cueQueryKey
      standbyProc = await cluster.switchTo("standby");
      const directOnNewHost = await standbyProc.checkCueResources({
        repo: standbyProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 3 },
      });
      expect(directOnNewHost).toMatchObject({ episodeNumber: 3, status: "found", count: 1 });
      expect(
        await standbyProc.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(standbyId),
        }),
      ).toBeNull();

      // 3. Transfer back to original vault-owner host, then evict viewer -> viewer enters quarantined state and must NOT run local search or model
      const sbSnap = await standbyProc.sync.getSyncStatusSnapshot(ACCOUNT_ID);
      expect(
        await standbyProc.sync.changeMediaryCinema({
          accountId: ACCOUNT_ID,
          revision: sbSnap.cinema!.rev,
          operation: "transfer",
          deviceId: hostId,
        }),
      ).toMatchObject({ ok: true });
      hostProc = await cluster.switchTo("host");
      await hostProc.sync.runMediarySyncNow(ACCOUNT_ID);
      expect(
        await hostProc.sync.evictMediarySyncDevice({ accountId: ACCOUNT_ID, deviceId: viewerId }),
      ).toMatchObject({ ok: true });
      viewerProc = await cluster.switchTo("viewer");
      await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID);

      const forbiddenProvider = new FakeResourceProvider({
        keywordResults: { 冰之城墙: [{ title: "冰之城墙 S02E03" }] },
      });
      const spySearch = vi.spyOn(forbiddenProvider, "search");
      const quarantinedLatest = await viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2 },
        provider: forbiddenProvider,
      });
      expect(quarantinedLatest).toMatchObject({ status: "unavailable" });
      expect("checkedAt" in quarantinedLatest).toBe(false);
      expect(spySearch).not.toHaveBeenCalled();
    } finally {
      cluster.close();
    }
  });

  it("binds drive-scoped viewer & standby lookups to the exact portable driveKey so a Quark workspace never receives 115 magnet evidence or triggers conditional fill, while preserving unscoped multi-drive lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      // Host connects BOTH 115 (magnet-capable) and Quark (share-only)
      await seedTrackedShowOnHost(cluster.repos.host, {
        driveId: "cs_host_quark_private_id",
        provider: "quark",
        providerUid: "uid_quark_scope",
        tmdbId: 283428,
        seasonNumber: 2,
        totalEpisodes: 14,
        latestAiredEpisode: 11,
        obtainedUpTo: 10,
      });
      await cluster.repos.host.upsertConnectedStorage({
        id: "cs_host_115_private_id",
        accountId: ACCOUNT_ID,
        provider: "pan115",
        providerUid: "uid_115_scope",
        label: "主机115",
        rootCid: "root115",
        moviesCid: "m115",
        tvCid: "t115",
        animeCid: "a115",
        payload: { cookie: "UID=115; CID=115; SEID=115", meta: { credentialEpoch: 1 } },
        createdAt: T0_ISO,
      });

      const hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({
        accountId: ACCOUNT_ID,
        deviceLabel: "正式主机",
        driveModes: {
          cs_host_quark_private_id: "synced",
          cs_host_115_private_id: "synced",
        },
      });
      if (!enabled.ok) throw new Error(enabled.message);
      const hostId = enabled.status.deviceId;
      expect(await hostProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      const standbyProc = await cluster.switchTo("standby");
      const standbyPaired = await standbyProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "备用机",
      });
      if (!standbyPaired.ok) throw new Error(standbyPaired.message);
      const standbyId = standbyPaired.status.deviceId;
      expect(await standbyProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      const viewerProc = await cluster.switchTo("viewer");
      const viewerPaired = await viewerProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "观影机",
      });
      if (!viewerPaired.ok) throw new Error(viewerPaired.message);
      expect(await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });

      await cluster.setCinemaPolicyOnHost({ hostId, standbyIds: [standbyId] });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("standby")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("viewer")).sync.runMediarySyncNow(ACCOUNT_ID);

      // Host search source ONLY has magnet hits for pan115; Quark has NO configured source!
      hostProviderResolver = (providers) => {
        if (providers.includes("pan115")) {
          return new FakeResourceProvider({
            keywordResults: {
              冰之城墙: [{ title: "冰之城墙 S02E11 4K 磁力" }],
            },
          });
        }
        return {
          search: async () => ({
            id: "unconfigured-quark",
            createdAt: T0_ISO,
            keyword: "冰之城墙",
            provider: "unconfigured",
            candidates: [],
          }),
        } as unknown as FakeResourceProvider;
      };
      hostMockModel = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text", text: "[1]" }],
          finishReason: { unified: "stop", raw: undefined },
          warnings: [],
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
        }),
      });

      const runRoundTrip = async (
        requester: "viewer" | "standby",
        storageId: string | null | undefined,
      ) => {
        const proc = await cluster.switchTo(requester);
        const snap = await proc.sync.getSyncStatusSnapshot(ACCOUNT_ID);
        const prevRow = await proc.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(snap.deviceId),
        });
        const prevRev = prevRow?.remoteRev ?? 0;
        const promise = proc.checkCueResources({
          repo: proc.repo,
          accountId: ACCOUNT_ID,
          storageId,
          target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 11 },
        });
        await waitUntil(async () => {
          const row = await proc.repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(snap.deviceId),
          });
          return Boolean(row && row.pushedHash === row.localHash && row.remoteRev > prevRev);
        });
        const hp = await cluster.switchTo("host");
        expect(await hp.sync.runMediarySyncNow(ACCOUNT_ID)).toMatchObject({ ok: true });
        await cluster.switchTo(requester);
        await vi.advanceTimersByTimeAsync(2_500);
        return { answer: await promise, deviceId: snap.deviceId };
      };

      for (const requester of ["viewer", "standby"] as const) {
        const drives = await cluster.repos[requester].listConnectedStorages(ACCOUNT_ID);
        const localQuark = drives.find((d) => d.provider === "quark" && d.providerUid === "uid_quark_scope")!;
        const local115 = drives.find((d) => d.provider === "pan115" && d.providerUid === "uid_115_scope")!;
        expect(localQuark).toBeTruthy();
        expect(local115).toBeTruthy();
        // Synced peers materialize their own local storageId distinct from host's private storageId
        expect(localQuark.id).not.toBe("cs_host_quark_private_id");

        // 1. Quark-scoped lookup MUST only search ["quark"], never ["pan115"], and return unconfigured (count: 0)
        hostProviderCalls = [];
        vi.advanceTimersByTime(3_000);
        const { answer: quarkAnswer, deviceId } = await runRoundTrip(requester, localQuark.id);
        expect(hostProviderCalls).toEqual([["quark"]]);
        expect(quarkAnswer).toMatchObject({
          status: "unconfigured",
          count: 0,
          episodeNumber: 11,
          driveKey: "quark:uid_quark_scope",
        });

        // Inspect wire envelopes: portable driveKey only, zero local storageIds / sourceSetup / secrets
        const askRow = await cluster.repos[requester].getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(deviceId),
        });
        const replyRow = await cluster.repos[requester].getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueAnswerKey(deviceId),
        });
        const askPayload = JSON.parse((JSON.parse(askRow!.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
        const replyPayload = JSON.parse((JSON.parse(replyRow!.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
        expect(askPayload.driveKey).toBe("quark:uid_quark_scope");
        expect(replyPayload.driveKey).toBe("quark:uid_quark_scope");
        expect(Object.keys(askPayload).sort()).toEqual([
          "driveKey",
          "episodeNumber",
          "hostId",
          "mediaType",
          "requestId",
          "seasonNumber",
          "sentAt",
          "tmdbId",
        ]);
        expect(Object.keys(replyPayload).sort()).toEqual([
          "aired",
          "busy",
          "checkedAt",
          "count",
          "driveKey",
          "episodeNumber",
          "mediaType",
          "obtained",
          "playable",
          "requestId",
          "seasonNumber",
          "status",
          "tmdbId",
        ]);
        expect(askRow!.envelopeJson).not.toContain(localQuark.id);
        expect(askRow!.envelopeJson).not.toContain("cs_host_quark_private_id");
        expect(replyPayload).not.toHaveProperty("sourceSetup");
        expect(replyRow!.envelopeJson).not.toMatch(/sourceSetup|connect_drive|"configure"|SEID|cookie/);

        // 2. Conditional fill ("有就帮我收了") in Quark workspace MUST NOT dispatch even if prior evidence had an unscoped found!
        hostProviderCalls = [];
        vi.advanceTimersByTime(3_000);
        const reqProc = await cluster.switchTo(requester);
        const priorUnscopedFound = {
          tmdbId: 283428,
          mediaType: "anime" as const,
          title: "冰之城墙",
          year: 2026,
          seasonNumber: 2,
          lookup: {
            tmdbId: 283428,
            mediaType: "anime" as const,
            seasonNumber: 2,
            episodeNumber: 11,
            status: "found" as const,
            count: 2,
            obtained: false,
            playable: false,
            aired: true,
            busy: false,
            checkedAt: Date.now(),
          },
        };
        const decisionModel = new MockLanguageModelV3({
          doGenerate: async () => ({
            content: [{
              type: "text",
              text: JSON.stringify({
                action: "acquire_episode",
                key: "tv:283428",
                conditional: true,
                seasonNumber: 2,
                episodeNumber: 11,
              }),
            }],
            finishReason: { unified: "stop", raw: undefined },
            warnings: [],
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
          }),
        });
        const guard = reqProc.createCueTurnGuard({ verifiedMedia: [priorUnscopedFound] });
        const runAction = reqProc.directCueActions(
          {
            id: `turn-${requester}-quark`,
            current: "有就帮我收了",
            previous: [],
            model: () => decisionModel,
            signal: new AbortController().signal,
            previousEvidence: [priorUnscopedFound],
            allowProxyStreams: true,
          },
          guard,
          reqProc.repo,
          { accountId: ACCOUNT_ID, connectedStorageId: localQuark.id },
        );
        const prevRev = (await reqProc.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(deviceId),
        }))?.remoteRev ?? 0;
        const actionPromise = runAction(
          {
            action: "acquire_series",
            tmdbId: 283428,
            mediaType: "anime",
            title: "冰之城墙",
            seasonNumber: 2,
            episodeNumber: 11,
          },
          priorUnscopedFound,
        );
        await waitUntil(async () => {
          const row = await reqProc.repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(deviceId),
          });
          return Boolean(row && row.pushedHash === row.localHash && row.remoteRev > prevRev);
        });
        await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
        await cluster.switchTo(requester);
        await vi.advanceTimersByTimeAsync(2_500);
        const actionResult = await actionPromise;
        expect(actionResult).toMatchObject({ ok: false, status: "unconfigured" });
        expect(hostProviderCalls).toEqual([["quark"]]);
        // Zero orders or workflow runs created on any peer
        for (const tag of ["host", "standby", "viewer"] as const) {
          const rows = await cluster.repos[tag].listSyncStateRecords(ACCOUNT_ID);
          expect(rows.filter((r) => r.coll === "lease" && r.logicalKey.startsWith("acquire:"))).toEqual([]);
          expect(await cluster.repos[tag].listActiveWorkflowRuns({ accountId: ACCOUNT_ID, connectedStorageId: null })).toEqual([]);
        }

        // 3. Unscoped lookup preserves multi-drive search and finds 115 magnet candidates
        hostProviderCalls = [];
        vi.advanceTimersByTime(3_000);
        const { answer: unscopedAnswer } = await runRoundTrip(requester, null);
        expect(hostProviderCalls).toHaveLength(1);
        expect([...hostProviderCalls[0]!].sort()).toEqual(["pan115", "quark"]);
        expect(unscopedAnswer).toMatchObject({ status: "found", count: 1, episodeNumber: 11 });
        expect(unscopedAnswer).not.toHaveProperty("driveKey");

        // 4. 115-scoped lookup only searches ["pan115"] and returns drive-bound positive evidence (without spurious partial)
        hostProviderCalls = [];
        vi.advanceTimersByTime(3_000);
        const { answer: pan115Answer } = await runRoundTrip(requester, local115.id);
        expect(hostProviderCalls).toEqual([["pan115"]]);
        expect(pan115Answer).toMatchObject({
          status: "found",
          count: 1,
          episodeNumber: 11,
          driveKey: "115:uid_115_scope",
        });
        expect(pan115Answer).not.toHaveProperty("partial");

        // 5. Even a same-turn fresh lookup bound to 115 MUST NOT authorize conditional fill in the Quark workspace
        hostProviderCalls = [];
        vi.advanceTimersByTime(3_000);
        const reqProc2 = await cluster.switchTo(requester);
        const crossDriveGuard = reqProc2.createCueTurnGuard({ verifiedMedia: [priorUnscopedFound] });
        if ("checkedAt" in pan115Answer) {
          crossDriveGuard.rememberMedia([{ ...priorUnscopedFound, lookup: pan115Answer }], true);
        }
        const crossDriveAction = reqProc2.directCueActions(
          {
            id: `turn-${requester}-cross-drive`,
            current: "有就帮我收了",
            previous: [],
            model: () => decisionModel,
            signal: new AbortController().signal,
            previousEvidence: [],
            allowProxyStreams: true,
          },
          crossDriveGuard,
          reqProc2.repo,
          { accountId: ACCOUNT_ID, connectedStorageId: localQuark.id },
        );
        const prevRev2 = (await reqProc2.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(deviceId),
        }))?.remoteRev ?? 0;
        const crossDrivePromise = crossDriveAction(
          {
            action: "acquire_series",
            tmdbId: 283428,
            mediaType: "anime",
            title: "冰之城墙",
            seasonNumber: 2,
            episodeNumber: 11,
          },
          priorUnscopedFound,
        );
        await waitUntil(async () => {
          const row = await reqProc2.repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(deviceId),
          });
          return Boolean(row && row.pushedHash === row.localHash && row.remoteRev > prevRev2);
        });
        await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
        await cluster.switchTo(requester);
        await vi.advanceTimersByTimeAsync(2_500);
        expect(await crossDrivePromise).toMatchObject({ ok: false, status: "unconfigured" });
        expect(hostProviderCalls).toEqual([["quark"]]);
      }
    } finally {
      cluster.close();
    }
  });

  it("fails closed on legacy unbound host replies, missing or cross-account drives, and preserves true partial evidence without syncing sourceSetup", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const cluster = createClusterHarness();

    try {
      await seedTrackedShowOnHost(cluster.repos.host, {
        driveId: "cs_host_quark",
        provider: "quark",
        providerUid: "uid_quark_edge",
        tmdbId: 283428,
        seasonNumber: 2,
        totalEpisodes: 14,
        latestAiredEpisode: 11,
        obtainedUpTo: 10,
      });
      await cluster.repos.host.upsertConnectedStorage({
        id: "cs_host_115",
        accountId: ACCOUNT_ID,
        provider: "pan115",
        providerUid: "uid_115_edge",
        label: "主机115",
        rootCid: "r115",
        moviesCid: "m115",
        tvCid: "t115",
        animeCid: "a115",
        payload: { cookie: "UID=1; CID=2; SEID=3", meta: { credentialEpoch: 1 } },
        createdAt: T0_ISO,
      });

      const hostProc = await cluster.switchTo("host");
      const enabled = await hostProc.sync.enableMediarySync({
        accountId: ACCOUNT_ID,
        deviceLabel: "正式主机",
        driveModes: { cs_host_quark: "synced", cs_host_115: "synced" },
      });
      if (!enabled.ok) throw new Error(enabled.message);
      const hostId = enabled.status.deviceId;
      await hostProc.sync.runMediarySyncNow(ACCOUNT_ID);

      let viewerProc = await cluster.switchTo("viewer");
      const viewerPaired = await viewerProc.sync.pairMediarySync({
        accountId: ACCOUNT_ID,
        keyOrUri: enabled.reveal.pairingUri,
        deviceLabel: "观影端",
      });
      if (!viewerPaired.ok) throw new Error(viewerPaired.message);
      const viewerId = viewerPaired.status.deviceId;
      await viewerProc.sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await (await cluster.switchTo("viewer")).sync.runMediarySyncNow(ACCOUNT_ID);

      const viewerDrives = await cluster.repos.viewer.listConnectedStorages(ACCOUNT_ID);
      const viewerQuark = viewerDrives.find((d) => d.provider === "quark" && d.providerUid === "uid_quark_edge")!;
      expect(viewerQuark).toBeTruthy();

      // 1. Viewer with unknown/missing local storageId fails closed as unavailable without pushing any query
      viewerProc = await cluster.switchTo("viewer");
      const missingLocal = await viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        storageId: "cs_nonexistent_workspace",
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 11 },
      });
      expect(missingLocal).toMatchObject({ status: "unavailable", count: 0, episodeNumber: 11 });
      expect(
        await viewerProc.repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        }),
      ).toBeNull();

      // 2. Host returns partial=true (degraded source with match) -> synced reply preserves partial=true and omits sourceSetup
      hostProviderResolver = () => ({
        search: async () => ({
          id: "degraded-quark",
          createdAt: T0_ISO,
          keyword: "冰之城墙",
          provider: "connector",
          sourceHealth: { status: "degraded", unhealthySources: ["backup"] },
          candidates: [{
            id: "c1",
            title: "冰之城墙 S02E11 夸克分享",
            providerPayload: { url: "https://pan.quark.cn/s/secret" },
          }],
        }),
      }) as unknown as FakeResourceProvider;
      hostMockModel = new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text", text: "[1]" }],
          finishReason: { unified: "stop", raw: undefined },
          warnings: [],
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
        }),
      });

      viewerProc = await cluster.switchTo("viewer");
      const partialPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        storageId: viewerQuark.id,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 11 },
      });
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        return Boolean(row && row.pushedHash === row.localHash && row.remoteRev >= 1);
      });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      const partialResult = await partialPromise;
      expect(partialResult).toMatchObject({
        status: "found",
        count: 1,
        partial: true,
        driveKey: "quark:uid_quark_edge",
      });
      expect(partialResult).not.toHaveProperty("sourceSetup");

      // 3. Legacy host simulation: host replies to the same requestId WITHOUT driveKey (unscoped found=5)
      // Viewer MUST reject it as unverified (unavailable, count=0) and never accept positive evidence!
      vi.advanceTimersByTime(3_000);
      viewerProc = await cluster.switchTo("viewer");
      const legacyPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        storageId: viewerQuark.id,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 11 },
      });
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        return Boolean(row && row.pushedHash === row.localHash && row.remoteRev >= 2);
      });
      // Host pulls the query (replicaOnly so new answerCueQueries doesn't answer it), then writes a legacy reply lacking driveKey
      const hp = await cluster.switchTo("host");
      await hp.sync.runMediarySyncNow(ACCOUNT_ID, { replicaOnly: true });
      const hostAskRow = await hp.repo.getSyncStateRecord({
        accountId: ACCOUNT_ID,
        coll: "setting",
        logicalKey: cueQueryKey(viewerId),
      });
      const askObj = JSON.parse((JSON.parse(hostAskRow!.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
      const { commitRuntimeRecord } = await import("../sync/repository-adapter");
      const hostCfgRaw = (await hp.repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
      const hostPrevAns = await hp.repo.getSyncStateRecord({
        accountId: ACCOUNT_ID,
        coll: "setting",
        logicalKey: cueAnswerKey(viewerId),
      });
      await commitRuntimeRecord({
        repo: hp.repo,
        accountId: ACCOUNT_ID,
        expectedConfig: hostCfgRaw,
        coll: "setting",
        prior: hostPrevAns ?? undefined,
        remoteRev: hostPrevAns?.remoteRev ?? 0,
        acknowledged: false,
        envelope: {
          logicalKey: cueAnswerKey(viewerId),
          deviceId: hostId,
          deleted: false,
          hlc: advanceHlcLocal(null, Date.now() + 100, hostId),
          payload: {
            value: JSON.stringify({
              requestId: askObj.requestId,
              tmdbId: 283428,
              mediaType: "anime",
              seasonNumber: 2,
              episodeNumber: 11,
              status: "found",
              count: 5,
              obtained: false,
              playable: false,
              aired: true,
              busy: false,
              checkedAt: Date.now(),
            }),
          },
        },
      });
      await hp.sync.runMediarySyncNow(ACCOUNT_ID, { replicaOnly: true });
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      const legacyResult = await legacyPromise;
      expect(legacyResult).toMatchObject({ status: "unavailable", count: 0, episodeNumber: 11 });

      // 4. Host missing the requested drive in this account (even if another account has the same driveKey and host still has 115!)
      // Host MUST NOT search 115 or the other account; MUST reply drive-bound error -> unavailable
      cluster.dbs.host.prepare("DELETE FROM connected_storages WHERE id = ?").run("cs_host_quark");
      await cluster.repos.host.upsertConnectedStorage({
        id: "cs_other_account_quark",
        accountId: "acct_other",
        provider: "quark",
        providerUid: "uid_quark_edge",
        label: "他人夸克",
        rootCid: "r",
        moviesCid: "m",
        tvCid: "t",
        animeCid: "a",
        payload: { cookie: "other=1", meta: { credentialEpoch: 1 } },
        createdAt: T0_ISO,
      });
      hostProviderCalls = [];
      hostProviderResolver = () => new FakeResourceProvider({
        keywordResults: { 冰之城墙: [{ title: "冰之城墙 S02E11 115磁力" }] },
      });

      vi.advanceTimersByTime(3_000);
      viewerProc = await cluster.switchTo("viewer");
      const hostMissingPromise = viewerProc.checkCueResources({
        repo: viewerProc.repo,
        accountId: ACCOUNT_ID,
        storageId: viewerQuark.id,
        target: { tmdbId: 283428, mediaType: "anime", seasonNumber: 2, episodeNumber: 11 },
      });
      await waitUntil(async () => {
        const row = await cluster.repos.viewer.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        return Boolean(row && row.pushedHash === row.localHash && row.remoteRev >= 3);
      });
      await (await cluster.switchTo("host")).sync.runMediarySyncNow(ACCOUNT_ID);
      await cluster.switchTo("viewer");
      await vi.advanceTimersByTimeAsync(2_500);
      const hostMissingResult = await hostMissingPromise;
      expect(hostMissingResult).toMatchObject({ status: "unavailable", count: 0, episodeNumber: 11 });
      expect(hostProviderCalls).toEqual([]);
    } finally {
      cluster.close();
    }
  });
});
