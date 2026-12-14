import type { NotificationEvent, TrackedSeasonState, TmdbEnrichmentRecord } from "@media-track/workflow";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { buildEpisodeAirDateLookup, buildFeedTimelineDays, tmdbEpisodeLookupKey } from "./feed-server-data";

vi.mock("server-only", () => ({}));

const nowMs = Date.parse("2026-12-14T06:00:00Z");
const yesterday = "2026-12-13",
  today = "2026-12-14";
const tmdbId = 283938;
function series(
  s: number,
  n: number,
  date: string | null,
  obtained = false,
  aired = false,
  id = tmdbId,
): TrackedSeasonState {
  return {
    accountId: "owner",
    connectedStorageId: obtained ? "quark" : "115",
    title: { id: "title", tmdbId: id, title: "同名剧", originalTitle: "同名剧", aliases: [], type: "anime", year: 2026 },
    season: {
      id: "season",
      mediaTitleId: "title",
      seasonNumber: s,
      status: "active",
      qualityPreference: "any",
      storageDirectoryId: "dir",
      latestAiredEpisode: aired ? n : n - 1,
      totalEpisodes: n + 1,
      latestAiredSource: "metadata",
    },
    episodes: [
      {
        trackedSeasonId: "season",
        episodeCode: `S${s}E${n}`,
        airDate: date,
        title: "",
        obtained,
        airStatus: aired ? "aired" : "unaired",
        metadataStatus: "confirmed",
        verifiedFileIds: obtained ? ["file"] : [],
      },
    ],
  };
}
function notice(
  s: number,
  n: number,
  kind: "no_coverage" | "episodes_restored" | "already_current" | "transfer_failed",
  at: string,
  id = tmdbId,
): NotificationEvent {
  const missing = kind === "no_coverage" || kind === "transfer_failed";
  return {
    id: at + kind,
    workflowRunId: at,
    kind,
    title: "同名剧",
    createdAt: at,
    body: "",
    connectedStorageId: missing ? "115" : "quark",
    report: {
      tmdbId: id,
      mediaType: "anime",
      titleName: "同名剧",
      seasonLabel: `第 ${s} 季`,
      status: missing ? (kind === "no_coverage" ? "no_coverage" : "failed") : "airing",
      lines: [missing ? (kind === "no_coverage" ? "没有合适片源" : "转存失败") : "已跟至最新"],
      newlyObtained: kind === "episodes_restored" ? [`E${n}`] : [],
      realMissing: missing ? [`E${n}`] : [],
    },
  };
}

it("keeps a missed forecast visible, distinguishes missing confirmation from missing media, and excludes it from no-new-episodes", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 2, max: 200 }), fc.boolean(), (s, n, aired) => {
      const trackedStates = [series(s, n, null, false, aired), series(s, n, null, false, false)];
      const notifications = [
        notice(s, n, "already_current", "2026-12-13T22:00:08Z"),
        notice(s, n, "already_current", "2026-12-12T22:00:05Z"),
      ];
      const days = buildFeedTimelineDays({
        trackedStates,
        notifications,
        nowMs,
        episodeAirDateLookup: new Map([[tmdbEpisodeLookupKey(tmdbId, s, n), yesterday]]),
      });
      for (const day of days.filter((d) => d.isToday || d.offset === -1)) {
        expect(day.routineChecked).toEqual([]);
        expect(day.badgeCount).toBe(1);
        expect(day.scheduled[0]).toMatchObject({ seasonNumber: s, episodeNumber: n, obtained: false, playable: false });
        expect(day.scheduled[0]?.label).toContain(aired ? "已播，等待获取" : "尚未确认播出");
        expect(day.scheduled[0]?.label).not.toMatch(/未找到|没找到|已入库/);
      }
    }),
  );
});

it("recognises an explicit same-season last-airing confirmation, never just an air date", () => {
  const cache: TmdbEnrichmentRecord[] = [
    {
      tmdbKind: "tv",
      tmdbId,
      seasonNumber: 0,
      fetchedAt: new Date(nowMs).toISOString(),
      titleData: {
        genres: [],
        people: [],
        studios: [],
        lastEpisodeToAir: { seasonNumber: 1, episodeNumber: 10, airDate: yesterday },
      },
    },
  ];
  const day = buildFeedTimelineDays({
    nowMs,
    trackedStates: [series(1, 10, yesterday), series(2, 10, yesterday)],
    notifications: [],
    episodeAirDateLookup: buildEpisodeAirDateLookup(cache),
  }).find((d) => d.isToday)!;
  expect(day.scheduled.find((row) => row.seasonNumber === 1)?.label).toContain("已播，等待获取");
  expect(day.scheduled.find((row) => row.seasonNumber === 2)?.label).toContain("尚未确认播出");
});

it("attributes an early miss and later cross-drive recovery by exact episode, preserving the original day", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 99 }), fc.boolean(), (s, n, sameDay) => {
      const miss = notice(s, n, "no_coverage", sameDay ? "2026-12-13T22:02:00Z" : "2026-12-12T22:02:00Z");
      const success = notice(s, n, "episodes_restored", "2026-12-14T08:50:02Z");
      success.report!.newlyObtained.push(`E${n + 1}`);
      const trackedStates = [series(s, n, yesterday, true, true), series(s, n, yesterday, false, true)];
      const days = buildFeedTimelineDays({
        nowMs: nowMs + 4 * 3600000,
        trackedStates,
        notifications: [miss, success],
        retriableRunIds: new Set([miss.workflowRunId]),
      });
      const current = days.find((d) => d.isToday)!;
      expect(current.badgeCount).toBe(1);
      expect(current.landed[0]?.summary).toContain("补齐");
      expect(current.landed[0]?.followUp).toContain("16:50");
      expect(current.landed[0]?.followUp).toContain("未找到");
      expect(current.attention).toEqual([]);
      if (!sameDay) {
        const then = days.find((d) => d.offset === -1)!;
        expect(then.badgeCount).toBe(1);
        expect(then.attention[0]?.summary).toContain("后已补齐");
        expect(then.attention[0]?.resolved).toBe(true);
        expect(then.attention[0]?.retriableRunId).toBeUndefined();
      }
    }),
  );
});

it("never resolves an unrelated episode, same-name title or a different season", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 30 }), (n, s) => {
      const miss = notice(s, n, "transfer_failed", "2026-12-12T22:02:00Z");
      const notifications = [
        miss,
        notice(s, n + 1, "episodes_restored", "2026-12-14T02:00:00Z"),
        notice(s + 1, n, "episodes_restored", "2026-12-14T02:00:00Z"),
        notice(s, n, "episodes_restored", "2026-12-14T02:00:00Z", tmdbId + 1),
      ];
      const days = buildFeedTimelineDays({
        nowMs,
        trackedStates: [series(s, n, yesterday, false, true), series(s, n, yesterday, true, true, tmdbId + 1)],
        notifications,
      });
      const then = days.find((d) => d.offset === -1)!;
      expect(then.attention[0]?.missingRanges.length).toBe(1);
      expect(then.attention[0]?.resolved).not.toBe(true);
      expect(days.find((d) => d.isToday)?.scheduled.some((x) => x.tmdbId === tmdbId && x.episodeNumber === n)).toBe(true);
    }),
  );
});

it("keeps a postponement on its former day and shows only a preview on the new date", () => {
  const days = buildFeedTimelineDays({
    nowMs,
    trackedStates: [series(1, 10, null)],
    notifications: [],
    episodeAirDateLookup: new Map([
      [tmdbEpisodeLookupKey(tmdbId, 1, 10), { airDate: "2026-12-16", previousAirDate: yesterday }],
    ]),
  });
  expect(days.find((d) => d.offset === -1)?.scheduled[0]?.label).toMatch(/延期.*12月16日/);
  expect(days.find((d) => d.isToday)?.scheduled[0]?.label).toMatch(/延期.*12月16日/);
  expect(days.find((d) => d.offset === 2)?.scheduled[0]?.label).toBe("更新 S01E10");
  expect(days.find((d) => d.offset === 2)?.landed).toEqual([]);
});

it("does not obscure a second release on the same day or date yesterday's inventory as today's arrival", () => {
  const days = buildFeedTimelineDays({
    nowMs,
    trackedStates: [
      series(1, 10, today, true, true),
      series(1, 11, today, false, true),
      series(3, 10, yesterday, true, true),
    ],
    notifications: [notice(1, 10, "episodes_restored", "2026-12-14T02:00:00Z")],
  });
  const current = days.find((d) => d.isToday)!;
  expect(current.landed).toHaveLength(1);
  expect(current.scheduled).toHaveLength(1);
  expect(current.scheduled[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 11, obtained: false, playable: false });
  expect(days.find((d) => d.offset === -1)?.landed).toEqual([]);
});

it("viewer combines the host's arrivals and old schedule outcome without claiming playback before the exact copy is present", async () => {
  const { mergeViewerTimeline } = await import("./viewer-timeline");
  const { shanghaiDateKeyFromIso } = await import("./feed-server-data");
  const identity = {
    titleKey: "tv:283938",
    tmdbId,
    mediaType: "anime" as const,
    title: "同名剧",
    posterPath: null,
    seasonNumber: 1,
    episodeNumber: 10,
  };
  const createdAt = new Date(nowMs).toISOString();
  for (const got of [false, true]) {
    const states = [series(1, 10, yesterday, got, true), series(1, 9, yesterday, true, true)];
    const days = buildFeedTimelineDays({ nowMs, trackedStates: states, notifications: [] });
    mergeViewerTimeline(
      days,
      {
        v: 1,
        generatedAt: createdAt,
        patrol: null,
        attention: [],
        landed: [
          {
            ...identity,
            id: "land",
            dateIso: today,
            createdAt,
            summary: "已补齐 E10",
            backdropPath: null,
            driveLabels: ["夸克"],
            addedBadge: "E10",
            sizeLabel: null,
          },
        ],
        scheduled: [
          {
            ...identity,
            key: "before",
            dateIso: yesterday,
            obtained: got,
            outcome: true,
            label: "第 10 集 · 12月14日 已入库",
          },
        ],
      },
      states,
      shanghaiDateKeyFromIso,
    );
    const d = days.find((day) => day.isToday)!;
    expect(d.landed[0]?.playable).toBe(got);
    expect(d.badgeCount).toBe(1);
    expect(days.find((day) => day.offset === -1)?.scheduled.map((row) => row.label)).toEqual(["第 10 集 · 12月14日 已入库"]);
  }
});

it("does not call a two-episode miss resolved when only one arrives", () => {
  const miss = notice(1, 4, "no_coverage", "2026-12-12T22:03:00Z");
  miss.report!.realMissing.push("E05");
  const success = notice(1, 4, "episodes_restored", "2026-12-14T01:00:00Z");
  const days = buildFeedTimelineDays({
    nowMs,
    trackedStates: [series(1, 4, yesterday, true, true), series(1, 5, yesterday, false, true)],
    notifications: [miss, success],
  });
  expect(days.find((d) => d.offset === -1)?.attention[0]).toMatchObject({ missingRanges: ["E05"] });
  const today = days.find((d) => d.isToday)!;
  expect(today.landed[0]?.followUp).toContain("补到部分集数");
  expect(today.landed[0]?.summary).not.toContain("已补齐");
  expect(today.scheduled[0]).toMatchObject({ episodeNumber: 5, playable: false });
});
