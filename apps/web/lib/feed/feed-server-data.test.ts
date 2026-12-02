import { describe, expect, it, vi } from "vitest";
import type { NotificationEvent, TrackedSeasonState } from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import {
  FEED_TIMELINE_FUTURE_DAYS,
  FEED_TIMELINE_PAST_DAYS,
  buildFeedTimelineDays,
  shanghaiDateKeyFromIso,
} from "./feed-server-data";

function makeSeriesState(input: {
  tmdbId: number;
  title: string;
  seasonNumber: number;
  episodes: Array<{ code: string; airDate: string | null; obtained: boolean }>;
}): TrackedSeasonState {
  const titleId = `tmdb_tv_${input.tmdbId}`;
  const seasonId = `${titleId}_s${input.seasonNumber}`;
  return {
    accountId: "acct_1",
    connectedStorageId: null,
    title: {
      id: titleId,
      tmdbId: input.tmdbId,
      type: "tv",
      title: input.title,
      originalTitle: input.title,
      year: 2025,
      aliases: [],
      posterPath: `/poster_${input.tmdbId}.jpg`,
    },
    season: {
      id: seasonId,
      mediaTitleId: titleId,
      seasonNumber: input.seasonNumber,
      status: "active",
      qualityPreference: "high",
      storageDirectoryId: "dir_1",
      totalEpisodes: input.episodes.length,
      latestAiredEpisode: 2,
      latestAiredSource: "metadata",
    },
    episodes: input.episodes.map((ep) => ({
      trackedSeasonId: seasonId,
      episodeCode: ep.code,
      airDate: ep.airDate,
      title: ep.code,
      airStatus: ep.obtained ? "aired" : "unaired",
      obtained: ep.obtained,
      metadataStatus: "confirmed",
      verifiedFileIds: ep.obtained ? ["file_1"] : [],
    })),
  };
}

describe("feed-server-data — 11-day Asia/Shanghai timeline & war-report aggregation", () => {
  it("computes exact 11-day window (-7 .. 今天 .. +3) across UTC midnight -> Asia/Shanghai boundary", () => {
    // 2026-12-02T17:30:00Z = 2026-12-03 01:30:00 in Asia/Shanghai!
    const nowMs = Date.parse("2026-12-02T17:30:00Z");
    expect(shanghaiDateKeyFromIso("2026-12-02T17:30:00Z")).toBe("2026-12-03");

    const days = buildFeedTimelineDays({
      trackedStates: [],
      notifications: [],
      nowMs,
    });

    expect(days).toHaveLength(FEED_TIMELINE_PAST_DAYS + 1 + FEED_TIMELINE_FUTURE_DAYS); // 11 days
    expect(days[0]?.offset).toBe(-7);
    expect(days[0]?.dateIso).toBe("2026-11-26");
    expect(days[7]?.offset).toBe(0);
    expect(days[7]?.isToday).toBe(true);
    expect(days[7]?.weekdayLabel).toBe("今天");
    expect(days[7]?.dateIso).toBe("2026-12-03");
    expect(days[10]?.offset).toBe(3);
    expect(days[10]?.isFuture).toBe(true);
    expect(days[10]?.dateIso).toBe("2026-12-06");

    // Empty days have badgeCount === 0 (never fabricated)
    expect(days.every((d) => d.badgeCount === 0)).toBe(true);
  });

  it("deduplicates same-day notifications per show/season, merges newlyObtained episodes, ignores routine already_current, and classifies landed vs attention", () => {
    const nowMs = Date.parse("2026-12-02T10:00:00Z"); // 2026-12-02 18:00 Shanghai
    const trackedStates: TrackedSeasonState[] = [
      makeSeriesState({
        tmdbId: 95396,
        title: "人生切割术",
        seasonNumber: 2,
        episodes: [
          { code: "S02E05", airDate: "2026-12-02", obtained: true },
          { code: "S02E06", airDate: "2026-12-02", obtained: true },
          { code: "S02E07", airDate: "2026-12-04", obtained: false },
        ],
      }),
      makeSeriesState({
        tmdbId: 88001,
        title: "迷雾追凶",
        seasonNumber: 1,
        episodes: [
          { code: "S01E03", airDate: "2026-12-01", obtained: false },
          // Airing today without notification yet -> appears in Today's scheduled!
          { code: "S01E04", airDate: "2026-12-02", obtained: false },
        ],
      }),
    ];

    const notifications: NotificationEvent[] = [
      // Morning run landed E05
      {
        id: "n_morning",
        workflowRunId: "run_1",
        kind: "episodes_restored",
        title: "人生切割术 第 2 季",
        body: "新增 S02E05",
        createdAt: "2026-12-02T01:00:00Z",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "airing",
          lines: ["已获取至第 5 集"],
          newlyObtained: ["E05"],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
      },
      // Afternoon run landed E06 on same day -> merges to E05–E06 in one row!
      {
        id: "n_afternoon",
        workflowRunId: "run_2",
        kind: "episodes_restored",
        title: "人生切割术 第 2 季",
        body: "新增 S02E06",
        createdAt: "2026-12-02T08:00:00Z",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "airing",
          lines: ["已获取至第 6 集"],
          newlyObtained: ["E06"],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
      },
      // Routine already_current sweep -> must NOT count toward badgeCount
      {
        id: "n_routine",
        workflowRunId: "run_routine",
        kind: "already_current",
        title: "例行巡检",
        body: "无变化",
        createdAt: "2026-12-02T09:00:00Z",
      },
      // Yesterday failed transfer with retriable runId
      {
        id: "n_fail_yesterday",
        workflowRunId: "run_fail_88",
        kind: "transfer_failed",
        title: "迷雾追凶 第 1 季",
        body: "AI_RetryError: Failed after 3 attempts. Last error: 429 Too Many Requests",
        createdAt: "2026-12-01T05:00:00Z",
        report: {
          titleName: "迷雾追凶",
          seasonLabel: "第 1 季",
          status: "failed",
          lines: ["AI_RetryError: Failed after 3 attempts. Last error: 429 Too Many Requests"],
          newlyObtained: [],
          realMissing: ["E03"],
          tmdbId: 88001,
          mediaType: "tv",
        },
      },
    ];

    const days = buildFeedTimelineDays({
      trackedStates,
      notifications,
      retriableRunIds: new Set(["run_fail_88"]),
      nowMs,
    });

    const yesterday = days.find((d) => d.offset === -1)!;
    expect(yesterday.dateIso).toBe("2026-12-01");
    expect(yesterday.badgeCount).toBe(1);
    expect(yesterday.attention).toHaveLength(1);
    expect(yesterday.attention[0]?.retriableRunId).toBe("run_fail_88");
    // Raw SDK 429 error sanitized to clean Chinese human message
    expect(yesterday.attention[0]?.summary).toContain("限流");

    const today = days.find((d) => d.isToday)!;
    expect(today.landed).toHaveLength(1);
    expect(today.landed[0]?.title).toBe("人生切割术");
    expect(today.landed[0]?.summary).toContain("E05–E06");
    expect(today.landed[0]?.playable).toBe(true);
    // 迷雾追凶 has S01E04 airing today and no notification today -> appears in today.scheduled!
    // Meanwhile 人生切割术 already has a landed card today -> NOT duplicated in today.scheduled!
    expect(today.scheduled).toHaveLength(1);
    expect(today.scheduled[0]?.title).toBe("迷雾追凶");
    expect(today.scheduled[0]?.label).toContain("S01E04");
    expect(today.badgeCount).toBe(2);

    const plusTwo = days.find((d) => d.offset === 2)!;
    expect(plusTwo.dateIso).toBe("2026-12-04");
    expect(plusTwo.scheduled).toHaveLength(1);
    expect(plusTwo.scheduled[0]?.label).toBe("更新 S02E07");
    expect(plusTwo.scheduled[0]?.label).not.toContain("守候");
  });
});
