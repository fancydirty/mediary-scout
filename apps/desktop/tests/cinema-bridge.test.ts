import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encodeEmbyMediaSourceId, InMemoryWorkflowRepository } from "@media-track/workflow";
import { desktopCinema } from "../../web/lib/desktop-player";
import type { MediaSheetResponse } from "../../web/app/api/media/[tmdbId]/route";
import type { CinemaPosterEntry } from "../../web/lib/cinema-library";
import { desktopPlaybackUpdate, observePlayback, withLocalPlayback, type LocalPlayback } from "../../web/lib/playback-updates";
import { POST } from "../../web/app/api/playback/progress/route";
import { cinemaCatalog } from "../src/cinema-catalog.js";
import { postMpvProgress, type MpvUiEvent } from "../src/mpv-player.js";

const repo = new InMemoryWorkflowRepository();
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../web/lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default", getWorkflowRepository: () => repo,
}));
vi.mock("../../web/lib/agent-api/auth", () => ({ verifyAgentApiToken: async () => true }));
vi.mock("../../web/lib/demo-mode", () => ({ isDemoMode: () => false }));

describe("playWithMpv cinema bridge", () => {
  it("keeps selectable episodes independent of autoplay and supplies only verified consecutive edges", () => {
    const base = "http://127.0.0.1:3000/";
    const source = encodeEmbyMediaSourceId("drive", "100000000000000001");
    const tokens: Record<string,string> = {};
    const season = (seasonNumber: number, numbers: number[]) => ({
      seasonNumber, totalEpisodes: Math.max(...numbers), latestAiredEpisode: Math.max(...numbers),
      episodes: numbers.map(n => {
        const embyItemId = ["ep_an_42", seasonNumber, n].join("_");
        tokens[embyItemId] = "pt_private.ticket";
        return { episodeCode: "S" + seasonNumber + "E" + n, obtained: true, embyItemId,
          realTitle: "第 " + n + " 集", stillPath: "/abc.jpg",
          driveBadges: [{ mediaSourceId: source, storageId: "drive", brandLabel: "115", playable: true,
            sizeBytes: 2000, quality: "4K", fileId: "private", label: "private" },
            { mediaSourceId: "ms_other", storageId: "second", playable: false }],
        };
      }),
    });
    const payload = { desktopPlayback: true, autoplayNext: false, playbackTokens: tokens, progressByEpisode: {},
      view: { kind: "tv", mediaType: "anime", tmdbId: 42, title: "Test", seasons: [season(1,[1,3,4]),season(2,[1,2])] },
    } as unknown as MediaSheetResponse;
    delete tokens.ep_an_42_2_2;
    const input = desktopCinema(payload, {});
    expect(input.episodes.map(e => e.nextItemId)).toEqual([undefined,"ep_an_42_1_4","ep_an_42_2_1",undefined]);
    expect(JSON.stringify(input)).not.toContain("private");
    const accepted = cinemaCatalog(input, {
      url: base + "api/playback/local/ep_an_42_1_3?ticket=pt_private.ticket&MediaSourceId=" + source,
      title: "Test", tmdbId: 42, mediaType: "anime", seasonNumber: 1, episodeNumber: 3, embyItemId: "ep_an_42_1_3",
    }, base);
    expect(accepted?.autoplayNext).toBe(false);
    expect(accepted?.initial.episode.editions).toHaveLength(1);
    expect(accepted?.episodes.map(e => e.nextItemId)).toEqual(input.episodes.map(e => e.nextItemId));
    expect(accepted?.initial.episode.still).toBe("abc.jpg");
  });

  it("preserves brandLabel fallback from label and passes preferredStorageId into cinemaCatalog", () => {
    const base = "http://127.0.0.1:3000/";
    const sourceA = encodeEmbyMediaSourceId("driveA", "100000000000000001");
    const sourceB = encodeEmbyMediaSourceId("driveB", "100000000000000002");
    const tokens = { ep_tv_7_1_1: "pt_a.ticket", ep_tv_7_1_2: "pt_b.ticket" };
    const payload = {
      desktopPlayback: true,
      autoplayNext: true,
      playbackTokens: tokens,
      progressByEpisode: {},
      view: {
        kind: "tv",
        mediaType: "tv",
        tmdbId: 7,
        title: "Fallback Test",
        seasons: [{
          seasonNumber: 1,
          totalEpisodes: 2,
          latestAiredEpisode: 2,
          episodes: [
            {
              episodeCode: "S1E1",
              obtained: true,
              embyItemId: "ep_tv_7_1_1",
              realTitle: "One",
              driveBadges: [
                { mediaSourceId: sourceA, storageId: "driveA", playable: true, label: "115", quality: "4K", sizeBytes: 1000 },
              ],
            },
            {
              episodeCode: "S1E2",
              obtained: true,
              embyItemId: "ep_tv_7_1_2",
              realTitle: "Two",
              driveBadges: [
                { mediaSourceId: sourceB, storageId: "driveB", brandLabel: "夸克", playable: true, label: "Quark", quality: "1080p", sizeBytes: 500 },
              ],
            },
          ],
        }],
      },
    } as unknown as MediaSheetResponse;
    const input = desktopCinema(payload, {}, "driveA");
    expect(input.preferredStorageId).toBe("driveA");
    expect(input.episodes[0]?.editions[0]?.brandLabel).toBe("115");
    const accepted = cinemaCatalog(input, {
      url: base + "api/playback/local/ep_tv_7_1_1?ticket=pt_a.ticket&MediaSourceId=" + sourceA,
      title: "Fallback Test",
      tmdbId: 7,
      mediaType: "tv",
      seasonNumber: 1,
      episodeNumber: 1,
      embyItemId: "ep_tv_7_1_1",
    }, base);
    expect(accepted?.preferredStorageId).toBe("driveA");
    expect(accepted?.initial.edition.brandLabel).toBe("115 网盘");
  });

  it("projects the first clock and the real route receipt onto the rail without a detail sheet", async () => {
    let rows: LocalPlayback[] = [];
    const clock = { mediaType: "tv" as const, tmdbId: 42, seasonNumber: 1, episodeNumber: 3, clientSessionId: "mpv-new" };
    const poster = { tmdbId: 42, type: "tv", title: "Test", obtainedEpisodes: 3, state: "complete" } as CinemaPosterEntry;
    const receive = (ev: MpvUiEvent) => {
      const update = desktopPlaybackUpdate(ev);
      if (update) rows = observePlayback(rows,update,Date.now());
    };
    receive({ type: "progress", ...clock, positionSeconds: .1, durationSeconds: 1800 });
    expect(withLocalPlayback([], [poster], rows)).toMatchObject([{ episodeNumber: 3, localStart: true }]);
    const saved = await postMpvProgress({ ...clock, track: { ...clock, title: "Test" }, clientTimestampMs: Date.now(),
      event: "seek", positionSeconds: 450, durationSeconds: 1800, played: false, ended: false },
    body => POST(new NextRequest("http://127.0.0.1:3000/api/playback/progress", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer offline" }, body,
    })));
    if (saved.kind !== "committed") throw new Error("No matching playback receipt");
    receive({ type: "progress-saved", receipt: saved.receipt, reason: "seek" });
    expect(withLocalPlayback([], [poster], rows)).toMatchObject([{ episodeNumber: 3, localStart: false, progressPercent: 25 }]);
    expect(await repo.getPlaybackProgress({ ...clock, accountId: "acct_default" })).toMatchObject({ positionTicks: 4500000000 });
  });
});
