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

import { CUE_FEED_EDITION_SETTING_KEY } from "../../../../lib/feed/edition";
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
        generatedAt: "2026-12-02T10:00:00Z",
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

    // Like feedback -> writes taste: memory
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

    const memories = await mockRepo.listUserMemories("acct_default");
    expect(memories.map((m) => m.key)).toEqual(
      expect.arrayContaining(["taste:ed_m_329865", "avoid:ed_m_335984"]),
    );
  });
});
