import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { LocalSubtitle, PlaybackProgress } from "@media-track/workflow";

let mockSubtitles: LocalSubtitle[] = [];
let mockProgress: PlaybackProgress[] = [];
let mockAccountId = "acct_default";
let mockDemoMode = false;
let mockDetailResult: Record<string, unknown> | null = null;
const mockAccountSettings = new Map<string, string>();
const getDetailViewMock = vi.fn(async (..._args: unknown[]) => mockDetailResult);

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

vi.mock("../../../../lib/library-catalog", () => ({
  getDetailView: (...args: unknown[]) => getDetailViewMock(...args),
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => mockAccountId,
  isRemoteRequest: () => false,
  resolveGlobalWorkspace: async () => ({ storageId: undefined }),
  getWorkflowRepository: () => ({
    getSetting: async () => "0",
    getAccountSetting: async (acct: string, key: string) =>
      mockAccountSettings.get(`${acct}::${key}`) ?? null,
    listPlaybackProgress: async () => mockProgress,
    listLocalSubtitles: async () => mockSubtitles,
  }),
}));

import { GET } from "./route";

describe("GET /api/media/[tmdbId] subtitle formatting & progress alignment", () => {
  beforeEach(() => {
    mockAccountId = "acct_default";
    mockDemoMode = false;
    mockAccountSettings.clear();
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
});
