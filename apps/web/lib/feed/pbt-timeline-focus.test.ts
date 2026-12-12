import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { NotificationEvent } from "@media-track/workflow";
import { buildFeedTimelineDays } from "./feed-server-data";

vi.mock("server-only", () => ({}));
const createdAt = "2026-12-12T12:00:00Z";

function event(season: number | null, codes: string[], movie = false, replaced = false): NotificationEvent {
  const title = movie ? "海街日记" : "冰之城墙";
  return {
    id: "day", workflowRunId: "run", kind: replaced ? "replacement_done" : movie ? "movie_acquired" : "episodes_restored",
    title, createdAt, body: "已入库",
    report: {
      tmdbId: movie ? 315846 : 283428, titleName: title, mediaType: movie ? "movie" : "anime",
      seasonLabel: season == null ? null : `第 ${season} 季`, newlyObtained: codes, realMissing: [],
      driveLabels: ["123"], status: replaced ? "replaced" : movie ? "acquired" : "airing", lines: [],
    },
  };
}

function landed(...notifications: NotificationEvent[]) {
  const today = buildFeedTimelineDays({ trackedStates: [], notifications, nowMs: Date.parse(createdAt) }).find(d => d.isToday)!;
  expect(today.landed).toHaveLength(1);
  return today.landed[0]!;
}

it("points repeated reports of a single arrival at the stated episode, without guessing from a mixed batch", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 25 }), fc.integer({ min: 1, max: 260 }), (seasonNumber, episodeNumber) => {
    const code = "E" + String(episodeNumber).padStart(2, "0");
    const full = "S" + String(seasonNumber).padStart(2, "0") + code;
    expect(landed(event(seasonNumber, [code]), event(seasonNumber, [full]))).toMatchObject({ seasonNumber, episodeNumber });
    expect(landed(event(null, [full]))).toMatchObject({ seasonNumber, episodeNumber });
    for (const codes of [[full, `E${episodeNumber + 1}`], [full, `S${seasonNumber + 1}${code}`], [`E01–${code}`], ["E0"], []]) {
      expect(landed(event(seasonNumber, codes)).episodeNumber).toBeUndefined();
    }
    expect(landed(event(null, [code])).episodeNumber).toBeUndefined();
  }));
});

it("a historic receipt on its own cannot guarantee picture quality, improvement or current playback", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 1e11 }), fc.boolean(), (totalBytes, replaced) => {
    const n = event(null, [], true, replaced);
    Object.assign(n.report!, { fileCount: 1, totalBytes });
    const item = landed(n);
    expect(item.summary).toBe(replaced ? "已更换片源" : "已入库");
    expect(item.playable).toBe(false);
    expect(item.sizeLabel).toBeTruthy();
  }));
});
