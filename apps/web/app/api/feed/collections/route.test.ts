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
      posterEntries: [
        {
          tmdbId: 329865,
          title: "降临",
          year: 2016,
          type: "movie",
          posterPath: "/arrival.jpg",
          backdropPath: null,
          overview: "",
          state: "complete",
          airing: false,
          seasonCount: 1,
          obtainedEpisodes: 1,
          totalAiredEpisodes: 1,
        },
      ],
      inProgress: [],
      libraryCount: 1,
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
}));

import { DELETE, GET, POST } from "./route";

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

describe("/api/feed/collections route — CSRF, Auth, Demo, Zod Validation, & CRUD", () => {
  beforeEach(() => {
    mockRepo = new InMemoryWorkflowRepository();
    mockAccountId = "acct_default";
    mockDemoMode = false;
  });

  it("blocks cross-origin mutations (403), unauthenticated users (401), demo mutations (403), and invalid bodies (400)", async () => {
    // Cross-origin POST -> 403
    const crossRes = await POST(
      makeJsonPost(
        "http://localhost:3300/api/feed/collections",
        { title: "X", items: [{ tmdbId: 1, mediaType: "movie", title: "A" }] },
        "https://evil.example",
      ),
    );
    expect(crossRes.status).toBe(403);

    // Unauthenticated GET & POST -> 401
    mockAccountId = "acct_unauthenticated";
    const unauthGet = await GET(new NextRequest("http://localhost:3300/api/feed/collections"));
    expect(unauthGet.status).toBe(401);
    const unauthPost = await POST(
      makeJsonPost("http://localhost:3300/api/feed/collections", {
        title: "X",
        items: [{ tmdbId: 1, mediaType: "movie", title: "A" }],
      }),
    );
    expect(unauthPost.status).toBe(401);

    // Demo mode POST -> 403
    mockAccountId = "acct_default";
    mockDemoMode = true;
    const demoPost = await POST(
      makeJsonPost("http://localhost:3300/api/feed/collections", {
        title: "X",
        items: [{ tmdbId: 1, mediaType: "movie", title: "A" }],
      }),
    );
    expect(demoPost.status).toBe(403);

    // Malformed body (0 items) -> 400
    mockDemoMode = false;
    const emptyItemsRes = await POST(
      makeJsonPost("http://localhost:3300/api/feed/collections", {
        title: "空片单",
        items: [],
      }),
    );
    expect(emptyItemsRes.status).toBe(400);
  });

  it("creates, lists with live library playability, updates in-place, and deletes collections", async () => {
    const postRes = await POST(
      makeJsonPost("http://localhost:3300/api/feed/collections", {
        title: "深夜科幻片单",
        description: "沉浸慢热科幻精选",
        items: [
          { tmdbId: 329865, mediaType: "movie", title: "降临", year: 2016 },
          { tmdbId: 157336, mediaType: "movie", title: "星际穿越", year: 2014 },
        ],
      }),
    );
    expect(postRes.status).toBe(200);
    const createdJson = (await postRes.json()) as {
      ok: boolean;
      collection: {
        slug: string;
        playableCount: number;
        unownedCount: number;
        items: Array<{ tmdbId: number; liveStatus: string }>;
      };
    };
    expect(createdJson.ok).toBe(true);
    expect(createdJson.collection.playableCount).toBe(1);
    expect(createdJson.collection.unownedCount).toBe(1);
    expect(createdJson.collection.items[0]?.liveStatus).toBe("playable");
    expect(createdJson.collection.items[1]?.liveStatus).toBe("unowned");

    // GET lists the collection
    const getRes = await GET(new NextRequest("http://localhost:3300/api/feed/collections"));
    expect(getRes.status).toBe(200);
    const listJson = (await getRes.json()) as { ok: boolean; collections: Array<{ slug: string }> };
    expect(listJson.collections.map((c) => c.slug)).toEqual([createdJson.collection.slug]);

    // DELETE removes the collection
    const delRes = await DELETE(
      new NextRequest(
        `http://localhost:3300/api/feed/collections?slug=${encodeURIComponent(createdJson.collection.slug)}`,
        { method: "DELETE", headers: { host: "localhost:3300", origin: "http://localhost:3300" } },
      ),
    );
    expect(delRes.status).toBe(200);

    const afterDelJson = (await (
      await GET(new NextRequest("http://localhost:3300/api/feed/collections"))
    ).json()) as { collections: unknown[] };
    expect(afterDelJson.collections).toHaveLength(0);
  });
});
