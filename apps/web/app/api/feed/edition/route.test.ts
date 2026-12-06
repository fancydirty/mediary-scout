import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

vi.mock("server-only", () => ({}));
vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

let mockRepo = new InMemoryWorkflowRepository();
let mockAccountId = "acct_default";
let mockDemoMode = false;

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => mockDemoMode,
}));

vi.mock("../../../../lib/cinema-library", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/cinema-library")>(
    "../../../../lib/cinema-library",
  );
  return {
    ...actual,
    getCinemaLibraryData: vi.fn().mockResolvedValue({
      heroItems: [],
      continueWatching: [],
      posterEntries: [],
      inProgress: [],
      libraryCount: 0,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: [],
      rawNotifications: [],
      rawTrackedStates: [],
    }),
  };
});

vi.mock("../../../../lib/workflow-runtime", () => ({
  ensureDemoSeeded: vi.fn().mockResolvedValue(undefined),
  getCurrentAccountId: () => Promise.resolve(mockAccountId),
  getWorkflowRepository: () => mockRepo,
  getActiveWorkspaceScope: (storageId?: string) =>
    Promise.resolve({ accountId: mockAccountId, connectedStorageId: storageId ?? null }),
  getAccountScopedSettings: (accountId: string) => ({
    getSetting: (k: string) => mockRepo.getAccountSetting(accountId, k),
  }),
  getTmdbAccesses: () => Promise.resolve([]),
  notificationWindowSince: () => "2026-11-25T00:00:00Z",
  resolveAgentModelConfig: () => Promise.resolve({ baseURL: "", modelId: "", apiKey: "" }),
}));

import { CUE_FEED_EDITION_SETTING_KEY, toShanghaiIssueDate } from "../../../../lib/feed/edition";
import { viewCueFile } from "../../../../lib/cue/cue-workspace";
import { GET, POST } from "./route";

function makeJsonPost(url: string, body: unknown, origin = "http://localhost:3300"): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "localhost:3300",
      origin,
    },
    body: JSON.stringify(body),
  });
}

describe("/api/feed/edition route — Cache Read, Refresh, Feedback, & Security Guards", () => {
  beforeEach(() => {
    mockRepo = new InMemoryWorkflowRepository();
    mockAccountId = "acct_default";
    mockDemoMode = false;
  });

  it("enforces CSRF, auth, demo, and body validation on edition endpoints", async () => {
    const crossOrigin = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", { action: "refresh" }, "https://attacker.tld"),
    );
    expect(crossOrigin.status).toBe(403);

    mockAccountId = "acct_unauthenticated";
    const unauthGet = await GET(new NextRequest("http://localhost:3300/api/feed/edition"));
    expect(unauthGet.status).toBe(401);

    mockAccountId = "acct_default";
    mockDemoMode = true;
    const demoMut = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", { action: "refresh" }),
    );
    expect(demoMut.status).toBe(403);

    mockDemoMode = false;
    const badBody = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", { action: "unknown" }),
    );
    expect(badBody.status).toBe(400);
  });

  it("returns cached edition in 0ms on GET and records like/dislike feedback into user memories & dismissed set", async () => {
    await mockRepo.setAccountSetting(
      "acct_default",
      CUE_FEED_EDITION_SETTING_KEY,
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        issueDate: toShanghaiIssueDate(),
        source: "llm",
        stateFingerprint: "fp_abc",
        units: [
          {
            tmdbId: 329865,
            mediaType: "movie",
            title: "降临",
            year: 2016,
            posterPath: "/arrival.jpg",
            anchorLabel: "关联自《沙丘 2》",
            reason: "克制冷峻的语言学接触科幻。",
          },
          {
            tmdbId: 335984,
            mediaType: "movie",
            title: "银翼杀手 2049",
            year: 2017,
            posterPath: "/br2049.jpg",
            anchorLabel: "口碑精选",
            reason: "摄影美学极佳。",
          },
        ],
      }),
    );

    const getRes = await GET(new NextRequest("http://localhost:3300/api/feed/edition"));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      edition: { units: Array<{ tmdbId: number; liveStatus: string }> };
    };
    expect(getJson.edition.units).toHaveLength(2);
    expect(getJson.edition.units[0]?.liveStatus).toBe("unowned");

    // Like feedback -> edits the canonical profile.
    const likeRes = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", {
        action: "feedback",
        tmdbId: 329865,
        mediaType: "movie",
        title: "降临",
        sentiment: "like",
      }),
    );
    expect(likeRes.status).toBe(200);

    // Dislike feedback -> removes unit from cached edition immediately
    const dislikeRes = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", {
        action: "feedback",
        tmdbId: 335984,
        mediaType: "movie",
        title: "银翼杀手 2049",
        sentiment: "dislike",
      }),
    );
    expect(dislikeRes.status).toBe(200);

    const afterGetJson = (await (
      await GET(new NextRequest("http://localhost:3300/api/feed/edition"))
    ).json()) as { edition: { units: Array<{ tmdbId: number }> } };
    expect(afterGetJson.edition.units.map((u) => u.tmdbId)).toEqual([329865]);

    const memory = await viewCueFile(mockRepo, "acct_default", "MEMORY.md");
    if (!memory.ok) throw new Error(memory.reason);
    expect(memory.content).toContain("[观影口味与常驻偏好](memories/taste-profile.md)");
    expect(memory.content.split("## 明确避雷")[1]).toContain("少推《银翼杀手 2049》这类作品");
    const tasteTopic = await viewCueFile(mockRepo, "acct_default", "memories/taste-profile.md");
    if (!tasteTopic.ok) throw new Error(tasteTopic.reason);
    expect(tasteTopic.content).toContain("对《降临》这类作品感兴趣");
    expect(await mockRepo.listUserMemories("acct_default")).toEqual([]);
  });

  it("rotates via currentKeys on refresh, reports source='fallback' without locking DB cache, and flags exhausted=true when pool is depleted", async () => {
    const { getCinemaLibraryData } = await import("../../../../lib/cinema-library");
    vi.mocked(getCinemaLibraryData).mockResolvedValueOnce({
      heroItems: [],
      continueWatching: [],
      posterEntries: [
        {
          tmdbId: 792307,
          type: "movie",
          title: "可怜的东西",
          year: 2023,
          posterPath: "/pt.jpg",
          backdropPath: null,
          overview: "片库未观看佳作。",
          seasonCount: 1,
          obtainedEpisodes: 1,
          totalAiredEpisodes: 1,
          totalEpisodes: 1,
          releaseDate: "2023-12-08",
          state: "complete",
          airing: false,
        },
      ],
      inProgress: [],
      libraryCount: 1,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: [],
      rawNotifications: [],
      rawTrackedStates: [],
    });

    // 1. Refresh with empty currentKeys discovers the unplayed library gem (exhausted = false, source = fallback)
    const firstRefresh = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", {
        action: "refresh",
        currentKeys: [],
      }),
    );
    expect(firstRefresh.status).toBe(200);
    const firstJson = (await firstRefresh.json()) as {
      ok: boolean;
      exhausted: boolean;
      source: string;
      edition: { source?: string; units: Array<{ tmdbId: number }> };
    };
    expect(firstJson.exhausted).toBe(false);
    expect(firstJson.source).toBe("fallback");
    expect(firstJson.edition.source).toBe("fallback");
    expect(firstJson.edition.units.map((u) => u.tmdbId)).toEqual([792307]);
    // Fallback is NEVER written to CUE_FEED_EDITION_SETTING_KEY
    expect(
      await mockRepo.getAccountSetting("acct_default", CUE_FEED_EDITION_SETTING_KEY),
    ).toBeNull();

    // 2. Refresh again passing currentKeys=["movie:792307"] when no other candidates exist -> exhausted = true!
    vi.mocked(getCinemaLibraryData).mockResolvedValueOnce({
      heroItems: [],
      continueWatching: [],
      posterEntries: [
        {
          tmdbId: 792307,
          type: "movie",
          title: "可怜的东西",
          year: 2023,
          posterPath: "/pt.jpg",
          backdropPath: null,
          overview: "片库未观看佳作。",
          seasonCount: 1,
          obtainedEpisodes: 1,
          totalAiredEpisodes: 1,
          totalEpisodes: 1,
          releaseDate: "2023-12-08",
          state: "complete",
          airing: false,
        },
      ],
      inProgress: [],
      libraryCount: 1,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: [],
      rawNotifications: [],
      rawTrackedStates: [],
    });

    const secondRefresh = await POST(
      makeJsonPost("http://localhost:3300/api/feed/edition", {
        action: "refresh",
        currentKeys: ["movie:792307"],
      }),
    );
    expect(secondRefresh.status).toBe(200);
    const secondJson = (await secondRefresh.json()) as {
      ok: boolean;
      exhausted: boolean;
      source: string;
    };
    expect(secondJson.exhausted).toBe(true);
    expect(secondJson.source).toBe("fallback");
  });
});
