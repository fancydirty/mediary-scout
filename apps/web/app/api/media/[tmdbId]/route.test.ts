import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encodeEmbyMediaSourceId } from "@media-track/workflow";
import { managedSession } from "../../../../lib/sync/v2-access";
import type {
  ConnectedStorage,
  EpisodeCopy,
  LocalSubtitle,
  PlaybackProgress,
  TmdbEnrichmentRecord,
  TmdbEnrichmentTarget,
  TrackedSeasonState,
} from "@media-track/workflow";

let mockSubtitles: LocalSubtitle[] = [];
let mockProgress: PlaybackProgress[] = [];
let mockAccountId = "acct_default";
let mockDemoMode = false;
let mockVirtualEmbyEnabled = false;
let mockRemoteRequest = false;
let mockTrackedStates: TrackedSeasonState[] = [];
let mockStorages: ConnectedStorage[] = [];
let mockEpisodeCopies: EpisodeCopy[] = [];
let mockEnrichments: TmdbEnrichmentRecord[] = [];
let mediaOwner: { signal: AbortSignal; mediaScope: string; start: () => Promise<void>; decision: () => Promise<unknown> } | undefined;
let mockDetailResult: Record<string, unknown> | null = null;
const mockAccountSettings = new Map<string, string>();
const getDetailViewMock = vi.fn(async (..._args: unknown[]) => mockDetailResult);
const ensureTmdbEnrichmentMock = vi.fn(async (_targets: readonly TmdbEnrichmentTarget[]) => undefined);

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => mockDemoMode,
}));

// @ts-expect-error Vitest supports virtual mocks, but its typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });

vi.mock("../../../../lib/library-catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../lib/library-catalog")>(),
  getDetailView: (...args: unknown[]) => getDetailViewMock(...args),
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => mockAccountId,
  isRemoteRequest: () => mockRemoteRequest,
  resolveGlobalWorkspace: async () => ({ connectedStorageId: null }),
  ensureVirtualEmbyTmdbEnrichment: (targets: readonly TmdbEnrichmentTarget[]) =>
    ensureTmdbEnrichmentMock(targets),
  getWorkflowRepository: () => ({
    ...(mediaOwner ? { [managedSession]: mediaOwner } : {}),
    getSetting: async (key: string) =>
      key === "virtual_emby_enabled" && mockVirtualEmbyEnabled ? "1" : "0",
    getAccountSetting: async (acct: string, key: string) =>
      mockAccountSettings.get(`${acct}::${key}`) ?? null,
    setAccountSetting: async (acct: string, key: string, value: string) => {
      mockAccountSettings.set(`${acct}::${key}`, value);
    },
    listPlaybackProgress: async () => mockProgress,
    listLocalSubtitles: async () => mockSubtitles,
    listTrackedSeasonStates: async () => mockTrackedStates,
    listConnectedStorages: async () => mockStorages,
    listEpisodeCopiesForSeasons: async (ids: readonly string[]) =>
      mockEpisodeCopies.filter((c) => ids.includes(c.trackedSeasonId)),
    listTmdbEnrichments: async (
      keys: ReadonlyArray<{ tmdbKind: "movie" | "tv"; tmdbId: number; seasonNumber: number }>,
    ) =>
      mockEnrichments.filter((row) =>
        keys.some(
          (k) =>
            k.tmdbKind === row.tmdbKind &&
            k.tmdbId === row.tmdbId &&
            k.seasonNumber === row.seasonNumber,
        ),
      ),
  }),
}));

import { GET, type MediaSheetResponse } from "./route";

describe("GET /api/media/[tmdbId] subtitle formatting & progress alignment", () => {
  beforeEach(() => {
    mockAccountId = "acct_default";
    mockDemoMode = false;
    mockVirtualEmbyEnabled = false;
    mockRemoteRequest = false;
    mockTrackedStates = [];
    mockStorages = [];
    mockEpisodeCopies = [];
    mockEnrichments = [];
    mediaOwner = undefined;
    mockAccountSettings.clear();
    ensureTmdbEnrichmentMock.mockReset();
    ensureTmdbEnrichmentMock.mockImplementation(async () => undefined);
    mockDetailResult = {
      kind: "movie",
      tmdbId: 157336,
      title: "星际穿越",
      year: 2014,
      overview: "太空探索",
      embyItemId: "mv_157336",
      posterPath: "/p.jpg",
      backdropPath: "/b.jpg",
      progressLabel: null,
    };
    getDetailViewMock.mockClear();
    mockSubtitles = [
      {
        id: "lsub_1111111111111111",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 1,
        episodeCode: "",
        fileName: "a.ass",
        ext: "ass",
        codec: "ass",
        language: "chi",
        title: "简体中文",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 100,
        sha256: "aaa",
        storageKey: "k1",
        source: "assrt",
        createdAt: "2026-11-30T00:00:00.000Z",
      },
      {
        id: "lsub_2222222222222222",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 1,
        episodeCode: "",
        fileName: "b.ass",
        ext: "ass",
        codec: "ass",
        language: "chi",
        title: "简体中文",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 100,
        sha256: "bbb",
        storageKey: "k2",
        source: "assrt",
        createdAt: "2026-11-30T00:00:01.000Z",
      },
      {
        id: "lsub_3333333333333333",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 1,
        episodeCode: "",
        fileName: "c.sup",
        ext: "sup",
        codec: "pgssub",
        language: "chi",
        title: "蓝光图形",
        isForced: true,
        isHearingImpaired: false,
        sizeBytes: 200,
        sha256: "ccc",
        storageKey: "k3",
        source: "upload",
        createdAt: "2026-11-30T00:00:02.000Z",
      },
    ];
    mockProgress = [
      {
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 1,
        episodeNumber: 1,
        positionTicks: 10 * 10_000_000, // 10s < 30s floor -> 0% resume
        durationTicks: 7200 * 10_000_000,
        played: false,
        playCount: 0,
        lastPlayedAt: "2026-11-30T00:00:00.000Z",
      },
    ];
  });

  it.each([
    { desktop: true, enabled: false, remote: false, demo: false, local: true, server: false },
    { desktop: true, enabled: true, remote: false, demo: false, local: true, server: false },
    { desktop: true, enabled: true, remote: true, demo: false, local: false, server: false },
    { desktop: true, enabled: false, remote: false, demo: true, local: false, server: false },
    { desktop: false, enabled: false, remote: false, demo: false, local: false, server: false },
    { desktop: false, enabled: true, remote: true, demo: false, local: false, server: true },
  ])("separates desktop playback from the server switch (%j)", async ({ desktop, enabled, remote, demo, local, server }) => {
    vi.stubEnv("MEDIA_TRACK_DESKTOP", desktop ? "1" : "0");
    try {
      mockVirtualEmbyEnabled = enabled;
      mockRemoteRequest = remote;
      mockDemoMode = demo;
      mockDetailResult = { ...mockDetailResult, obtained: true, embyItemId: "mov_157336" };
      const response = await GET(new NextRequest("http://127.0.0.1:3300/api/media/157336"), {
        params: Promise.resolve({ tmdbId: "157336" }),
      });
      const payload = await response.json() as MediaSheetResponse;
      expect(payload.virtualEmbyEnabled).toBe(server);
      expect(!!payload.desktopPlayback).toBe(local);
      expect(Object.keys(payload.playbackTokens)).toEqual(local || server ? ["mov_157336"] : []);
      if (local || server) expect(payload.playbackTokens.mov_157336).toMatch(/^pt_/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prepares an autoplay request from the library without waiting for a TMDB artwork warm", async () => {
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
    try {
      mockVirtualEmbyEnabled = true;
      mockDetailResult = { ...mockDetailResult, obtained: true, embyItemId: "mov_157336" };
      const res = await GET(new NextRequest("http://localhost/api/media/157336?t=movie&intent=play"), {
        params: Promise.resolve({ tmdbId: "157336" }),
      });
      const json = await res.json() as MediaSheetResponse;
      expect(ensureTmdbEnrichmentMock).not.toHaveBeenCalled();
      expect(json.playbackTokens.mov_157336).toMatch(/^pt_/);
      expect(json.subtitles.length).toBeGreaterThan(0);
      expect(getDetailViewMock).toHaveBeenCalledWith(157336, undefined, "movie", { allowProxyStreams: true, playbackOnly: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("derives deduplicated displayTitle, picks first Chinese text track as isDefault, sets Cache-Control: no-store, and honors playback-thresholds", async () => {
    const res = await GET(new NextRequest("http://localhost:3300/api/media/157336"), {
      params: Promise.resolve({ tmdbId: "157336" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = (await res.json()) as {
      subtitles: Array<{ id: string; displayTitle: string; isDefault: boolean }>;
      progressByEpisode: Record<string, { progressPercent: number; remainingMinutes: number }>;
    };
    expect(json.subtitles).toEqual([
      expect.objectContaining({ id: "lsub_1111111111111111", displayTitle: "简体中文 (ASS) #1", isDefault: true }),
      expect.objectContaining({ id: "lsub_2222222222222222", displayTitle: "简体中文 (ASS) #2", isDefault: false }),
      expect.objectContaining({ id: "lsub_3333333333333333", displayTitle: "蓝光图形 · 强制 (SUP)", isDefault: false }),
    ]);
    // 10s on 2h movie is below resume floor -> 0%
    expect(json.progressByEpisode["1:1"]?.progressPercent).toBe(0);
    expect(json.progressByEpisode["1:1"]?.remainingMinutes).toBe(0);
  });

  it("computes displayTitle deduplication and isDefault PER EPISODE across multi-episode seasons", async () => {
    mockSubtitles = [
      {
        id: "lsub_e01_chi",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "E01",
        fileName: "s01e01.chs.ass",
        ext: "ass",
        codec: "ass",
        language: "chi",
        title: "简体中文",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 100,
        sha256: "e1",
        storageKey: "k_e1",
        source: "assrt",
        createdAt: "2026-11-30T00:00:00.000Z",
      },
      {
        id: "lsub_e02_eng",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "E02",
        fileName: "s01e02.eng.srt",
        ext: "srt",
        codec: "subrip",
        language: "eng",
        title: "English",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 100,
        sha256: "e2e",
        storageKey: "k_e2e",
        source: "assrt",
        createdAt: "2026-11-30T00:00:01.000Z",
      },
      {
        id: "lsub_e02_chi",
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "tv",
        seasonNumber: 1,
        episodeCode: "E02",
        fileName: "s01e02.chs.ass",
        ext: "ass",
        codec: "ass",
        language: "chi",
        title: "简体中文",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 100,
        sha256: "e2c",
        storageKey: "k_e2c",
        source: "assrt",
        createdAt: "2026-11-30T00:00:02.000Z",
      },
    ];
    const res = await GET(new NextRequest("http://localhost:3300/api/media/157336"), {
      params: Promise.resolve({ tmdbId: "157336" }),
    });
    const json = (await res.json()) as {
      subtitles: Array<{ id: string; displayTitle: string; isDefault: boolean }>;
    };
    expect(json.subtitles).toEqual([
      expect.objectContaining({ id: "lsub_e01_chi", displayTitle: "简体中文 (ASS)", isDefault: true }),
      expect.objectContaining({ id: "lsub_e02_eng", displayTitle: "English (SRT)", isDefault: false }),
      expect.objectContaining({ id: "lsub_e02_chi", displayTitle: "简体中文 (ASS)", isDefault: true }),
    ]);
  });

  it("enforces 401 BEFORE calling getDetailView so unauthenticated callers cannot probe resource existence", async () => {
    mockAccountId = "acct_unauthenticated";
    mockDemoMode = false;
    mockDetailResult = null; // would return 404 if getDetailView ran before auth!

    const res = await GET(new NextRequest("http://localhost:3300/api/media/999999"), {
      params: Promise.resolve({ tmdbId: "999999" }),
    });
    expect(res.status).toBe(401);
    expect(getDetailViewMock).not.toHaveBeenCalled();

    // Demo mode still allows public preview read
    mockDemoMode = true;
    mockDetailResult = {
      kind: "movie",
      tmdbId: 157336,
      title: "星际穿越",
      year: 2014,
      overview: "太空探索",
      embyItemId: "mv_157336",
      posterPath: "/p.jpg",
      backdropPath: "/b.jpg",
      progressLabel: null,
    };
    const demoRes = await GET(new NextRequest("http://localhost:3300/api/media/157336"), {
      params: Promise.resolve({ tmdbId: "157336" }),
    });
    expect(demoRes.status).toBe(200);
    expect(getDetailViewMock).toHaveBeenCalledTimes(1);
  });

  it("honors explicit DB subtitle default (including .sup track) over auto-heuristic and falls back cleanly if stale", async () => {
    // Explicitly pick the .sup track as default for scope "1:"
    mockAccountSettings.set(
      "acct_default::subtitle_defaults:movie:157336",
      JSON.stringify({ "1:": "lsub_3333333333333333" }),
    );
    const res = await GET(new NextRequest("http://localhost:3300/api/media/157336"), {
      params: Promise.resolve({ tmdbId: "157336" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      subtitles: Array<{ id: string; isDefault: boolean }>;
    };
    expect(json.subtitles).toEqual([
      expect.objectContaining({ id: "lsub_1111111111111111", isDefault: false }),
      expect.objectContaining({ id: "lsub_2222222222222222", isDefault: false }),
      expect.objectContaining({ id: "lsub_3333333333333333", isDefault: true }),
    ]);

    // Stale saved ID falls back to the Chinese text heuristic
    mockAccountSettings.set(
      "acct_default::subtitle_defaults:movie:157336",
      JSON.stringify({ "1:": "lsub_deleted_9999999999" }),
    );
    const fallbackRes = await GET(new NextRequest("http://localhost:3300/api/media/157336"), {
      params: Promise.resolve({ tmdbId: "157336" }),
    });
    const fallbackJson = (await fallbackRes.json()) as {
      subtitles: Array<{ id: string; isDefault: boolean }>;
    };
    expect(fallbackJson.subtitles).toEqual([
      expect.objectContaining({ id: "lsub_1111111111111111", isDefault: true }),
      expect.objectContaining({ id: "lsub_2222222222222222", isDefault: false }),
      expect.objectContaining({ id: "lsub_3333333333333333", isDefault: false }),
    ]);
  });

  it("includes bound drive subtitles in subtitleCount & subtitles, resolves real trackedSeasonIds, and computes playbackIndex.repairable", async () => {
    mockVirtualEmbyEnabled = true;
    mockAccountSettings.set("acct_default::virtual_emby_token", "a".repeat(48));
    mockStorages = [
      {
        id: "cs_115",
        accountId: "acct_default",
        provider: "pan115",
        providerUid: "u115",
        label: "115网盘",
        payload: { cookie: "UID=1" },
        rootCid: "root",
        moviesCid: "movies",
        tvCid: "tv",
        animeCid: "anime",
        status: "active",
        frozenReason: null,
        frozenAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    mockTrackedStates = [
      {
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        title: {
          id: "tmdb_anime_14223",
          tmdbId: 14223,
          type: "anime",
          title: "机动战士高达00",
          originalTitle: "機動戦士ガンダム00",
          year: 2007,
          aliases: [],
        },
        season: {
          id: "tmdb_anime_14223_s1",
          mediaTitleId: "tmdb_anime_14223",
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "1080p",
          storageDirectoryId: "dir_g00_s1",
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: "tmdb_anime_14223_s1",
            episodeCode: "S01E01",
            title: "第1集",
            airDate: "2007-10-06",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["180000000000000001"],
          },
          {
            trackedSeasonId: "tmdb_anime_14223_s1",
            episodeCode: "S01E02",
            title: "第2集",
            airDate: "2007-10-13",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: [],
          },
        ],
      },
    ];
    mockEpisodeCopies = [
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["180000000000000001"],
        sizeBytes: 1_200_000_000,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [
          { fileId: "180000000000000012", name: "[DBD-Raws][机动战士高达00][01][1080P].tc.ass", sizeBytes: 90_000 },
          { fileId: "180000000000000011", name: "[DBD-Raws][机动战士高达00][01][1080P].sc.ass", sizeBytes: 88_000 },
        ],
      },
      // Unindexed empty present row on S01E02 -> repairable must be true!
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E02",
        storageId: "cs_115",
        fileIds: [],
        sizeBytes: null,
        quality: "1080p",
        runId: "r1",
        recordedAt: "2026-12-01T00:00:00.000Z",
        fileStatus: "present",
        verifiedAt: null,
        bindingSource: "legacy",
      },
    ];
    mockDetailResult = {
      kind: "tv",
      mediaType: "anime",
      tmdbId: 14223,
      title: "机动战士高达00",
      originalTitle: "機動戦士ガンダム00",
      year: 2007,
      overview: "",
      posterPath: null,
      backdropPath: null,
      aggregate: "complete",
      airing: false,
      untrackedSeasonNumbers: [],
      acquiring: false,
      seasons: [
        {
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          tracked: true,
          status: "completed",
          obtainedCount: 2,
          missingAiredCount: 0,
          trackedSeasonId: "tmdb_anime_14223_s1",
          episodes: [
            {
              trackedSeasonId: "tmdb_anime_14223_s1",
              episodeCode: "S01E01",
              title: "第1集",
              airDate: "2007-10-06",
              airStatus: "aired",
              obtained: true,
              metadataStatus: "confirmed",
              verifiedFileCount: 1,
              allMissingOnDrive: true,
            },
            {
              trackedSeasonId: "tmdb_anime_14223_s1",
              episodeCode: "S01E02",
              title: "第2集",
              airDate: "2007-10-13",
              airStatus: "aired",
              obtained: true,
              metadataStatus: "confirmed",
              verifiedFileCount: 0,
              embyItemId: "ep_an_14223_1_2",
            },
          ],
        },
      ],
    };
    mockSubtitles = [];
    mockProgress = [];

    const res = await GET(new NextRequest("http://localhost:3300/api/media/14223?t=anime&w=cs_old"), {
      params: Promise.resolve({ tmdbId: "14223" }),
    });
    expect(getDetailViewMock).toHaveBeenCalledWith(14223, undefined, "anime", { allowProxyStreams: true });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      virtualEmbyEnabled: boolean;
      subtitleCount: number;
      subtitles: Array<{
        id: string;
        displayTitle: string;
        source: "local" | "drive";
        deletable: boolean;
        isDefault: boolean;
      }>;
      playbackIndex: {
        obtainedEpisodes: number;
        indexedEpisodes: number;
        unindexedEpisodes: number;
        repairable: boolean;
      };
    };

    expect(json.virtualEmbyEnabled).toBe(true);
    expect(json.playbackIndex).toEqual({
      obtainedEpisodes: 2,
      indexedEpisodes: 1,
      unindexedEpisodes: 1,
      repairable: true,
    });
    const response = json as unknown as MediaSheetResponse;
    expect(Object.keys(response.playbackTokens)).toEqual(["ep_an_14223_1_1"]);
    expect(response.view.kind === "tv" && response.view.seasons[0]!.episodes[0]!.allMissingOnDrive).toBeUndefined();
    expect(response.view.kind === "tv" && response.view.seasons[0]!.episodes[0]!.driveBadges).toEqual([
      expect.objectContaining({
        storageId: "cs_115", brandLabel: "115", playable: true,
        fileId: "180000000000000001", mediaSourceId: encodeEmbyMediaSourceId("cs_115", "180000000000000001"),
      }),
    ]);
    expect(json.subtitleCount).toBe(2);
    expect(json.subtitles).toHaveLength(2);
    expect(json.subtitles[0]).toMatchObject({
      displayTitle: "简体中文 (ASS) · 网盘",
      source: "drive",
      deletable: false,
      isDefault: true,
    });
    expect(json.subtitles[0]!.id.startsWith("dsub_")).toBe(true);
    expect(json.subtitles[1]).toMatchObject({
      displayTitle: "繁体中文 (ASS) · 网盘",
      source: "drive",
      deletable: false,
      isDefault: false,
    });

    // When a local Chinese subtitle is also present on S01E01, local wins isDefault over drive!
    mockSubtitles = [
      {
        id: "lsub_local_e01_chs0000000",
        accountId: "acct_default",
        tmdbId: 14223,
        mediaType: "anime",
        seasonNumber: 1,
        episodeCode: "S01E01",
        fileName: "g00.e01.chs.srt",
        ext: "srt",
        codec: "subrip",
        language: "chi",
        title: "简体中文",
        isForced: false,
        isHearingImpaired: false,
        sizeBytes: 50,
        sha256: "loc1",
        storageKey: "k_loc1",
        source: "upload",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const resWithLocal = await GET(new NextRequest("http://localhost:3300/api/media/14223?t=anime"), {
      params: Promise.resolve({ tmdbId: "14223" }),
    });
    const withLocalJson = (await resWithLocal.json()) as typeof json;
    expect(withLocalJson.subtitleCount).toBe(3);
    expect(withLocalJson.subtitles.map((s) => [s.source, s.isDefault])).toEqual([
      ["local", true],
      ["drive", false],
      ["drive", false],
    ]);

    // The skin and the playback bootstrap must agree on the physical count,
    // even though the patrol history still knows both episodes were acquired.
    mockEpisodeCopies[1]!.fileStatus = "missing_on_drive";
    for (const intent of ["", "&intent=play"]) {
      const reread = await GET(new NextRequest("http://localhost:3300/api/media/14223?t=anime" + intent), {
        params: Promise.resolve({ tmdbId: "14223" }),
      });
      const data = await reread.json() as MediaSheetResponse;
      expect(data.playbackIndex).toEqual({obtainedEpisodes:1,indexedEpisodes:1,unindexedEpisodes:0,repairable:false});
      expect(data.view.kind === "tv" && data.view.seasons[0]?.obtainedCount).toBe(1);
      expect(data.view.kind === "tv" && data.view.seasons[0]?.episodes[1]).toMatchObject({
        obtained:true, sheetState:"missing_on_drive", allMissingOnDrive:true,
      });
    }
  });

  it("ranks all movie copies across episode codes, mints tokens, and keeps each stream's subtitles", async () => {
    mockVirtualEmbyEnabled = true;
    mockAccountSettings.set("acct_default::virtual_emby_token", "c".repeat(48));
    mockDetailResult = { kind: "movie", tmdbId: 157336, title: "星际穿越", state: "missing", obtained: false };
    const drive115: ConnectedStorage = {
      id: "cs_115", accountId: "acct_default", provider: "pan115", providerUid: "u1", label: "115 (private)",
      payload: { cookie: "UID=1" }, rootCid: "root", moviesCid: "movies", tvCid: "tv", animeCid: "anime",
      status: "active", frozenReason: null, frozenAt: null, createdAt: "2026-12-01T00:00:00.000Z",
    };
    mockStorages = [drive115,
      { ...drive115, id: "cs_quark", provider: "quark", label: "夸克" },
      { ...drive115, id: "cs_frozen", status: "frozen" },
      { ...drive115, id: "cs_missing", provider: "pan123", label: "123" },
    ];
    const seasonId = "tmdb_movie_157336_s1";
    mockTrackedStates = [{
      accountId: "acct_default", connectedStorageId: drive115.id,
      title: { id: "tmdb_movie_157336", tmdbId: 157336, type: "movie", title: "星际穿越", originalTitle: "Interstellar", year: 2014, aliases: [] },
      season: {
        id: seasonId, mediaTitleId: "tmdb_movie_157336", seasonNumber: 1,
        status: "completed", qualityPreference: "4K", storageDirectoryId: "dir", totalEpisodes: 1,
        latestAiredEpisode: 1, latestAiredSource: "metadata",
      },
      episodes: [],
    }];
    const copy: EpisodeCopy = {
      trackedSeasonId: seasonId, episodeCode: "S01E03", storageId: "cs_115", fileIds: ["", "115hd", "115alt", "115hd"],
      sizeBytes: 10, quality: "1080p", runId: "r1", recordedAt: "2026-12-01T00:00:00.000Z",
      subtitleFiles: [{ fileId: "sub115", name: "interstellar.zh.ass", sizeBytes: 10 }],
    };
    mockEpisodeCopies = [copy,
      { ...copy, episodeCode: "MOVIE", fileIds: ["1154k"], quality: "4K", sizeBytes: 20, subtitleFiles: [] },
      { ...copy, episodeCode: "MOVIE", storageId: "cs_quark", fileIds: ["quark4k"], sizeBytes: 30 },
      { ...copy, storageId: "cs_frozen", fileIds: ["frozen4k"], sizeBytes: 25 },
      { ...copy, episodeCode: "MOVIE", storageId: "cs_missing", fileIds: ["missing4k"], fileStatus: "missing_on_drive" },
      { ...copy, episodeCode: "MOVIE", storageId: "cs_other_account", fileIds: ["unowned_file"] },
    ];
    mockAccountSettings.set("acct_default::drive_order", '["cs_frozen","cs_quark","cs_115"]');
    mockSubtitles = [];

    const load = async () => {
      const res = await GET(new NextRequest("http://localhost:3300/api/media/157336?t=movie"), {
        params: Promise.resolve({ tmdbId: "157336" }),
      });
      return (await res.json()) as MediaSheetResponse;
    };
    const lan = await load();
    expect(lan.view.kind === "movie" && lan.view.driveBadges?.map((badge) => [badge.mediaSourceId, badge.playable])).toEqual([
      [encodeEmbyMediaSourceId("cs_quark", "quark4k"), true],
      [encodeEmbyMediaSourceId("cs_115", "1154k"), true],
      [encodeEmbyMediaSourceId("cs_115", "115hd"), true],
      [encodeEmbyMediaSourceId("cs_115", "115alt"), true],
      [encodeEmbyMediaSourceId("cs_missing", "missing4k"), false],
      [encodeEmbyMediaSourceId("cs_frozen", "frozen4k"), false],
    ]);
    expect(lan.view).toMatchObject({ obtained: true, state: "acquired", embyItemId: "mov_157336" });
    expect(Object.keys(lan.playbackTokens)).toEqual(["mov_157336"]);
    expect(lan.playbackIndex).toMatchObject({ obtainedEpisodes: 1, indexedEpisodes: 1 });
    expect(lan.subtitles).toHaveLength(3);
    expect(new Set(lan.subtitles.map((subtitle) => subtitle.id)).size).toBe(3);
    expect(lan.subtitles.every((subtitle) => subtitle.source === "drive" && subtitle.episodeCode === "MOVIE")).toBe(true);

    mockRemoteRequest = true;
    const remote = await load();
    expect(remote.view.kind === "movie" && remote.view.driveBadges?.find((badge) => badge.storageId === "cs_quark")?.playable).toBe(false);
    expect(remote.subtitles).toHaveLength(2);

    mockDetailResult = { ...mockDetailResult, obtained: true, embyItemId: "mov_157336" };
    mockEpisodeCopies = mockEpisodeCopies.filter((row) => row.storageId === "cs_quark");
    const remoteProxyOnly = await load();
    expect(remoteProxyOnly.view).not.toHaveProperty("embyItemId");
    expect(remoteProxyOnly.playbackTokens).toEqual({});
  });

  it("trusts the Shanghai broadcast day for obtained episodes despite stale drive flags", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-19T16:00:00Z"));
      mockVirtualEmbyEnabled = true;
      mockAccountSettings.set("acct_default::virtual_emby_token", "b".repeat(48));
      const numbers = [8, 9, 10, 11, 12];
      mockEnrichments = [{
        tmdbKind: "tv", tmdbId: 283938, seasonNumber: 1, fetchedAt: new Date().toISOString(),
        seasonData: { seasonNumber: 1, name: "第 1 季", overview: "", airDate: null, posterPath: null,
          episodes: numbers.map((episodeNumber, i) => ({
            episodeNumber, name: String(episodeNumber), overview: "", runtimeMinutes: 24, stillPath: null, voteAverage: null,
            airDate: ["2026-11-29", "2026-12-06", "2026-12-13", "2026-12-20", "2026-12-27"][i]!,
          })) },
      }];
      for (const latestAiredEpisode of [4, 10, 11, 12]) {
        mockDetailResult = {
          kind: "tv", tmdbId: 283938, title: "学生会也有洞！", overview: "", acquiring: false,
          seasons: [{ seasonNumber: 1, tracked: true, totalEpisodes: 12, latestAiredEpisode,
            episodes: numbers.map(n => ({
              episodeCode: `S01E${String(n).padStart(2, "0")}`, obtained: true, embyItemId: `ep_${n}`,
              airStatus: n === 12 ? "aired" : "unaired", displayState: n === 12 ? "obtained" : "provider_ahead",
              metadataStatus: n === 12 ? "confirmed" : "provider_ahead",
            })) }],
        };
        const res = await GET(new NextRequest("http://localhost:3300/api/media/283938?t=tv"), {
          params: Promise.resolve({ tmdbId: "283938" }),
        });
        const { view } = await res.json() as MediaSheetResponse;
        expect(view.kind === "tv" && view.seasons[0]?.episodes).toMatchObject([
          ...numbers.slice(0, 4).map(() => ({
            airStatus: "aired", metadataStatus: "confirmed", displayState: "obtained", sheetState: "playable",
          })),
          { airStatus: "unaired", displayState: "provider_ahead", sheetState: "provider_ahead" },
        ]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds untracked season preview rows and trusts air dates over the episode count", async () => {
    mockEnrichments = [{
      tmdbKind: "tv", tmdbId: 14223, seasonNumber: 1, fetchedAt: "2026-01-01T00:00:00.000Z",
      seasonData: {
        seasonNumber: 1, name: "第 1 季", overview: "", airDate: "2007-10-06", posterPath: null,
        episodes: [
          { episodeNumber: 2, name: "待播标题", overview: "", airDate: "2099-10-06", runtimeMinutes: null, stillPath: null, voteAverage: null },
          { episodeNumber: 1, name: "天人", overview: " 第 1 集简介。 ", airDate: "2007-10-06", runtimeMinutes: 24, stillPath: "/still.jpg", voteAverage: null },
        ],
      },
    }];
    mockDetailResult = {
      kind: "tv", tmdbId: 14223, title: "机动战士高达00", overview: "", acquiring: false,
      seasons: [{ seasonNumber: 1, tracked: false, totalEpisodes: 2, latestAiredEpisode: 2, episodes: [] }],
    };
    const load = async () => (await (await GET(new NextRequest("http://localhost:3300/api/media/14223?t=tv"), {
      params: Promise.resolve({ tmdbId: "14223" }),
    })).json()) as MediaSheetResponse;
    const { view, playbackTokens } = await load();
    expect(view.kind === "tv" && view.seasons[0]).toMatchObject({
      tracked: false,
      episodes: [
        { episodeCode: "S01E01", obtained: false, airDate: "2007-10-06", airStatus: "aired", sheetState: "missing_aired", realTitle: "天人", runtimeMinutes: 24, stillPath: "/still.jpg", overview: "第 1 集简介。" },
        { episodeCode: "S01E02", obtained: false, airDate: "2099-10-06", airStatus: "unaired", sheetState: "unaired", realTitle: "待播标题" },
      ],
    });
    expect(playbackTokens).toEqual({});
    if (view.kind !== "tv") throw new Error("Expected TV view");
    mockDetailResult = { ...view, seasons: [{ ...view.seasons[0], tracked: true, episodes: view.seasons[0]!.episodes.map((ep) => ({
      ...ep, airStatus: ep.airStatus === "aired" ? "unaired" : "aired", displayState: ep.airStatus === "aired" ? "unaired" : "missing_aired",
    })) }] };
    const tracked = (await load()).view;
    expect(tracked.kind === "tv" && tracked.seasons[0]).toMatchObject({
      missingAiredCount: 1,
      episodes: [
        { airStatus: "aired", displayState: "missing_aired", sheetState: "missing_aired" },
        { airStatus: "unaired", displayState: "unaired", sheetState: "unaired" },
      ],
    });
  });

  it.each([
    ["2000-01-01", "missing_aired", "partial", 1],
    ["2099-01-01", "unaired", "tracking", 0],
  ] as const)("extends completed tracked schedules for a TMDB-only row dated %s", async (airDate, sheetState, aggregate, missingAiredCount) => {
    mockDetailResult = {
      kind: "tv", mediaType: "tv", tmdbId: 42, title: "测试", acquiring: false,
      aggregate: "complete", airing: false,
      seasons: [{ seasonNumber: 1, status: "completed", totalEpisodes: 1, latestAiredEpisode: 1, tracked: true,
        episodes: [{ episodeCode: "S01E01", obtained: true, metadataStatus: "confirmed" }] }],
    };
    mockEnrichments = [{
      tmdbKind: "tv", tmdbId: 42, seasonNumber: 1, fetchedAt: new Date().toISOString(),
      seasonData: { seasonNumber: 1, name: "第一季", overview: "", airDate: null, posterPath: null,
        episodes: [{ episodeNumber: 2, name: "新集", airDate, overview: "", stillPath: null,
          runtimeMinutes: 24, voteAverage: null }] },
    }];
    const res = await GET(new NextRequest("http://localhost:3300/api/media/42?t=tv"), {
      params: Promise.resolve({ tmdbId: "42" }),
    });
    const { view, playbackTokens } = await res.json() as MediaSheetResponse;
    expect(view.kind === "tv" && view.seasons[0]).toMatchObject({
      totalEpisodes: 2, obtainedCount: 1, missingAiredCount,
      episodes: [{ episodeCode: "S01E01", obtained: true },
        { episodeCode: "S01E02", airDate, obtained: false, sheetState }],
    });
    expect(view).toMatchObject({ aggregate, airing: sheetState === "unaired" });
    expect(playbackTokens).toEqual({});
  });

  it("marks a dated and obtained finale complete even before the drive count catches up", async () => {
    mockDetailResult = {
      kind: "tv", mediaType: "tv", tmdbId: 42, title: "测试", acquiring: false, aggregate: "tracking", airing: true,
      seasons: [{ seasonNumber: 1, status: "active", totalEpisodes: 1, latestAiredEpisode: 1, tracked: true,
        episodes: [1, 2].map(n => ({ episodeCode: `S01E0${n}`, obtained: true, metadataStatus: "confirmed", airDate: "2000-01-01" })) }],
    };
    const response = await GET(new NextRequest("http://localhost:3300/api/media/42?t=tv"), {
      params: Promise.resolve({ tmdbId: "42" }),
    });
    expect((await response.json()).view).toMatchObject({ airing: false, aggregate: "complete",
      seasons: [{ totalEpisodes: 2, obtainedCount: 2, status: "completed" }] });
  });

  it.each([true, false])("keeps undated provider extras outside the season count (removed %s)", async removed => {
    mockDetailResult = {
      kind: "tv", mediaType: "tv", tmdbId: 42, title: "测试", acquiring: false, aggregate: "complete", airing: false,
      seasons: [{ seasonNumber: 1, status: "completed", totalEpisodes: 3, latestAiredEpisode: 3, tracked: true,
        episodes: [1, 2, 3, 4].map(n => ({ episodeCode: `S01E0${n}`, obtained: true,
          allMissingOnDrive: removed && n === 1, metadataStatus: "confirmed", airDate: null })) }],
    };
    const response = await GET(new NextRequest("http://localhost:3300/api/media/42?t=tv"), {
      params: Promise.resolve({ tmdbId: "42" }),
    });
    const { view } = await response.json() as MediaSheetResponse;
    expect(view).toMatchObject({ aggregate: removed ? "partial" : "complete",
      seasons: [{ totalEpisodes: 3, obtainedCount: removed ? 2 : 3, missingAiredCount: 0 }] });
    expect(view.kind === "tv" && view.seasons[0]?.episodes[3]).toMatchObject({
      episodeCode: "S01E04", obtained: true, displayState: "provider_ahead",
    });
  });

  it("returns already-persisted credits before a slow season and reports when the late stills can be read", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
    try {
      const actor = { id: 123, name: "演员", role: "角色", profilePath: "/actor.jpg", type: "Actor" as const };
      mockDetailResult = { kind: "tv", tmdbId: 42, title: "Show", acquiring: false,
        seasons: [{ seasonNumber: 1, tracked: true, latestAiredEpisode: 1, episodes: [{ episodeCode: "S01E01", obtained: true }] }] };
      ensureTmdbEnrichmentMock.mockImplementation(async () => {
        mockEnrichments.push({ tmdbKind: "tv", tmdbId: 42, seasonNumber: 0, fetchedAt: new Date().toISOString(),
          titleData: { genres: [], people: [actor], studios: [] } });
        await new Promise(resolve => setTimeout(resolve, 3000));
        mockEnrichments.push({ tmdbKind: "tv", tmdbId: 42, seasonNumber: 1, fetchedAt: new Date().toISOString(),
          seasonData: { seasonNumber: 1, name: "S1", overview: "", airDate: null, posterPath: null, episodes: [{
            episodeNumber: 1, name: "Pilot", stillPath: "/late.jpg", airDate: null, overview: "", runtimeMinutes: 24, voteAverage: null,
          }] } });
      });
      const read = () => GET(new NextRequest("http://localhost/api/media/42?t=tv"), { params: Promise.resolve({ tmdbId: "42" }) });
      const first = read();
      await vi.advanceTimersByTimeAsync(2210);
      expect(await (await first).json()).toMatchObject({ credits: [actor], enrichmentPending: true,
        view: { seasons: [{ episodes: [{ stillPath: null }] }] } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await (await read()).json()).toMatchObject({ credits: [actor], enrichmentPending: false,
        view: { seasons: [{ episodes: [{ stillPath: "/late.jpg" }] }] } });
      expect(ensureTmdbEnrichmentMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("rejects a stale view at entry and a revoked view before releasing any detail bytes", async () => {
    const controller = new AbortController();
    let revoked = false;
    mediaOwner = { mediaScope: "now", signal: controller.signal, start: async () => {},
      decision: async () => ({ access: revoked ? { view: "locked", cause: "expired" } : { view: "solo" } }) };
    const read = (scope: string) => GET(new NextRequest("http://localhost/api/media/157336?t=movie", {
      headers: { "X-Mediary-View": scope },
    }), { params: Promise.resolve({ tmdbId: "157336" }) });
    expect((await read("previous")).status).toBe(403);
    expect(getDetailViewMock).not.toHaveBeenCalled();
    getDetailViewMock.mockImplementationOnce(async () => { revoked = true; return mockDetailResult; });
    const denied = await read("now");
    expect(denied.status).toBe(402);
    expect(denied.headers.get("cache-control")).toContain("no-store");
    expect(await denied.text()).not.toContain("星际穿越");
  });

  it("populates real TMDB episode titles (stripping generic placeholders), stills, airDates, overviews, genres, and 6-state sheetState, warming cold seasons on demand", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    onTestFinished(() => { vi.useRealTimers(); });
    const prevProvider = process.env.MEDIA_TRACK_SEARCH_PROVIDER;
    process.env.MEDIA_TRACK_SEARCH_PROVIDER = "tmdb";
    try {
      mockVirtualEmbyEnabled = true;
      mockAccountSettings.set("acct_default::virtual_emby_token", "b".repeat(48));
      mockStorages = [
        {
          id: "cs_115",
          accountId: "acct_default",
          provider: "pan115",
          providerUid: "u115",
          label: "115网盘",
          payload: { cookie: "UID=1" },
          rootCid: "root",
          moviesCid: "movies",
          tvCid: "tv",
          animeCid: "anime",
          status: "active",
          frozenReason: null,
          frozenAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ];
      mockTrackedStates = [
        {
          accountId: "acct_default",
          connectedStorageId: "cs_115",
          title: {
            id: "tmdb_anime_99001",
            tmdbId: 99001,
            type: "anime",
            title: "黑暗召唤师在地下恋爱中",
            originalTitle: "Dark Summoner",
            year: 2026,
            aliases: [],
          },
          season: {
            id: "tmdb_anime_99001_s1",
            mediaTitleId: "tmdb_anime_99001",
            seasonNumber: 1,
            status: "active",
            qualityPreference: "1080p",
            storageDirectoryId: "dir_ds_s1",
            totalEpisodes: 6,
            latestAiredEpisode: 4,
            latestAiredSource: "metadata",
          },
          episodes: [
            {
              trackedSeasonId: "tmdb_anime_99001_s1",
              episodeCode: "S01E02",
              title: "第2集",
              airDate: "2026-10-12",
              airStatus: "aired",
              obtained: true,
              metadataStatus: "confirmed",
              verifiedFileIds: [],
            },
          ],
        },
      ];
      mockEpisodeCopies = [
        {
          trackedSeasonId: "tmdb_anime_99001_s1",
          episodeCode: "S01E02",
          storageId: "cs_115",
          fileIds: [],
          sizeBytes: null,
          quality: "1080p",
          runId: "r1",
          recordedAt: "2026-12-01T00:00:00.000Z",
          fileStatus: "present",
          verifiedAt: null,
          bindingSource: "legacy",
        },
      ];
      const inventoryRow = mockEpisodeCopies[0]!;
      mockEpisodeCopies.push(
        { ...inventoryRow, episodeCode: "S01E01", fileIds: ["e01"] },
        { ...inventoryRow, episodeCode: "S01E03", fileStatus: "missing_on_drive" },
        { ...inventoryRow, episodeCode: "S01E05", fileIds: ["e05"] },
      );
      mockDetailResult = {
        kind: "tv",
        mediaType: "anime",
        tmdbId: 99001,
        title: "黑暗召唤师在地下恋爱中",
        originalTitle: "Dark Summoner",
        year: 2026,
        overview: "",
        posterPath: "/poster.jpg",
        backdropPath: "/backdrop.jpg",
        aggregate: "partial",
        airing: true,
        untrackedSeasonNumbers: [],
        acquiring: false,
        seasons: [
          {
            seasonNumber: 1,
            totalEpisodes: 6,
            latestAiredEpisode: 4,
            tracked: true,
            status: "active",
            obtainedCount: 4,
            missingAiredCount: 1,
            trackedSeasonId: "tmdb_anime_99001_s1",
            episodes: [
              {
                episodeCode: "S01E01",
                title: "S01E01",
                airDate: null,
                airStatus: "aired",
                obtained: true,
                metadataStatus: "confirmed",
                verifiedFileCount: 1,
                displayState: "obtained",
                embyItemId: "ep_an_99001_1_1",
              },
              {
                episodeCode: "S01E02",
                title: "第2集",
                airDate: null,
                airStatus: "aired",
                obtained: true,
                metadataStatus: "confirmed",
                verifiedFileCount: 0,
                displayState: "obtained",
              },
              {
                episodeCode: "S01E03",
                title: "Episode 3",
                airDate: "2026-10-19",
                airStatus: "aired",
                obtained: true,
                metadataStatus: "confirmed",
                verifiedFileCount: 0,
                displayState: "obtained",
                allMissingOnDrive: true,
              },
              {
                episodeCode: "S01E04",
                title: "S01E04",
                airDate: null,
                airStatus: "aired",
                obtained: false,
                metadataStatus: "confirmed",
                verifiedFileCount: 0,
                displayState: "missing_aired",
              },
              {
                episodeCode: "S01E05",
                title: "S01E05",
                airDate: null,
                airStatus: "unaired",
                obtained: true,
                metadataStatus: "provider_ahead",
                verifiedFileCount: 1,
                displayState: "provider_ahead",
                embyItemId: "ep_an_99001_1_5",
              },
              {
                episodeCode: "S01E06",
                title: "第 6 集",
                airDate: null,
                airStatus: "unaired",
                obtained: false,
                metadataStatus: "confirmed",
                verifiedFileCount: 0,
                displayState: "unaired",
              },
            ],
          },
        ],
      };

      // Simulate cold cache -> ensureVirtualEmbyTmdbEnrichment populates mockEnrichments within 2.2s budget!
      ensureTmdbEnrichmentMock.mockImplementation(async () => {
        mockEnrichments = [
          {
            tmdbKind: "tv",
            tmdbId: 99001,
            seasonNumber: 0,
            fetchedAt: "2026-12-03T10:00:00.000Z",
            titleData: {
              overview: "召唤师与勇者在地下迷宫隐瞒身份的恋爱喜剧。",
              runtimeMinutes: 24,
              status: "Returning Series",
              genres: ["动画", "奇幻", "喜剧"],
              studios: ["Studio A"],
              people: [],
            },
          },
          {
            tmdbKind: "tv",
            tmdbId: 99001,
            seasonNumber: 1,
            fetchedAt: "2026-12-03T10:00:00.000Z",
            seasonData: {
              seasonNumber: 1,
              name: "第 1 季",
              overview: "",
              airDate: "2026-10-05",
              posterPath: "/s1.jpg",
              episodes: [
                {
                  episodeNumber: 1,
                  name: "地下迷宫的邂逅",
                  overview: "第一集剧情简介。",
                  airDate: "2026-10-05",
                  runtimeMinutes: 24,
                  stillPath: "/still_e01.jpg",
                  voteAverage: 8.1,
                },
                {
                  episodeNumber: 2,
                  name: "Episode 2",
                  overview: "第二集剧情简介。",
                  airDate: "2026-10-12",
                  runtimeMinutes: 24,
                  stillPath: "/still_e02.jpg",
                  voteAverage: 8.0,
                },
                {
                  episodeNumber: 3,
                  name: "第 3 集",
                  overview: "",
                  airDate: "2026-10-19",
                  runtimeMinutes: 24,
                  stillPath: null,
                  voteAverage: null,
                },
                {
                  episodeNumber: 4,
                  name: "秘密契约",
                  overview: "第四集剧情简介。",
                  airDate: "2026-10-26",
                  runtimeMinutes: 24,
                  stillPath: "/still_e04.jpg",
                  voteAverage: 8.4,
                },
                {
                  episodeNumber: 5,
                  name: "提前泄露的真心",
                  overview: "第五集超前源。",
                  airDate: "2026-12-10",
                  runtimeMinutes: 24,
                  stillPath: "/still_e05.jpg",
                  voteAverage: null,
                },
                {
                  episodeNumber: 6,
                  name: "第6集",
                  overview: "",
                  airDate: "2099-12-17",
                  runtimeMinutes: null,
                  stillPath: null,
                  voteAverage: null,
                },
              ],
            },
          },
        ];
      });

      const res = await GET(new NextRequest("http://localhost:3300/api/media/99001?t=anime"), {
        params: Promise.resolve({ tmdbId: "99001" }),
      });
      expect(res.status).toBe(200);
      expect(ensureTmdbEnrichmentMock).toHaveBeenCalledTimes(1);
      expect(ensureTmdbEnrichmentMock).toHaveBeenCalledWith([
        { tmdbKind: "tv", tmdbId: 99001, seasonNumber: 0 },
        { tmdbKind: "tv", tmdbId: 99001, seasonNumber: 1, seasonSettled: false, activeSchedule: true },
      ]);

      const json = (await res.json()) as {
        genres: string[];
        runtimeMinutes: number | null;
        view: {
          overview: string;
          seasons: Array<{
            episodes: Array<{
              episodeCode: string;
              realTitle: string | null;
              airDate: string | null;
              stillPath: string | null;
              overview: string | null;
              runtimeMinutes: number | null;
              sheetState: string;
            }>;
          }>;
        };
      };

      expect(json.genres).toEqual(["动画", "奇幻", "喜剧"]);
      expect(json.runtimeMinutes).toBe(24);
      expect(json.view.overview).toBe("召唤师与勇者在地下迷宫隐瞒身份的恋爱喜剧。");

      const eps = json.view.seasons[0]!.episodes;
      expect(eps.map((e) => [e.episodeCode, e.realTitle, e.stillPath, e.airDate, e.sheetState])).toEqual([
        ["S01E01", "地下迷宫的邂逅", "/still_e01.jpg", "2026-10-05", "playable"],
        ["S01E02", null, "/still_e02.jpg", "2026-10-12", "preparing"],
        ["S01E03", null, null, "2026-10-19", "missing_on_drive"],
        ["S01E04", "秘密契约", "/still_e04.jpg", "2026-10-26", "missing_aired"],
        ["S01E05", "提前泄露的真心", "/still_e05.jpg", "2026-12-10", "provider_ahead"],
        ["S01E06", null, null, "2099-12-17", "unaired"],
      ]);
      expect(eps[0]!.overview).toBe("第一集剧情简介。");
      expect(eps[0]!.runtimeMinutes).toBe(24);
    } finally {
      if (prevProvider === undefined) {
        delete process.env.MEDIA_TRACK_SEARCH_PROVIDER;
      } else {
        process.env.MEDIA_TRACK_SEARCH_PROVIDER = prevProvider;
      }
    }
  });

  it("clears enrichmentPending when warmer reports no active work for stale records", async () => {
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
    try {
      mockDetailResult = {
        kind: "tv",
        tmdbId: 777,
        title: "No Provider Show",
        acquiring: false,
        seasons: [{ seasonNumber: 1, tracked: true, latestAiredEpisode: 1, episodes: [{ episodeCode: "S01E01", obtained: true }] }],
      };
      ensureTmdbEnrichmentMock.mockImplementationOnce(async () => false as unknown as undefined);
      const coldRes = await GET(new NextRequest("http://localhost/api/media/777?t=tv"), {
        params: Promise.resolve({ tmdbId: "777" }),
      });
      expect(await coldRes.json()).toMatchObject({ enrichmentPending: false });

      mockEnrichments = [
        {
          tmdbKind: "tv",
          tmdbId: 777,
          seasonNumber: 0,
          fetchedAt: new Date().toISOString(),
          titleData: { genres: [], people: [], studios: [], status: "Ended" },
        },
      ];
      ensureTmdbEnrichmentMock.mockImplementationOnce(async () => false as unknown as undefined);
      const warmRes = await GET(new NextRequest("http://localhost/api/media/777?t=tv"), {
        params: Promise.resolve({ tmdbId: "777" }),
      });
      expect(await warmRes.json()).toMatchObject({ enrichmentPending: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
