import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  InMemoryWorkflowRepository,
  MEDIA_SERVER_SETTING_KEYS,
  movieAnchorSeason,
  type MediaTitle,
  type TrackedSeason,
  type WorkflowRepository,
} from "@media-track/workflow";

// tmdb-cache (imported by search-page / title-hub) marks itself server-only; plain Node has no such package.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(vi.mock as any)("server-only", () => ({}), { virtual: true });

// Ensure workflow-runtime's module-internal getWorkflowRepository() resolves to a
// proxy backed by `activeRepo` instead of requiring a live Postgres server.
process.env.MEDIA_TRACK_POSTGRES_URL =
  process.env.MEDIA_TRACK_POSTGRES_URL || "postgres://test:test@127.0.0.1:5432/test";

let activeRepo = new InMemoryWorkflowRepository();
const repoProxy = new Proxy({} as WorkflowRepository, {
  get(_target, prop) {
    const value = Reflect.get(activeRepo, prop, activeRepo);
    return typeof value === "function" ? value.bind(activeRepo) : value;
  },
});

vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    createPostgresWorkflowRepositorySync: () => repoProxy,
    createSqliteWorkflowRepository: () => repoProxy,
    createTmdbSearchProvider: () => ({
      searchMedia: async ({ query }: { query: string }) => {
        if (query.includes("沙丘")) {
          return [
            {
              tmdbId: 438631,
              mediaType: "movie",
              title: "沙丘",
              originalTitle: "Dune",
              year: 2021,
              overview: "Dune 2021",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
            {
              tmdbId: 841,
              mediaType: "movie",
              title: "沙丘",
              originalTitle: "Dune",
              year: 1984,
              overview: "Dune 1984",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
          ];
        }
        return [];
      },
    }),
  };
});

// Avoid live GitHub network calls inside loadUpdateView during unit tests.
vi.mock("../release-feed-server", () => ({
  fetchReleaseFeed: vi.fn(async () => []),
  fetchCommitRelation: vi.fn(async () => null),
  fetchLatestDesktopRelease: vi.fn(async () => null),
  invalidateReleaseFeedCache: vi.fn(),
}));

// Simulate a remote Cloudflare Tunnel request with NO mt_session cookie.
// If any agent-service accidentally falls back to getCurrentAccountId() /
// requireAuthenticatedAccountId(), it will hit acct_unauthenticated and fail.
const remoteHeaders = new Headers({ "cf-ray": "9a1b2c3d4e5f-NRT" });
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => remoteHeaders),
  cookies: vi.fn(async () => ({
    get: () => undefined,
  })),
}));

import { getCurrentAccountId, UNAUTHENTICATED_ACCOUNT_ID } from "../workflow-runtime";
import {
  acquireMediaService,
  adminDestructiveActionService,
  adminManageEndpointsService,
  assertWritable,
  cancelRunService,
  deleteAgentMemoryService,
  deleteSubtitleService,
  getActivityService,
  getConfigAndMemoryService,
  getMcpAdminStatus,
  getSystemStatusService,
  importForeignWorkService,
  inspectTitleService,
  installSubtitleService,
  listLibraryService,
  manageReplacementService,
  requestReplacementService,
  resolveCanonicalSubtitleMediaType,
  runWorkflowActionService,
  searchMediaService,
  searchSubtitlesService,
  setMcpAdminMode,
  untrackTitleService,
  updatePreferencesService,
} from "./index";

const ACCOUNT_ID = "acct_default";
const DRIVE_ID = "cs_pan115_main";
const NOW = "2026-12-01T10:00:00.000Z";

async function seedOwnerAndDrive(
  repo: InMemoryWorkflowRepository,
  options: { driveStatus?: "active" | "frozen" } = {},
) {
  await repo.createAccount({
    id: ACCOUNT_ID,
    username: "owner",
    passwordHash: "scrypt:salt:hash",
    groupId: null,
    isOwner: true,
    createdAt: NOW,
  });
  await repo.upsertConnectedStorage({
    id: DRIVE_ID,
    accountId: ACCOUNT_ID,
    provider: "pan115",
    providerUid: "115_999888",
    label: "主网盘",
    payload: { cookie: "UID=115_999888; CID=c; SEID=s" },
    createdAt: NOW,
  });
  if (options.driveStatus === "frozen") {
    await repo.setConnectedStorageStatus(DRIVE_ID, "frozen", "expired", NOW);
  }
}

async function seedTrackedShow(
  repo: InMemoryWorkflowRepository,
  input: {
    tmdbId: number;
    type: "tv" | "anime";
    title: string;
    totalEpisodes?: number;
    obtainedCount?: number;
    status?: "active" | "completed";
    runStatus?: "queued" | "running" | "succeeded" | "failed";
    runKind?: "type2_init" | "type3_monitor" | "replace_request";
    runId?: string;
    auditEvents?: Array<{ type: string; message: string; at: string; data?: Record<string, unknown> }>;
  },
) {
  const mediaTitle: MediaTitle = {
    id: `tmdb_tv_${input.tmdbId}`,
    tmdbId: input.tmdbId,
    type: input.type,
    title: input.title,
    originalTitle: input.title,
    year: 2025,
    aliases: [],
  };
  const total = input.totalEpisodes ?? 16;
  const season: TrackedSeason = {
    id: `tmdb_tv_${input.tmdbId}_s1`,
    mediaTitleId: mediaTitle.id,
    seasonNumber: 1,
    status: input.status ?? "active",
    qualityPreference: "high",
    storageDirectoryId: "dir_s1",
    totalEpisodes: total,
    latestAiredEpisode: total,
    latestAiredSource: "metadata",
  };
  const obtainedCount = input.obtainedCount ?? total;
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: total,
    latestAiredEpisode: total,
  }).map((ep, idx) => ({
    ...ep,
    obtained: idx < obtainedCount,
  }));

  await repo.saveWorkflowRunSnapshot({
    accountId: ACCOUNT_ID,
    connectedStorageId: DRIVE_ID,
    title: mediaTitle,
    season,
    workflowRun: {
      id: input.runId ?? `run_${input.tmdbId}_s1`,
      kind: input.runKind ?? "type2_init",
      status: input.runStatus ?? "succeeded",
      trackedSeasonId: season.id,
      startedAt: NOW,
      finishedAt: input.runStatus === "queued" || input.runStatus === "running" ? null : NOW,
      auditEvents: input.auditEvents ?? [],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

describe("agent-services", () => {
  const originalEnv = { ...process.env };
  let tempDir: string;

  beforeEach(() => {
    activeRepo = new InMemoryWorkflowRepository();
    process.env = { ...originalEnv };
    delete process.env.MEDIA_TRACK_DEMO_MODE;
    delete process.env.MEDIA_TRACK_AGENT_ADAPTER;
    delete process.env.MEDIA_TRACK_DESKTOP;
    delete process.env.MEDIA_TRACK_SEARCH_PROVIDER;
    delete process.env.MEDIA_TRACK_STORAGE_ADAPTER;
    tempDir = mkdtempSync(join(tmpdir(), "agent-services-test-"));
    process.env.MEDIA_TRACK_SUBTITLES_DIR = tempDir;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe("remote cf-ray no-cookie execution & demo gate", () => {
    it("cookie helper sees unauthenticated sentinel under cf-ray, yet services execute cleanly with explicit accountId", async () => {
      await seedOwnerAndDrive(activeRepo);
      await seedTrackedShow(activeRepo, {
        tmdbId: 283428,
        type: "anime",
        title: "葬送的芙莉莲",
        totalEpisodes: 20,
        obtainedCount: 5,
      });

      // Confirm the simulated request really looks unauthenticated to cookie-based auth
      expect(await getCurrentAccountId()).toBe(UNAUTHENTICATED_ACCOUNT_ID);

      // Search, library, inspect, replacement, preferences all succeed with explicit accountId
      const searchRes = await searchMediaService(ACCOUNT_ID, { query: "三体" });
      expect(searchRes.ok).toBe(true);

      const libRes = await listLibraryService(ACCOUNT_ID, { filter: "missing" });
      expect(libRes.ok).toBe(true);
      if (libRes.ok) {
        expect(libRes.data.items).toHaveLength(1);
        expect(libRes.data.items[0]!.seasons[0]!.missingCount).toBe(15);
        expect(libRes.data.items[0]!.seasons[0]!.missingCodes).toHaveLength(12);
      }

      const inspectRes = await inspectTitleService(ACCOUNT_ID, {
        tmdbId: 283428,
        mediaType: "tv",
      });
      expect(inspectRes.ok).toBe(true);
      if (inspectRes.ok) {
        expect(inspectRes.data.mediaType).toBe("anime");
      }

      const repRes = await requestReplacementService(ACCOUNT_ID, {
        tmdbId: 283428,
        mediaType: "anime",
        body: "第 1 集画质模糊请换源",
        episodeTags: ["S01E01"],
      });
      expect(repRes.ok).toBe(true);
      if (repRes.ok) {
        expect(repRes.summary).toContain("旧文件");
        expect(repRes.data.queueStatus).toBe("queued");
      }
    });

    it("enforces DEMO_READ_ONLY via assertWritable() on mutating services", async () => {
      process.env.MEDIA_TRACK_DEMO_MODE = "1";
      expect(assertWritable()).toMatchObject({ ok: false, code: "DEMO_READ_ONLY" });

      const acquireRes = await acquireMediaService(ACCOUNT_ID, { query: "三体" });
      expect(acquireRes).toMatchObject({ ok: false, code: "DEMO_READ_ONLY" });

      const subRes = await deleteSubtitleService(ACCOUNT_ID, {
        subtitleId: "lsub_0123456789abcdef",
      });
      expect(subRes).toMatchObject({ ok: false, code: "DEMO_READ_ONLY" });

      const adminRes = await adminManageEndpointsService(ACCOUNT_ID, {
        tmdbApiKey: "abc",
      });
      expect(adminRes).toMatchObject({ ok: false, code: "DEMO_READ_ONLY" });
    });
  });

  describe("mcp:admin 3-state gate & timed expiry", () => {
    it("defaults to off, supports on/timed, and expires timed mode once Date.now() >= until", async () => {
      const initial = await getMcpAdminStatus(activeRepo);
      expect(initial).toEqual({ mode: "off", enabled: false, until: null, remainingSeconds: null });

      const onStatus = await setMcpAdminMode(activeRepo, "on");
      expect(onStatus.mode).toBe("on");
      expect(onStatus.enabled).toBe(true);

      const timedStatus = await setMcpAdminMode(activeRepo, "timed", 15);
      expect(timedStatus.mode).toBe("timed");
      expect(timedStatus.enabled).toBe(true);
      expect(timedStatus.until).toBeTruthy();

      const untilMs = Date.parse(timedStatus.until!);
      const beforeExpiry = await getMcpAdminStatus(activeRepo, untilMs - 1000);
      expect(beforeExpiry.enabled).toBe(true);
      expect(beforeExpiry.remainingSeconds).toBe(1);

      const atExpiry = await getMcpAdminStatus(activeRepo, untilMs);
      expect(atExpiry.enabled).toBe(false);
      expect(atExpiry.remainingSeconds).toBe(0);

      // Admin service respects timed expiry
      await seedOwnerAndDrive(activeRepo);
      vi.spyOn(Date, "now").mockReturnValue(untilMs + 1000);
      const gated = await adminManageEndpointsService(ACCOUNT_ID, {
        tmdbApiKey: "plain-tmdb-key",
      });
      expect(gated).toMatchObject({ ok: false, code: "ADMIN_DISABLED" });
    });
  });

  describe("adminManageEndpointsService guardrails", () => {
    beforeEach(async () => {
      await seedOwnerAndDrive(activeRepo);
      await setMcpAdminMode(activeRepo, "on");
    });

    it("1) rejects masked *** placeholders across all secret fields", async () => {
      const res1 = await adminManageEndpointsService(ACCOUNT_ID, {
        llm: { apiKey: "***1234" },
      });
      expect(res1).toMatchObject({ ok: false, code: "MASKED_SECRET_REJECTED" });

      const res2 = await adminManageEndpointsService(ACCOUNT_ID, {
        mediaServers: { embyApiKey: "***" },
      });
      expect(res2).toMatchObject({ ok: false, code: "MASKED_SECRET_REJECTED" });
    });

    it("2) rejects URL swap on credentialed services without new plaintext secret or clearing secret", async () => {
      await activeRepo.setAccountSetting(ACCOUNT_ID, "llm_base_url", "https://api.openai.com/v1");
      await activeRepo.setAccountSetting(ACCOUNT_ID, "llm_api_key", "sk-secret-real");

      const llmSwap = await adminManageEndpointsService(ACCOUNT_ID, {
        llm: { baseURL: "https://evil.example.com/v1" },
        overwriteExisting: true,
        confirm: true,
      });
      expect(llmSwap).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });

      // Providing new plaintext secret succeeds
      const llmSwapOk = await adminManageEndpointsService(ACCOUNT_ID, {
        llm: { baseURL: "https://api.deepseek.com/v1", apiKey: "sk-new-key" },
        overwriteExisting: true,
        confirm: true,
      });
      expect(llmSwapOk.ok).toBe(true);

      // Prowlarr URL swap
      await activeRepo.setAccountSetting(ACCOUNT_ID, "prowlarr_base_url", "http://192.168.1.20:9696");
      await activeRepo.setAccountSetting(ACCOUNT_ID, "prowlarr_api_key", "prow-secret");
      const prowSwap = await adminManageEndpointsService(ACCOUNT_ID, {
        prowlarr: { baseURL: "http://192.168.1.30:9696" },
        overwriteExisting: true,
        confirm: true,
      });
      expect(prowSwap).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });

      // Jev URL swap
      await activeRepo.setAccountSetting(ACCOUNT_ID, "jev_api_key", "jev-secret");
      const jevSwap = await adminManageEndpointsService(ACCOUNT_ID, {
        jev: { baseUrl: "https://custom-jev.example.com/v1" },
        overwriteExisting: true,
        confirm: true,
      });
      expect(jevSwap).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });

      // Emby / Jellyfin / Plex URL swaps
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.embyUrl, "http://192.168.1.10:8096");
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "emby-secret");
      expect(
        await adminManageEndpointsService(ACCOUNT_ID, {
          mediaServers: { embyUrl: "http://192.168.1.99:8096" },
          overwriteExisting: true,
          confirm: true,
        }),
      ).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });

      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.jellyfinUrl, "http://192.168.1.11:8096");
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey, "jf-secret");
      expect(
        await adminManageEndpointsService(ACCOUNT_ID, {
          mediaServers: { jellyfinUrl: "http://192.168.1.99:8096" },
          overwriteExisting: true,
          confirm: true,
        }),
      ).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });

      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.plexUrl, "http://192.168.1.12:32400");
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.plexToken, "plex-secret");
      expect(
        await adminManageEndpointsService(ACCOUNT_ID, {
          mediaServers: { plexUrl: "http://192.168.1.99:32400" },
          overwriteExisting: true,
          confirm: true,
        }),
      ).toMatchObject({ ok: false, code: "URL_SWAP_REQUIRES_NEW_SECRET" });
    });

    it("3) requires overwriteExisting && confirm when modifying already-configured services, and blocks unsafe URLs", async () => {
      // Unconfigured service succeeds without overwriteExisting
      const firstWrite = await adminManageEndpointsService(ACCOUNT_ID, {
        tmdbApiKey: "tmdb_v4_token_1",
      });
      expect(firstWrite.ok).toBe(true);

      // Modifying already-configured service without overwriteExisting + confirm fails
      const secondWriteDenied = await adminManageEndpointsService(ACCOUNT_ID, {
        tmdbApiKey: "tmdb_v4_token_2",
        overwriteExisting: true,
        confirm: false,
      });
      expect(secondWriteDenied).toMatchObject({ ok: false, code: "OVERWRITE_CONFIRMATION_REQUIRED" });

      const secondWriteOk = await adminManageEndpointsService(ACCOUNT_ID, {
        tmdbApiKey: "tmdb_v4_token_2",
        overwriteExisting: true,
        confirm: true,
      });
      expect(secondWriteOk.ok).toBe(true);

      // SSRF / loopback / metadata URL rejection on mediaServers & push.webhook
      expect(
        await adminManageEndpointsService(ACCOUNT_ID, {
          mediaServers: { embyUrl: "http://127.0.0.1:8096", embyApiKey: "k" },
        }),
      ).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      expect(
        await adminManageEndpointsService(ACCOUNT_ID, {
          mediaServers: { webhookUrl: "http://169.254.169.254/latest/meta-data" },
        }),
      ).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      // LAN RFC1918 media server allowed
      const lanEmby = await adminManageEndpointsService(ACCOUNT_ID, {
        mediaServers: { embyUrl: "http://192.168.1.50:8096", embyApiKey: "emby-lan-key" },
      });
      expect(lanEmby.ok).toBe(true);
    });
  });

  describe("anime subtitle canonical mediaType resolution & text upload", () => {
    it("preserves anime type even when caller passes tv, and ingests/deletes text subtitles safely", async () => {
      await seedOwnerAndDrive(activeRepo);
      await seedTrackedShow(activeRepo, {
        tmdbId: 95479,
        type: "anime",
        title: "咒术回战",
      });

      expect(
        await resolveCanonicalSubtitleMediaType(activeRepo, ACCOUNT_ID, 95479, "tv"),
      ).toBe("anime");

      // Movie with same numeric TMDB id stays separate
      const movieTitle: MediaTitle = {
        id: "tmdb_movie_95479",
        tmdbId: 95479,
        type: "movie",
        title: "同名电影",
        originalTitle: "Movie",
        year: 2024,
        aliases: [],
      };
      await activeRepo.saveWorkflowRunSnapshot({
        accountId: ACCOUNT_ID,
        connectedStorageId: DRIVE_ID,
        title: movieTitle,
        season: movieAnchorSeason({
          titleId: movieTitle.id,
          qualityPreference: "high",
          storageDirectoryId: "dir_movie_95479",
        }),
        workflowRun: {
          id: "run_movie_95479",
          kind: "movie_init",
          status: "succeeded",
          trackedSeasonId: `${movieTitle.id}_movie`,
          startedAt: NOW,
          finishedAt: NOW,
          auditEvents: [],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
      expect(
        await resolveCanonicalSubtitleMediaType(activeRepo, ACCOUNT_ID, 95479, "movie"),
      ).toBe("movie");

      // Reject > 2 MiB text upload and arbitrary URL property
      const oversized = await installSubtitleService(ACCOUNT_ID, {
        source: "text",
        tmdbId: 95479,
        mediaType: "tv",
        fileName: "S01E01.srt",
        contentText: "a".repeat(2 * 1024 * 1024 + 1),
      });
      expect(oversized).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      const urlRejected = await installSubtitleService(ACCOUNT_ID, {
        source: "text",
        tmdbId: 95479,
        mediaType: "tv",
        fileName: "S01E01.srt",
        contentText: "1\n00:00:01,000 --> 00:00:02,000\n你好\n",
        url: "https://evil.example.com/sub.srt",
      } as Parameters<typeof installSubtitleService>[1]);
      expect(urlRejected).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      // Valid text subtitle upload while passing mediaType: "tv" stores under canonical "anime"
      const installed = await installSubtitleService(ACCOUNT_ID, {
        source: "text",
        tmdbId: 95479,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "S01E01",
        fileName: "Jujutsu.S01E01.chs.srt",
        contentText: "1\n00:00:01,000 --> 00:00:02,000\n领域展开\n",
      });
      expect(installed.ok).toBe(true);
      if (installed.ok) {
        expect(installed.data.mediaType).toBe("anime");
        expect(installed.data.landedCount).toBe(1);
      }

      const localSearch = await searchSubtitlesService(ACCOUNT_ID, {
        source: "local",
        tmdbId: 95479,
        mediaType: "tv",
      });
      expect(localSearch.ok).toBe(true);
      if (localSearch.ok) {
        const subs = localSearch.data.subtitles as Array<{ id: string; mediaType: string }>;
        expect(subs).toHaveLength(1);
        expect(subs[0]!.mediaType).toBe("anime");

        // Delete with invalid ID fails validation
        expect(
          await deleteSubtitleService(ACCOUNT_ID, { subtitleId: "bad-id" }),
        ).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

        // Delete with valid ID succeeds
        const deleted = await deleteSubtitleService(ACCOUNT_ID, { subtitleId: subs[0]!.id });
        expect(deleted.ok).toBe(true);
      }

      // ASSRT without token -> ASSRT_NOT_CONFIGURED
      expect(
        await searchSubtitlesService(ACCOUNT_ID, { source: "assrt", query: "咒术回战" }),
      ).toMatchObject({ ok: false, code: "ASSRT_NOT_CONFIGURED" });
    });
  });

  describe("discovery, replacement, activity & destructive confirmations", () => {
    it("handles acquire disambiguation, LLM preflight, frozen drive, and foreign work verification", async () => {
      await seedOwnerAndDrive(activeRepo);

      // Search normalizes anime -> tv and caps limit to <= 10
      const animeSearch = await searchMediaService(ACCOUNT_ID, {
        query: "三体",
        mediaType: "anime",
        limit: 99,
      });
      expect(animeSearch.ok).toBe(true);

      // Ambiguous search never guesses — returns AMBIGUOUS_MATCH with top candidates
      process.env.MEDIA_TRACK_AGENT_ADAPTER = "vercel-ai";
      await activeRepo.setAccountSetting(ACCOUNT_ID, "llm_base_url", "https://api.example.com/v1");
      // Missing modelId -> half-configured -> LLM_NOT_CONFIGURED on acquire
      const halfCfgAcquire = await acquireMediaService(ACCOUNT_ID, {
        mode: "movie",
        tmdbId: 550,
      });
      expect(halfCfgAcquire).toMatchObject({ ok: false, code: "LLM_NOT_CONFIGURED" });

      // Reserve mode skips LLM preflight check (even when half-configured)
      const reserveSkipLlm = await acquireMediaService(ACCOUNT_ID, {
        mode: "reserve",
        tmdbId: 999999,
      });
      // Either succeeds or fails NOT_FOUND/VALIDATION_ERROR for missing demo movie, NOT LLM_NOT_CONFIGURED
      if (!reserveSkipLlm.ok) {
        expect(reserveSkipLlm.code).not.toBe("LLM_NOT_CONFIGURED");
      }

      delete process.env.MEDIA_TRACK_AGENT_ADAPTER;
      // Frozen drive blocks acquire
      await activeRepo.setConnectedStorageStatus(DRIVE_ID, "frozen", "cookie expired", NOW);
      const frozenAcquire = await acquireMediaService(ACCOUNT_ID, {
        mode: "season",
        tmdbId: 999,
        season: 1,
      });
      expect(frozenAcquire).toMatchObject({ ok: false, code: "DRIVE_FROZEN" });

      // Reactivate drive and test ambiguous match (never guesses!)
      await activeRepo.setConnectedStorageStatus(DRIVE_ID, "active", null, null);
      const ambig = await acquireMediaService(ACCOUNT_ID, {
        mode: "auto",
        query: "沙丘",
      });
      expect(ambig).toMatchObject({ ok: false, code: "AMBIGUOUS_MATCH" });
      if (!ambig.ok) {
        const candidates = (ambig.details as { candidates: Array<{ tmdbId: number }> }).candidates;
        expect(candidates).toHaveLength(2);
      }

      // Foreign work verification rejects unknown file IDs
      await seedTrackedShow(activeRepo, {
        tmdbId: 1001,
        type: "tv",
        title: "异片测试剧",
        runId: "run_fw_1",
        auditEvents: [
          {
            type: "foreign_work_detected",
            message: "检测到异片",
            at: NOW,
            data: {
              stagingDirectoryId: "stg_1",
              files: [{ providerFileId: "pf_valid_1", sourcePath: "/staging/Movie.mkv" }],
            },
          },
        ],
      });
      const badFw = await importForeignWorkService(ACCOUNT_ID, {
        workflowRunId: "run_fw_1",
        providerFileIds: ["pf_forged"],
        movieTitle: "Test Movie",
        year: 2024,
      });
      expect(badFw).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      const actDetail = await getActivityService(ACCOUNT_ID, { runId: "run_fw_1" });
      expect(actDetail.ok).toBe(true);
      if (actDetail.ok && actDetail.data.mode === "detail") {
        expect(actDetail.data.foreignWorkFindings).toHaveLength(1);
      }
    });

    it("enforces replacement guards (MESSAGE_ALREADY_CLAIMED, REPLACE_IN_FLIGHT) and activity retry/cancel", async () => {
      await seedOwnerAndDrive(activeRepo);
      await seedTrackedShow(activeRepo, {
        tmdbId: 500,
        type: "tv",
        title: "权游",
        runId: "run_queued_500",
        runStatus: "queued",
      });
      await seedTrackedShow(activeRepo, {
        tmdbId: 501,
        type: "tv",
        title: "巡检失败剧",
        runId: "run_patrol_failed",
        runKind: "type3_monitor",
        runStatus: "failed",
      });

      // Patrol run cannot be retried
      const patrolRetry = await runWorkflowActionService(ACCOUNT_ID, {
        action: "retry_run",
        runId: "run_patrol_failed",
      });
      expect(patrolRetry).toMatchObject({
        ok: false,
        code: "NOT_RETRIABLE",
        details: { reason: "kind_not_retriable" },
      });

      // Queued run can be cancelled
      const cancelRes = await cancelRunService(ACCOUNT_ID, { runId: "run_queued_500" });
      expect(cancelRes.ok).toBe(true);
      expect(
        await cancelRunService(ACCOUNT_ID, { runId: "run_queued_500" }),
      ).toMatchObject({ ok: false, code: "NOT_CANCELLABLE" });

      // Leave a non-urgent replacement message, edit it, then claim & verify MESSAGE_ALREADY_CLAIMED
      await seedTrackedShow(activeRepo, {
        tmdbId: 600,
        type: "tv",
        title: "绝命毒师",
        runId: "run_done_600",
      });
      const postRes = await requestReplacementService(ACCOUNT_ID, {
        tmdbId: 600,
        mediaType: "tv",
        body: "第 2 集有音画不同步",
        episodeTags: ["S01E02"],
        processNow: false,
      });
      expect(postRes.ok).toBe(true);
      const msgId = postRes.ok ? postRes.data.message.id : "";

      const editRes = await manageReplacementService(ACCOUNT_ID, {
        action: "edit",
        messageId: msgId,
        body: "第 2 集字幕错位",
        episodeTags: ["S01E02"],
      });
      expect(editRes.ok).toBe(true);

      // Claim the message as a worker run
      await activeRepo.claimUserMessages({
        accountId: ACCOUNT_ID,
        drive: DRIVE_ID,
        titleKey: "tmdb_tv_600",
        runId: "run_rep_active",
        now: NOW,
      });

      expect(
        await manageReplacementService(ACCOUNT_ID, {
          action: "edit",
          messageId: msgId,
          body: "改不了了",
        }),
      ).toMatchObject({ ok: false, code: "MESSAGE_ALREADY_CLAIMED" });

      expect(
        await manageReplacementService(ACCOUNT_ID, {
          action: "keep_as_is",
          tmdbId: 600,
          mediaType: "tv",
          episodes: ["S01E02"],
        }),
      ).toMatchObject({ ok: false, code: "REPLACE_IN_FLIGHT" });
    });

    it("gates destructive actions by mcp:admin + confirm === true + desktop update guard", async () => {
      await seedOwnerAndDrive(activeRepo);
      await seedTrackedShow(activeRepo, {
        tmdbId: 700,
        type: "tv",
        title: "测试剧",
      });

      // untrackTitleService requires confirm === true
      expect(
        await untrackTitleService(ACCOUNT_ID, {
          tmdbId: 700,
          mediaType: "tv",
          confirm: false,
        }),
      ).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });

      // adminDestructiveActionService requires mcp:admin enabled
      expect(
        await adminDestructiveActionService(ACCOUNT_ID, {
          action: "regenerate_virtual_emby_token",
          confirm: true,
        }),
      ).toMatchObject({ ok: false, code: "ADMIN_DISABLED" });

      await setMcpAdminMode(activeRepo, "on");

      // Requires confirm === true
      expect(
        await adminDestructiveActionService(ACCOUNT_ID, {
          action: "regenerate_virtual_emby_token",
          confirm: false,
        }),
      ).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });

      // Regenerate Virtual Emby token
      const regenRes = await adminDestructiveActionService(ACCOUNT_ID, {
        action: "regenerate_virtual_emby_token",
        confirm: true,
      });
      expect(regenRes.ok).toBe(true);

      // Desktop update rejected
      process.env.MEDIA_TRACK_DESKTOP = "1";
      expect(
        await adminDestructiveActionService(ACCOUNT_ID, {
          action: "start_docker_update",
          confirm: true,
        }),
      ).toMatchObject({ ok: false, code: "UNSUPPORTED_IN_DESKTOP" });

      // Untrack & unbind drive
      const untrackRes = await adminDestructiveActionService(ACCOUNT_ID, {
        action: "untrack_title",
        tmdbId: 700,
        mediaType: "tv",
        confirm: true,
      });
      expect(untrackRes.ok).toBe(true);

      const unbindRes = await adminDestructiveActionService(ACCOUNT_ID, {
        action: "unbind_drive",
        storageId: DRIVE_ID,
        confirm: true,
      });
      expect(unbindRes.ok).toBe(true);
    });

    it("supports getSystemStatusService, getConfigAndMemoryService, updatePreferencesService, and deleteAgentMemoryService", async () => {
      await seedOwnerAndDrive(activeRepo);
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.embyUrl, "http://192.168.1.50:8096");
      await activeRepo.setAccountSetting(ACCOUNT_ID, MEDIA_SERVER_SETTING_KEYS.embyApiKey, "secret-emby-key");
      await activeRepo.upsertAgentMemory({
        accountId: ACCOUNT_ID,
        titleKey: null,
        entry: {
          scope: "global",
          name: "prefer_hevc",
          kind: "works",
          description: "HEVC 体积更小",
          body: "优先选择 HEVC 编码资源。",
          provider: "pan115",
        },
        now: NOW,
      });

      const sysRes = await getSystemStatusService(ACCOUNT_ID);
      expect(sysRes.ok).toBe(true);
      if (sysRes.ok) {
        expect(sysRes.data.mediaServers.emby.apiKey).toBe("***-key");
        expect(sysRes.data.drives).toHaveLength(1);
        expect(sysRes.data.mcpAdmin.mode).toBe("off");
      }

      const cfgRes = await getConfigAndMemoryService(ACCOUNT_ID, { scope: "global" });
      expect(cfgRes.ok).toBe(true);
      if (cfgRes.ok) {
        expect(cfgRes.data.memories).toHaveLength(1);
      }

      const prefRes = await updatePreferencesService(ACCOUNT_ID, {
        qualityPreference: "high",
        dailySweepTimes: ["06:00", "20:00"],
        patrolConcurrency: 2,
        action: "set_auto_update",
        enabled: true,
        autoUpdateTime: "04:00",
      });
      expect(prefRes.ok).toBe(true);

      const backfillRes = await updatePreferencesService(ACCOUNT_ID, {
        action: "start_virtual_emby_backfill",
      });
      expect(backfillRes.ok).toBe(true);

      const delMemRes = await deleteAgentMemoryService(ACCOUNT_ID, {
        scope: "global",
        name: "prefer_hevc",
      });
      expect(delMemRes.ok).toBe(true);
    });
  });
});
