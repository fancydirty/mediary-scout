import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InMemoryWorkflowRepository } from "@media-track/workflow";

let repo: InMemoryWorkflowRepository;
let currentAccountId = "acct_default";
let demoMode = false;
let agentTokenValid = false;

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: () => demoMode,
}));

vi.mock("../../../../lib/agent-api/auth", () => ({
  verifyAgentApiToken: async () => agentTokenValid,
}));

vi.mock("../../../../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => currentAccountId,
  getWorkflowRepository: () => repo,
}));

import { POST, __resetPlaybackWatermarksForTests } from "./route";

function sameOriginReq(body: unknown, extraHeaders?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost:3300/api/playback/progress", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3300",
      host: "localhost:3300",
      "sec-fetch-site": "same-origin",
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/playback/progress (M1 hardened)", () => {
  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
    currentAccountId = "acct_default";
    demoMode = false;
    agentTokenValid = false;
    __resetPlaybackWatermarksForTests();
  });

  it("enforces auth (401), demo read-only (403), CSRF (403), Content-Type (415), and schema/JSON validation (400)", async () => {
    demoMode = true;
    const demoRes = await POST(
      sameOriginReq({ tmdbId: 157336, mediaType: "movie", positionSeconds: 600, durationSeconds: 10000 }),
    );
    expect(demoRes.status).toBe(403);
    demoMode = false;

    currentAccountId = "acct_unauthenticated";
    const unauth = await POST(
      sameOriginReq({ tmdbId: 157336, mediaType: "movie", positionSeconds: 600, durationSeconds: 10000 }),
    );
    expect(unauth.status).toBe(401);

    currentAccountId = "acct_default";
    const csrf = await POST(
      new NextRequest("http://localhost:3300/api/playback/progress", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          host: "localhost:3300",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ tmdbId: 157336, mediaType: "movie", positionSeconds: 600, durationSeconds: 10000 }),
      }),
    );
    expect(csrf.status).toBe(403);

    const badCt = await POST(
      sameOriginReq(
        { tmdbId: 157336, mediaType: "movie", positionSeconds: 600, durationSeconds: 10000 },
        { "content-type": "text/plain" },
      ),
    );
    expect(badCt.status).toBe(415);

    const badJson = await POST(sameOriginReq("{not-json"));
    expect(badJson.status).toBe(400);

    const badSchema = await POST(
      sameOriginReq({ tmdbId: -1, mediaType: "movie", positionSeconds: 10, durationSeconds: 100 }),
    );
    expect(badSchema.status).toBe(400);
  });

  it("authenticates Desktop mpv Bearer writeback in LAN single-user mode WITHOUT Origin header (regression: 403 bug)", async () => {
    // In single-user LAN mode, `getCurrentAccountId()` returns `acct_default`, while Electron sends
    // `Authorization: Bearer <token>` and NO `Origin`/`Referer`/`Sec-Fetch-Site`.
    currentAccountId = "acct_default";
    agentTokenValid = true;
    const rLanDesktop = await POST(
      new NextRequest("http://127.0.0.1:3300/api/playback/progress", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local_agent_secret",
        },
        body: JSON.stringify({
          tmdbId: 157336,
          mediaType: "movie",
          positionSeconds: 900,
          durationSeconds: 7200,
          event: "pause",
        }),
      }),
    );
    expect(rLanDesktop.status).toBe(200);
    const saved = await repo.getPlaybackProgress({
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    expect(saved?.positionTicks).toBe(900 * 10_000_000);

    // Invalid Bearer token must fail closed with 401 even when LAN account exists
    agentTokenValid = false;
    const badBearer = await POST(
      new NextRequest("http://127.0.0.1:3300/api/playback/progress", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong_secret",
        },
        body: JSON.stringify({
          tmdbId: 157336,
          mediaType: "movie",
          positionSeconds: 900,
          durationSeconds: 7200,
        }),
      }),
    );
    expect(badBearer.status).toBe(401);
  });

  it("protects existing resume position from positionSeconds=0 and sub-floor pause/close, while letting explicit seek/played=false reset", async () => {
    // Sub-floor initial open stores 0 (doesn't pollute Continue Watching)
    const rInit = await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 5,
        durationSeconds: 10000,
        event: "close",
      }),
    );
    expect(rInit.status).toBe(200);
    const afterInit = await repo.getPlaybackProgress({
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    expect(afterInit?.positionTicks).toBe(0);

    // Real mid-playback save (movie normalized to 1:1)
    const r1 = await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 2,
        episodeNumber: 3,
        positionSeconds: 1200,
        durationSeconds: 10000,
        event: "timeupdate",
        clientTimestampMs: 2_000_000,
      }),
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-store");

    // Stale out-of-order timeupdate (clientTimestampMs older than previous same-client packet) is ignored with metrics
    const rStale = await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 800,
        durationSeconds: 10000,
        event: "timeupdate",
        clientTimestampMs: 1_990_000,
      }),
    );
    const jStale = (await rStale.json()) as { ignored?: string; progressPercent?: number; remainingMinutes?: number };
    expect(jStale.ignored).toBe("stale");
    expect(jStale.progressPercent).toBe(12);
    expect(jStale.remainingMinutes).toBeGreaterThan(100);

    // Startup positionSeconds=0 timeupdate AND sub-floor close/pause MUST NOT wipe 1200s!
    for (const ev of ["timeupdate", "pause", "close"] as const) {
      await POST(
        sameOriginReq({
          tmdbId: 157336,
          mediaType: "movie",
          positionSeconds: ev === "timeupdate" ? 0 : 4,
          durationSeconds: 0,
          event: ev,
          clientTimestampMs: 2_010_000,
        }),
      );
      const cur = await repo.getPlaybackProgress({
        accountId: "acct_default",
        tmdbId: 157336,
        mediaType: "movie",
        seasonNumber: 1,
        episodeNumber: 1,
      });
      expect(cur?.positionTicks).toBe(1200 * 10_000_000);
      expect(cur?.durationTicks).toBe(10000 * 10_000_000);
    }

    // Explicit seek to 0 ("从头播放") DOES reset saved resume point to 0
    await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 0,
        durationSeconds: 10000,
        event: "seek",
        clientTimestampMs: 2_020_000,
      }),
    );
    const afterSeek0 = await repo.getPlaybackProgress({
      accountId: "acct_default",
      tmdbId: 157336,
      mediaType: "movie",
      seasonNumber: 1,
      episodeNumber: 1,
    });
    expect(afterSeek0?.positionTicks).toBe(0);

    // event: "ended" with durationSeconds: 0 still marks played=true and keeps existing durationTicks
    const rEnd = await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 0,
        durationSeconds: 0,
        event: "ended",
      }),
    );
    expect((await rEnd.json()).played).toBe(true);

    // Rewatching preserves sticky played=true; explicit played=false clears it
    await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 120,
        durationSeconds: 0,
        event: "pause",
      }),
    );
    expect(
      (
        await repo.getPlaybackProgress({
          accountId: "acct_default",
          tmdbId: 157336,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
        })
      )?.played,
    ).toBe(true);

    await POST(
      sameOriginReq({
        tmdbId: 157336,
        mediaType: "movie",
        positionSeconds: 0,
        durationSeconds: 10000,
        played: false,
      }),
    );
    expect(
      (
        await repo.getPlaybackProgress({
          accountId: "acct_default",
          tmdbId: 157336,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
        })
      )?.played,
    ).toBe(false);
  });

  it("supports Season 0 anime OVAs via Bearer auth", async () => {
    currentAccountId = "acct_unauthenticated";
    agentTokenValid = true;
    const rDesktop = await POST(
      new NextRequest("http://localhost:3300/api/playback/progress", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer desktop_secret",
        },
        body: JSON.stringify({
          tmdbId: 94605,
          mediaType: "anime",
          seasonNumber: 0,
          episodeNumber: 1,
          positionSeconds: 300,
          durationSeconds: 1400,
          event: "pause",
        }),
      }),
    );
    expect(rDesktop.status).toBe(200);
    const ova = await repo.getPlaybackProgress({
      accountId: "acct_default",
      tmdbId: 94605,
      mediaType: "anime",
      seasonNumber: 0,
      episodeNumber: 1,
    });
    expect(ova?.seasonNumber).toBe(0);
    expect(ova?.positionTicks).toBe(300 * 10_000_000);
  });

  it("toggles all obtained S01E01..S01E03 episodes consistently when applyToTitle=true (mark watched & unmark)", async () => {
    vi.spyOn(repo, "listTrackedSeasonStates").mockResolvedValueOnce([
      {
        accountId: "acct_default",
        connectedStorageId: "s1",
        title: {
          id: "t_s",
          tmdbId: 55511,
          type: "tv",
          title: "三体",
          originalTitle: "Three-Body",
          year: 2023,
          aliases: [],
          posterPath: null,
        },
        season: {
          id: "ts_s",
          mediaTitleId: "t_s",
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "4k",
          storageDirectoryId: "dir_s",
          totalEpisodes: 3,
          latestAiredEpisode: 3,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: "ts_s",
            episodeCode: "S01E01",
            airDate: null,
            title: "第1集",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["f1"],
          },
          {
            trackedSeasonId: "ts_s",
            episodeCode: "S01E02",
            airDate: null,
            title: "第2集",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["f2"],
          },
          {
            trackedSeasonId: "ts_s",
            episodeCode: "S01E03",
            airDate: null,
            title: "第3集",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: ["f3"],
          },
        ],
      },
    ]);

    const markRes = await POST(
      sameOriginReq({
        tmdbId: 55511,
        mediaType: "tv",
        positionSeconds: 0,
        durationSeconds: 0,
        played: true,
        applyToTitle: true,
        event: "pause",
      }),
    );
    expect(markRes.status).toBe(200);
    const rowsAfterMark = await repo.listPlaybackProgress("acct_default", { tmdbId: 55511 });
    expect(rowsAfterMark).toHaveLength(3);
    expect(rowsAfterMark.map((r) => `S${r.seasonNumber}E${r.episodeNumber}`).sort()).toEqual([
      "S1E1",
      "S1E2",
      "S1E3",
    ]);
    expect(rowsAfterMark.every((r) => r.played)).toBe(true);

    const unmarkRes = await POST(
      sameOriginReq({
        tmdbId: 55511,
        mediaType: "tv",
        positionSeconds: 0,
        durationSeconds: 0,
        played: false,
        applyToTitle: true,
        event: "pause",
      }),
    );
    expect(unmarkRes.status).toBe(200);
    const rowsAfterUnmark = await repo.listPlaybackProgress("acct_default", { tmdbId: 55511 });
    expect(rowsAfterUnmark).toHaveLength(3);
    expect(rowsAfterUnmark.every((r) => r.played === false)).toBe(true);
  });
});
