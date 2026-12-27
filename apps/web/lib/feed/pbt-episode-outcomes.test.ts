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

it("renders exact R6.10 replace-request continuation copy and never merges unrelated requests or uses legacy template", async () => {
  const { formatReplaceOutcomeCopy, indexOutcomes } = await import("./episode-outcomes");
  const missPending: NotificationEvent = {
    id: "n_miss",
    workflowRunId: "run_miss",
    kind: "no_coverage",
    title: "测试电影",
    body: "",
    createdAt: "2026-12-25T15:32:12Z",
    report: {
      tmdbId: 550,
      mediaType: "movie",
      titleName: "测试电影",
      seasonLabel: null,
      status: "no_coverage",
      lines: [],
      newlyObtained: [],
      realMissing: [],
      replaceContext: {
        requestId: "req_1",
        originalDriveLabel: "115",
        originalSizeBytes: Math.round(46.05 * 1024 ** 3),
        originalStatus: "present",
        hasPending: true,
      },
    },
  };
  expect(formatReplaceOutcomeCopy(missPending)).toBe(
    "这次没找到更合适的版本，115 原版仍可看。下次巡检继续找。",
  );

  // Unrelated acquisition (no causal link) must NOT resolve missPending.
  const unrelated: NotificationEvent = {
    id: "n_other",
    workflowRunId: "run_other",
    kind: "episodes_restored",
    title: "测试电影",
    body: "",
    createdAt: "2026-12-26T00:00:00Z",
    report: {
      tmdbId: 550,
      mediaType: "movie",
      titleName: "测试电影",
      seasonLabel: null,
      status: "acquired",
      lines: [],
      newlyObtained: [],
      realMissing: [],
    },
  };
  const idxUnrelated = indexOutcomes([unrelated, missPending], (iso) => iso.slice(0, 10));
  expect(idxUnrelated.recoveryFor("n_miss")).toBeUndefined();

  // Same-request continuation with both copies verified present emits exact copy (never "未找到合适片源，已入库").
  const continued: NotificationEvent = {
    id: "n_done",
    workflowRunId: "run_done",
    kind: "replacement_done",
    title: "测试电影",
    body: "",
    createdAt: "2026-12-25T22:08:26Z",
    report: {
      tmdbId: 550,
      mediaType: "movie",
      titleName: "测试电影",
      seasonLabel: null,
      status: "replaced",
      lines: [],
      newlyObtained: [],
      realMissing: [],
      replaceContext: {
        requestId: "req_1",
        originRunId: "run_miss",
        originalDriveLabel: "115",
        originalSizeBytes: Math.round(46.05 * 1024 ** 3),
        originalStatus: "present",
        newDriveLabel: "123 网盘",
        newSizeBytes: Math.round(22.56 * 1024 ** 3),
        whenLabel: "昨晚",
      },
    },
  };
  const idxLinked = indexOutcomes([continued, missPending], (iso) => iso.slice(0, 10));
  expect(idxLinked.recoveryFor("n_miss")?.id).toBe("n_done");
  const copy = formatReplaceOutcomeCopy(continued, { miss: missPending, complete: true });
  expect(copy).toBe("昨晚的换源请求已完成。123 网盘新增 22.56 GiB 版本，115 原版 46.05 GiB 仍保留。");
  expect(copy).not.toContain("未找到合适片源，已入库");

  // Withdrawn / original missing / unverified never claim "原版仍保留" or "下次巡检继续找".
  expect(formatReplaceOutcomeCopy({
    ...missPending,
    report: { ...missPending.report!, replaceContext: { ...missPending.report!.replaceContext!, withdrawn: true, hasPending: false } },
  })).not.toContain("下次巡检继续找");
  expect(formatReplaceOutcomeCopy({
    ...continued,
    report: { ...continued.report!, replaceContext: { ...continued.report!.replaceContext!, originalStatus: "missing" } },
  })).not.toContain("仍保留");

  // Missing current originalStatus must default to "unverified" even if linked miss said "present".
  const unverifiedContinuation = formatReplaceOutcomeCopy({
    ...continued,
    report: {
      ...continued.report!,
      replaceContext: {
        requestId: "req_1",
        originRunId: "run_miss",
        newDriveLabel: "123 网盘",
        newSizeBytes: Math.round(10 * 1024 ** 3),
      },
    },
  }, { miss: missPending, complete: true });
  expect(unverifiedContinuation).toContain("原版状态暂未核实");
  expect(unverifiedContinuation).not.toContain("仍保留");

  // Independent pending replace IDs (A and B pending on the same movie): resolving A leaves B pending and vice versa.
  const missA: NotificationEvent = {
    ...missPending, id: "n_miss_a", workflowRunId: "run_a", createdAt: "2026-12-25T10:00:00Z",
    report: { ...missPending.report!, replaceContext: { requestId: "req_a", originalStatus: "present", originalDriveLabel: "115", hasPending: true } },
  };
  const missB: NotificationEvent = {
    ...missPending, id: "n_miss_b", workflowRunId: "run_b", createdAt: "2026-12-25T11:00:00Z",
    report: { ...missPending.report!, replaceContext: { requestId: "req_b", originalStatus: "present", originalDriveLabel: "115", hasPending: true } },
  };
  const doneA: NotificationEvent = {
    ...continued, id: "n_done_a", workflowRunId: "run_a2", createdAt: "2026-12-25T12:00:00Z",
    report: { ...continued.report!, replaceContext: { requestId: "req_a", originRunId: "run_a", originalStatus: "present", originalDriveLabel: "115", newDriveLabel: "夸克" } },
  };
  const idxAOnly = indexOutcomes([doneA, missB, missA], (iso) => iso.slice(0, 10));
  expect(idxAOnly.recoveryFor("n_miss_a")?.id).toBe("n_done_a");
  expect(idxAOnly.recoveryFor("n_miss_b")).toBeUndefined();

  const doneB: NotificationEvent = {
    ...continued, id: "n_done_b", workflowRunId: "run_b2", createdAt: "2026-12-25T13:00:00Z",
    report: { ...continued.report!, replaceContext: { requestId: "req_b", originRunId: "run_b", originalStatus: "present", originalDriveLabel: "115", newDriveLabel: "UC" } },
  };
  const idxBFirst = indexOutcomes([doneB, missB, missA], (iso) => iso.slice(0, 10));
  expect(idxBFirst.recoveryFor("n_miss_b")?.id).toBe("n_done_b");
  expect(idxBFirst.recoveryFor("n_miss_a")).toBeUndefined();

  // Feed server data: linked movie replace does NOT duplicate summary and followUp, and preserves concurrent other-drive failure.
  const movieDays = buildFeedTimelineDays({
    trackedStates: [],
    notifications: [continued, missPending],
    nowMs: Date.parse("2026-12-26T06:00:00Z"),
  });
  const landedMovie = movieDays.flatMap((d) => d.landed).find((x) => x.tmdbId === 550);
  expect(landedMovie?.summary).toBe("昨晚的换源请求已完成。123 网盘新增 22.56 GiB 版本，115 原版 46.05 GiB 仍保留。");
  expect(landedMovie?.followUp).toBeUndefined();

  const concurrentFail: NotificationEvent = {
    id: "n_other_fail",
    workflowRunId: "run_other_fail",
    connectedStorageId: "cs_quark",
    kind: "transfer_failed",
    title: "测试电影",
    body: "夸克空间不足",
    createdAt: "2026-12-25T15:35:00Z",
    report: {
      tmdbId: 550,
      mediaType: "movie",
      titleName: "测试电影",
      seasonLabel: null,
      status: "failed",
      lines: ["夸克空间不足"],
      newlyObtained: [],
      realMissing: [],
    },
  };
  const attDays = buildFeedTimelineDays({
    trackedStates: [],
    notifications: [concurrentFail, missPending],
    nowMs: Date.parse("2026-12-26T06:00:00Z"),
  });
  const att = attDays.flatMap((d) => d.attention).find((x) => x.tmdbId === 550);
  expect(att?.agentLines.some((l) => l.includes("这次没找到更合适的版本"))).toBe(true);
  expect(att?.agentLines.some((l) => l.includes("夸克空间不足"))).toBe(true);

  // B8: Legacy no_coverage wrongly carrying kind:"replacement_done" MUST NOT land as replaced.
  const badLegacyNoCov: NotificationEvent = {
    id: "n_legacy_nocov", workflowRunId: "run_legacy_nocov", kind: "replacement_done",
    title: "测试电影", body: "暂无", createdAt: "2026-12-26T02:00:00Z",
    report: {
      tmdbId: 551, mediaType: "movie", titleName: "测试电影", seasonLabel: null,
      status: "no_coverage", lines: ["还没找到可以换的版本"], newlyObtained: [], realMissing: [],
      replaceContext: { requestId: "req_nc", originalStatus: "missing", originalDriveLabel: "115", hasPending: false },
    },
  };
  const ncDays = buildFeedTimelineDays({
    trackedStates: [], notifications: [badLegacyNoCov], nowMs: Date.parse("2026-12-26T06:00:00Z"),
  });
  expect(ncDays.flatMap((d) => d.landed).some((x) => x.tmdbId === 551)).toBe(false);
  const ncAtt = ncDays.flatMap((d) => d.attention).find((x) => x.tmdbId === 551);
  expect(ncAtt?.summary).toContain("原版当前不可用");
  expect(ncAtt?.summary).not.toContain("下次巡检继续找");

  // B8: Partial replacement report says 部分完成 (never 已完成) and keeps replaced + pending episodes.
  const partialReplace: NotificationEvent = {
    id: "n_partial_rep", workflowRunId: "run_partial_rep", kind: "partial",
    title: "测试剧", body: "换好 1 集", createdAt: "2026-12-26T03:00:00Z",
    report: {
      tmdbId: 552, mediaType: "tv", titleName: "测试剧", seasonLabel: null,
      status: "partial", lines: ["换好 1 集（S01E01），1 集还在找（S01E02）"],
      newlyObtained: [], realMissing: ["S01E02"],
      replaceContext: { requestId: "req_p", originalStatus: "present", originalDriveLabel: "115", newDriveLabel: "夸克" },
    },
  };
  const pDays = buildFeedTimelineDays({
    trackedStates: [], notifications: [partialReplace], nowMs: Date.parse("2026-12-26T06:00:00Z"),
  });
  const pLanded = pDays.flatMap((d) => d.landed).find((x) => x.tmdbId === 552);
  expect(pLanded?.summary).toContain("部分完成");
  expect(pLanded?.summary).not.toContain("已完成");
  expect(pLanded?.summary).toContain("S01E01");
  expect(pLanded?.summary).toContain("S01E02");
});
