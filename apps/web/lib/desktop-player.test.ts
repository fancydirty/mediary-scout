import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { MediaSheetResponse } from "../app/api/media/[tmdbId]/route";
import { desktopCinema } from "./desktop-player";

describe("desktopCinema edition metadata pass-through", () => {
  it("preserves optional codec, hdr, duration, diff, cutEvidence, and audioSummary fields", () => {
    const payload = {
      virtualEmbyEnabled: false,
      desktopPlayback: true,
      autoplayNext: true,
      playbackIndex: { repairable: false },
      playbackTokens: { mov_10: "pt_tok.sig" },
      progressByEpisode: {},
      subtitles: [],
      view: {
        kind: "movie",
        tmdbId: 10,
        title: "Test Film",
        obtained: true,
        allMissingOnDrive: false,
        embyItemId: "mov_10",
        driveBadges: [
          {
            storageId: "cs_1",
            brandLabel: "115",
            label: "115 网盘",
            sizeBytes: 12_000_000_000,
            quality: "4K",
            mediaSourceId: "ms_a",
            playable: true,
            codec: "HEVC",
            hdr: "HDR10",
            durationSeconds: 7200,
            durationDiffSeconds: 0,
            cutEvidence: "院线版",
            audioSummary: "英语 · 5.1",
          },
          {
            storageId: "cs_2",
            brandLabel: "夸克",
            label: "夸克网盘",
            sizeBytes: 14_000_000_000,
            quality: "4K",
            mediaSourceId: "ms_b",
            playable: true,
            codec: "HEVC",
            hdr: "DV",
            durationSeconds: 7440,
            durationDiffSeconds: 240,
            cutEvidence: "加长版",
            audioSummary: "英语 · Atmos",
          },
        ],
      },
    } as unknown as MediaSheetResponse;

    const cinema = desktopCinema(payload, {});
    expect(cinema.episodes[0]?.editions).toEqual([
      {
        mediaSourceId: "ms_a",
        storageId: "cs_1",
        brandLabel: "115",
        quality: "4K",
        sizeBytes: 12_000_000_000,
        codec: "HEVC",
        hdr: "HDR10",
        durationSeconds: 7200,
        durationDiffSeconds: 0,
        cutEvidence: "院线版",
        audioSummary: "英语 · 5.1",
      },
      {
        mediaSourceId: "ms_b",
        storageId: "cs_2",
        brandLabel: "夸克",
        quality: "4K",
        sizeBytes: 14_000_000_000,
        codec: "HEVC",
        hdr: "DV",
        durationSeconds: 7440,
        durationDiffSeconds: 240,
        cutEvidence: "加长版",
        audioSummary: "英语 · Atmos",
      },
    ]);
  });
});

import { createDetailSourceInventory } from "./library-catalog";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";

describe("M3 createDetailSourceInventory real metadata pass-through", () => {
  it("forwards real codec/hdr/durationSeconds/audioSummary when present and omits absent fields", () => {
    const inv = createDetailSourceInventory({
      storages: [{
        id: "cs_1", accountId: DEFAULT_ACCOUNT_ID, provider: "pan115", providerUid: "u1",
        label: "115 网盘", payload: {}, rootCid: "0", moviesCid: "m", tvCid: "t", animeCid: "a",
        status: "active", createdAt: "2026-12-26T00:00:00.000Z", frozenAt: null, frozenReason: null,
      }],
      copies: [
        {
          trackedSeasonId: "s1", episodeCode: "MOVIE", storageId: "cs_1",
          fileIds: ["fid_rich"], sizeBytes: 12_000_000_000, quality: "4K",
          runId: "r1", recordedAt: "2026-12-26T00:00:00.000Z", fileStatus: "present",
          codec: "HEVC", hdr: "DV", durationSeconds: 7200, audioSummary: "英语 · Atmos",
        } as Parameters<typeof createDetailSourceInventory>[0]["copies"][number],
        {
          trackedSeasonId: "s1", episodeCode: "MOVIE", storageId: "cs_1",
          fileIds: ["fid_plain"], sizeBytes: 4_000_000_000, quality: "1080p",
          runId: "r2", recordedAt: "2026-12-26T00:00:00.000Z", fileStatus: "present",
        },
      ],
      driveOrderRaw: null,
      trackedStates: [],
      allowProxyStreams: true,
      isMovie: true,
    });
    const badges = inv.badgesFor("MOVIE");
    const rich = badges.find((b) => b.fileId === "fid_rich");
    const plain = badges.find((b) => b.fileId === "fid_plain");
    expect(rich).toMatchObject({ codec: "HEVC", hdr: "DV", durationSeconds: 7200, audioSummary: "英语 · Atmos" });
    expect(plain?.codec).toBeUndefined();
    expect(plain?.hdr).toBeUndefined();
    expect(plain?.durationSeconds).toBeUndefined();
    expect(plain?.audioSummary).toBeUndefined();
  });
});
