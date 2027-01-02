import { describe, expect, it, vi } from "vitest";
import type {
  NotificationEvent,
  TmdbEnrichmentRecord,
  TrackedSeasonState,
} from "@media-track/workflow";

vi.mock("server-only", () => ({}));

import { InMemoryWorkflowRepository } from "@media-track/workflow";
import * as cinemaLibraryMod from "../cinema-library";
import * as workflowRuntimeMod from "../workflow-runtime";
import {
  FEED_TIMELINE_FUTURE_DAYS,
  FEED_TIMELINE_PAST_DAYS,
  buildEpisodeAirDateLookup,
  buildFeedTimelineDays,
  formatFeedFailureReason,
  getFeedPageData,
  shanghaiDateIso,
  shanghaiDateKeyFromIso,
} from "./feed-server-data";

it("points both stored and newly reported failures at the current settings", () => {
  expect(formatFeedFailureReason("请检查「设置 → 资源与服务」")).toBe("请检查「设置 → 网盘与片源」");
  expect(formatFeedFailureReason("请前往「网盘连接」")).toBe("请前往「设置 → 网盘与片源」");
  expect(formatFeedFailureReason("请检查「设置 → AI 与服务」")).toBe("请检查「设置 → 影伴与模型」");
  expect(formatFeedFailureReason("HTTP 401")).toContain("设置 → 影伴与模型 → 模型中心");
  expect(formatFeedFailureReason("HTTP 402 Payment Required")).toBe(
    "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型",
  );
  expect(formatFeedFailureReason("AI_APICallError: Insufficient Balance")).toBe(
    "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型",
  );
  expect(
    formatFeedFailureReason("Failed after 3 attempts. Last error: You exceeded your current quota [insufficient_quota]"),
  ).toBe("模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型");
  expect(formatFeedFailureReason("Provider returned error: Insufficient credits (status 402)")).toBe(
    "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型",
  );
  expect(formatFeedFailureReason("Your credit balance is too low to access the Anthropic API.")).toBe(
    "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型",
  );
  expect(formatFeedFailureReason("预扣费额度失败: 令牌额度已用尽")).toBe(
    "模型服务余额或配额不足（非网盘故障），请在「设置 → 影伴与模型 → 模型中心」检查额度或切换模型",
  );
  expect(formatFeedFailureReason("AI_RetryError: Failed after 3 attempts. Last error: 429 Too Many Requests")).toBe(
    "模型请求触发限流，可稍后重试",
  );
  expect(formatFeedFailureReason("夸克网盘空间不足")).toBe("夸克网盘空间不足");
  expect(formatFeedFailureReason("PAN123_DOWNLOAD_FAILED: dispatch resolution returned HTTP 402")).toBe(
    "PAN123_DOWNLOAD_FAILED: dispatch resolution returned HTTP 402",
  );
  expect(formatFeedFailureReason("QUARK_AUTH_FAILED: upstream returned HTTP 403")).toBe(
    "QUARK_AUTH_FAILED: upstream returned HTTP 403",
  );
  expect(formatFeedFailureReason("PIKPAK_REQUEST_FAILED: HTTP 429 Too Many Requests")).toBe(
    "PIKPAK_REQUEST_FAILED: HTTP 429 Too Many Requests",
  );
  expect(formatFeedFailureReason("PROWLARR_AUTH_FAILED: HTTP 401 Unauthorized")).toBe(
    "PROWLARR_AUTH_FAILED: HTTP 401 Unauthorized",
  );
  expect(formatFeedFailureReason("SOURCE_BAD_RESPONSE: status 402 Payment Required")).toBe(
    "SOURCE_BAD_RESPONSE: status 402 Payment Required",
  );
  expect(formatFeedFailureReason("CONNECTOR_HTTP_ERROR: status 402 Payment Required")).toBe(
    "CONNECTOR_HTTP_ERROR: status 402 Payment Required",
  );
});

function makeSeriesState(input: {
  tmdbId: number;
  title: string;
  type?: "tv" | "anime";
  seasonNumber: number;
  connectedStorageId?: string | null;
  status?: "active" | "completed";
  episodes: Array<{ code: string; airDate: string | null; obtained: boolean; title?: string }>;
}): TrackedSeasonState {
  const titleId = `tmdb_tv_${input.tmdbId}`;
  const seasonId = `${titleId}_s${input.seasonNumber}`;
  return {
    accountId: "acct_1",
    connectedStorageId: input.connectedStorageId ?? null,
    title: {
      id: titleId,
      tmdbId: input.tmdbId,
      type: input.type ?? "tv",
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
      status: input.status ?? "active",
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
      title: ep.title ?? ep.code,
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

  it("deduplicates same-day notifications per show/season, merges newlyObtained episodes, collects routineChecked without inflating badgeCount, and classifies landed vs attention", () => {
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
        connectedStorageId: "sto_115",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "airing",
          lines: ["已获取至第 5 集", "跨盘分布：115隔离测试 1 集"],
          driveLabels: ["115隔离测试"],
          newlyObtained: ["E05"],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
      },
      // Afternoon run landed E06 on another drive -> merges to E05–E06 in one row
      {
        id: "n_afternoon",
        workflowRunId: "run_2",
        kind: "episodes_restored",
        title: "人生切割术 第 2 季",
        body: "新增 S02E06",
        createdAt: "2026-12-02T08:00:00Z",
        connectedStorageId: "sto_quark",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "airing",
          lines: ["已获取至第 6 集", "跨盘分布：115隔离测试 1 集 · 夸克网盘 1 集"],
          driveLabels: ["夸克网盘"],
          newlyObtained: ["E06"],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
      },
      // A later run on 115 didn't land anything, but must not erase the morning landing's brand.
      {
        id: "n_115_later",
        workflowRunId: "run_115_later",
        kind: "no_coverage",
        title: "人生切割术 第 2 季",
        body: "暂无资源",
        createdAt: "2026-12-02T09:00:00Z",
        connectedStorageId: "sto_115",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "no_coverage",
          lines: ["暂无资源"],
          newlyObtained: [],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
      },
      // Routine already_current sweep -> must NOT count toward badgeCount
      {
        id: "n_routine_frieren",
        workflowRunId: "run_routine_1",
        kind: "already_current",
        title: "葬送的芙莉莲 第 1 季",
        body: "已是最新",
        createdAt: "2026-12-01T22:00:00Z", // 2026-12-02 06:00 Shanghai
        report: {
          titleName: "葬送的芙莉莲",
          seasonLabel: "第 1 季",
          status: "airing",
          lines: ["已收齐 9/9 集"],
          newlyObtained: [],
          realMissing: [],
          tmdbId: 209867,
          mediaType: "anime",
        },
      },
      // Routine already_current for 人生切割术 -> excluded from routineChecked because it already landed today!
      {
        id: "n_routine_dup_sev",
        workflowRunId: "run_routine_2",
        kind: "already_current",
        title: "人生切割术 第 2 季",
        body: "已是最新",
        createdAt: "2026-12-01T22:00:00Z",
        report: {
          titleName: "人生切割术",
          seasonLabel: "第 2 季",
          status: "airing",
          lines: ["已获取至第 5 集"],
          newlyObtained: [],
          realMissing: [],
          tmdbId: 95396,
          mediaType: "tv",
        },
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
      driveBrandById: new Map([["sto_115", "115"]]),
      nowMs,
    });

    const yesterday = days.find((d) => d.offset === -1)!;
    expect(yesterday.dateIso).toBe("2026-12-01");
    expect(yesterday.badgeCount).toBe(1);
    expect(yesterday.attention).toHaveLength(1);
    expect(yesterday.attention[0]?.retriableRunId).toBe("run_fail_88");
    expect(yesterday.attention[0]?.missingRanges).toEqual(["E03"]);
    // Raw SDK 429 error sanitized to clean Chinese human message
    expect(yesterday.attention[0]?.summary).toContain("限流");

    const today = days.find((d) => d.isToday)!;
    expect(today.landed).toHaveLength(1);
    expect(today.landed[0]?.title).toBe("人生切割术");
    expect(today.landed[0]?.addedRanges).toEqual(["E05–E06"]);
    expect(today.landed[0]?.summary).toContain("E05–E06");
    expect(today.landed[0]?.playable).toBe(true);
    expect(today.landed[0]?.driveLabels).toEqual(["夸克", "115"]);
    expect(today.landed[0]?.agentLines).toEqual([]);

    // Collapsible routineChecked populated without inflating badgeCount!
    expect(today.routineTimeLabel).toBe("06:00");
    expect(today.routineChecked).toHaveLength(1);
    expect(today.routineChecked[0]).toMatchObject({
      tmdbId: 209867,
      mediaType: "anime",
      title: "葬送的芙莉莲",
      seasonLabel: "第 1 季",
      line: "已收齐 9/9 集",
    });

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

  it("preserves cross-drive no_coverage & partial report.lines verbatim, cross-checks realMissing against unified trackedStates, and carries selectionPreference", () => {
    const nowMs = Date.parse("2026-12-03T10:00:00Z"); // 2026-12-03 18:00 Shanghai
    const trackedStates: TrackedSeasonState[] = [
      // Show 1 (胆大党): Drive 1 has E01..E08 obtained, E09 still missing across all drives
      makeSeriesState({
        tmdbId: 240411,
        title: "胆大党",
        type: "anime",
        seasonNumber: 1,
        connectedStorageId: "sto_115",
        episodes: [
          { code: "S01E07", airDate: null, obtained: true },
          { code: "S01E08", airDate: null, obtained: true },
          { code: "S01E09", airDate: null, obtained: false },
        ],
      }),
      // Show 2 (怪兽8号): Drive 1 reported E05 missing in morning, Drive 2 obtained E05 in afternoon!
      makeSeriesState({
        tmdbId: 207468,
        title: "怪兽 8 号",
        type: "anime",
        seasonNumber: 1,
        connectedStorageId: "sto_115",
        episodes: [{ code: "S01E05", airDate: null, obtained: false }],
      }),
      makeSeriesState({
        tmdbId: 207468,
        title: "怪兽 8 号",
        type: "anime",
        seasonNumber: 1,
        connectedStorageId: "sto_quark",
        episodes: [{ code: "S01E05", airDate: null, obtained: true }],
      }),
      // Show 3 (流人): pure no_coverage across two drives, E04 still missing
      makeSeriesState({
        tmdbId: 113988,
        title: "流人",
        type: "tv",
        seasonNumber: 4,
        connectedStorageId: "sto_115",
        episodes: [{ code: "S04E04", airDate: null, obtained: false }],
      }),
    ];

    const notifications: NotificationEvent[] = [
      // Show 1: Drive 1 landed E08 today, E09 still missing; Drive 2 failed because Quark is full
      {
        id: "n_ddd_115",
        workflowRunId: "run_ddd_1",
        kind: "episodes_restored",
        title: "胆大党 第 1 季",
        body: "新增 E08，缺 E09",
        createdAt: "2026-12-03T01:00:00Z",
        connectedStorageId: "sto_115",
        report: {
          titleName: "胆大党",
          seasonLabel: "第 1 季",
          status: "partial",
          lines: ["本次有新增，仍有已播集数待补"],
          newlyObtained: ["E08"],
          realMissing: ["E09"],
          tmdbId: 240411,
          mediaType: "anime",
          selectionPreference: "优先 1080p 简繁内封字幕",
        },
      },
      {
        id: "n_ddd_quark",
        workflowRunId: "run_ddd_2",
        kind: "transfer_failed",
        title: "胆大党 第 1 季",
        body: "空间已满",
        createdAt: "2026-12-03T01:05:00Z",
        connectedStorageId: "sto_quark",
        report: {
          titleName: "胆大党",
          seasonLabel: "第 1 季",
          status: "failed",
          lines: ["空间已满"],
          newlyObtained: [],
          realMissing: ["E07", "E08", "E09"], // E07 & E08 are obtained on Drive 1 -> must resolve to ONLY E09!
          tmdbId: 240411,
          mediaType: "anime",
        },
      },
      // Show 2: Morning no_coverage on Drive 1, resolved by Drive 2 in trackedStates + afternoon landing
      {
        id: "n_k8_morning",
        workflowRunId: "run_k8_1",
        kind: "no_coverage",
        title: "怪兽 8 号 第 1 季",
        body: "暂无资源",
        createdAt: "2026-12-03T00:30:00Z",
        connectedStorageId: "sto_115",
        report: {
          titleName: "怪兽 8 号",
          seasonLabel: "第 1 季",
          status: "no_coverage",
          lines: ["早间巡检暂未出源"],
          newlyObtained: [],
          realMissing: ["E05"],
          tmdbId: 207468,
          mediaType: "anime",
        },
      },
      {
        id: "n_k8_afternoon",
        workflowRunId: "run_k8_2",
        kind: "episodes_restored",
        title: "怪兽 8 号 第 1 季",
        body: "新增 E05",
        createdAt: "2026-12-03T06:00:00Z",
        connectedStorageId: "sto_quark",
        report: {
          titleName: "怪兽 8 号",
          seasonLabel: "第 1 季",
          status: "airing",
          lines: ["已获取至最新 · 后续更新自动追踪"],
          newlyObtained: ["E05"],
          realMissing: [],
          tmdbId: 207468,
          mediaType: "anime",
        },
      },
      // Show 3: Pure no_coverage with real human agent explanation — NEVER overwritten with generic boilerplate!
      {
        id: "n_sh_nocov",
        workflowRunId: "run_sh_1",
        kind: "no_coverage",
        title: "流人 第 4 季",
        body: "已播至 E04，当前缺 E04；暂无可用分享源",
        createdAt: "2026-12-03T02:00:00Z",
        connectedStorageId: "sto_115",
        report: {
          titleName: "流人",
          seasonLabel: "第 4 季",
          status: "no_coverage",
          lines: ["已播至 E04，当前缺 E04；暂无可用分享源"],
          newlyObtained: [],
          realMissing: ["E04"],
          tmdbId: 113988,
          mediaType: "tv",
          selectionPreference: "4K HDR 双语字幕",
        },
      },
    ];

    const days = buildFeedTimelineDays({
      trackedStates,
      notifications,
      retriableRunIds: new Set(["run_ddd_2"]),
      driveLabelById: new Map([["sto_quark", "夸克备用盘"]]),
      driveBrandById: new Map([
        ["sto_115", "115"],
        ["sto_quark", "夸克"],
      ]),
      nowMs,
    });

    const today = days.find((d) => d.isToday)!;

    // 胆大党: partial landed item keeps BOTH addedRanges AND unresolved missingRanges + real cross-drive reason + retry + selectionPreference
    const dandadan = today.landed.find((x) => x.tmdbId === 240411)!;
    expect(dandadan).toBeDefined();
    expect(dandadan.addedRanges).toEqual(["E08"]);
    expect(dandadan.missingRanges).toEqual(["E09"]); // E07 & E08 resolved via sto_115!
    expect(dandadan.agentLines).toEqual(["夸克备用盘：空间已满"]);
    expect(dandadan.driveLabels).toEqual(["115"]);
    expect(dandadan.selectionPreference).toBe("优先 1080p 简繁内封字幕");
    expect(dandadan.retriableRunId).toBe("run_ddd_2");
    expect(dandadan.playable).toBe(true);

    // 怪兽 8 号: morning E05 missing resolved by afternoon E05 landing on sto_quark
    const kaiju = today.landed.find((x) => x.tmdbId === 207468)!;
    expect(kaiju).toBeDefined();
    expect(kaiju.addedRanges).toEqual(["E05"]);
    expect(kaiju.missingRanges).toEqual([]);
    expect(kaiju.agentLines).toEqual([]);
    expect(kaiju.driveLabels).toEqual(["夸克"]);

    // 流人: no_coverage preserves agent's exact lines without overwriting with generic boilerplate or spamming "115隔离测试"
    const slowHorses = today.attention.find((x) => x.tmdbId === 113988)!;
    expect(slowHorses).toBeDefined();
    expect(slowHorses.kind).toBe("no_coverage");
    expect(slowHorses.missingRanges).toEqual(["E04"]);
    expect(slowHorses.agentLines).toEqual(["已播至 E04，当前缺 E04；暂无可用分享源"]);
    expect(slowHorses.summary).toBe("已播至 E04，当前缺 E04；暂无可用分享源");
    expect(slowHorses.summary).not.toContain("115隔离测试");
    expect(slowHorses.selectionPreference).toBe("4K HDR 双语字幕");
  });

  it("normalizes and deduplicates fallback report labels without exposing storage nicknames", () => {
    const days = buildFeedTimelineDays({
      trackedStates: [],
      notifications: [{
        id: "n_legacy",
        workflowRunId: "run_legacy",
        kind: "tracking_completed",
        title: "流人 第 4 季",
        body: "全季已收齐",
        createdAt: "2026-12-03T01:00:00Z",
        report: {
          titleName: "流人",
          seasonLabel: "第 4 季",
          status: "complete",
          lines: [],
          driveLabels: ["115 网盘", "夸克网盘", "UC网盘", "光鸭云盘", "天翼云盘", "123网盘", "夸克", "115隔离测试", "私人网盘"],
          newlyObtained: [],
          realMissing: [],
        },
      }],
      nowMs: Date.parse("2026-12-03T10:00:00Z"),
    });

    expect(days.find((d) => d.isToday)?.landed[0]?.driveLabels).toEqual([
      "115", "夸克", "UC", "光鸭", "天翼", "123",
    ]);
  });

  it("uses only clean airing runs as fallback when there is no stronger landing signal", () => {
    const airing: NotificationEvent = {
      id: "n_airing",
      workflowRunId: "run_airing",
      kind: "episodes_restored",
      title: "流人 第 4 季",
      body: "已跟至最新",
      createdAt: "2026-12-03T01:00:00Z",
      connectedStorageId: "sto_guangya",
      report: {
        titleName: "流人",
        seasonLabel: "第 4 季",
        status: "airing",
        lines: [],
        newlyObtained: [],
        realMissing: [],
      },
    };
    const days = buildFeedTimelineDays({
      trackedStates: [],
      notifications: [airing, {
        ...airing,
        id: "n_failed",
        workflowRunId: "run_failed",
        kind: "transfer_failed",
        connectedStorageId: "sto_123",
      }],
      driveBrandById: new Map([["sto_guangya", "光鸭"], ["sto_123", "123"]]),
      nowMs: Date.parse("2026-12-03T10:00:00Z"),
    });

    expect(days.find((d) => d.isToday)?.landed[0]?.driveLabels).toEqual(["光鸭"]);
  });

  it("prefers reported destination brands over run primary storage and keeps partial series_initialized destinations without fileCount", () => {
    const nowMs = Date.parse("2026-12-03T10:00:00Z");
    const days = buildFeedTimelineDays({
      trackedStates: [],
      notifications: [
        {
          id: "n_cross_dest",
          workflowRunId: "run_cross_dest",
          kind: "episodes_restored",
          title: "怪奇物语 第 5 季",
          body: "跨盘入库",
          createdAt: "2026-12-03T05:00:00Z",
          connectedStorageId: "sto_115",
          report: {
            titleName: "怪奇物语",
            seasonLabel: "第 5 季",
            status: "complete",
            lines: [],
            driveLabels: ["夸克网盘"],
            newlyObtained: ["E08"],
            realMissing: [],
          },
        },
        {
          id: "n_partial_series_init",
          workflowRunId: "run_partial_series_init",
          kind: "series_initialized",
          title: "瑞克和莫蒂",
          body: "部分入库",
          createdAt: "2026-12-03T04:00:00Z",
          connectedStorageId: "sto_123",
          report: {
            titleName: "瑞克和莫蒂",
            seasonLabel: null,
            status: "partial",
            lines: ["第 1 季已完整获取"],
            driveLabels: ["天翼云盘"],
            newlyObtained: [],
            realMissing: ["S02E03"],
          },
        },
        {
          id: "n_second_series_drive",
          workflowRunId: "run_second_series_drive",
          kind: "series_initialized",
          title: "瑞克和莫蒂",
          body: "补齐入库",
          createdAt: "2026-12-03T06:00:00Z",
          connectedStorageId: "sto_uc",
          report: {
            titleName: "瑞克和莫蒂",
            seasonLabel: null,
            status: "complete",
            lines: ["全 2 季已完整获取"],
            fileCount: 20,
            newlyObtained: [],
            realMissing: [],
          },
        },
      ],
      driveBrandById: new Map([
        ["sto_115", "115"],
        ["sto_123", "123"],
        ["sto_uc", "UC"],
      ]),
      nowMs,
    });

    const today = days.find((d) => d.isToday)!;
    const stranger = today.landed.find((it) => it.title === "怪奇物语")!;
    expect(stranger.driveLabels).toEqual(["夸克"]);

    const rick = today.landed.find((it) => it.title === "瑞克和莫蒂")!;
    expect(rick.driveLabels).toEqual(["UC", "天翼"]);
  });

  it("never truncates >3 episode ranges in addedRanges or missingRanges", () => {
    const nowMs = Date.parse("2026-12-03T10:00:00Z");
    const notifications: NotificationEvent[] = [
      {
        id: "n_many_ranges",
        workflowRunId: "run_many",
        kind: "tracking_initialized",
        title: "名侦探柯南 第 1 季",
        body: "多段入库",
        createdAt: "2026-12-03T04:00:00Z",
        report: {
          titleName: "名侦探柯南",
          seasonLabel: "第 1 季",
          status: "partial",
          lines: ["部分早期集数网盘分享已失效"],
          // 8 non-contiguous added ranges + 5 non-contiguous missing ranges
          newlyObtained: ["E01", "E02", "E05", "E08", "E11", "E14", "E17", "E20", "E23"],
          realMissing: ["E03", "E06", "E09", "E12", "E15"],
          tmdbId: 30984,
          mediaType: "anime",
        },
      },
    ];

    const days = buildFeedTimelineDays({
      trackedStates: [],
      notifications,
      nowMs,
    });

    const today = days.find((d) => d.isToday)!;
    const item = today.landed[0]!;
    expect(item.addedRanges).toEqual([
      "E01–E02",
      "E05",
      "E08",
      "E11",
      "E14",
      "E17",
      "E20",
      "E23",
    ]);
    expect(item.addedRanges).toHaveLength(8);
    expect(item.missingRanges).toEqual(["E03", "E06", "E09", "E12", "E15"]);
    expect(item.missingRanges).toHaveLength(5);
  });

  it("populates Today and +1..+3 upcoming scheduled items from tmdb_enrichment_cache when EpisodeState.airDate is null", () => {
    // 2026-12-03 in Asia/Shanghai
    const nowMs = Date.parse("2026-12-03T04:00:00Z");
    const trackedStates: TrackedSeasonState[] = [
      makeSeriesState({
        tmdbId: 240411,
        title: "胆大党",
        type: "anime",
        seasonNumber: 1,
        episodes: [
          // Production truth: EpisodeState.airDate is null!
          { code: "S01E09", airDate: null, obtained: true },
          { code: "S01E10", airDate: null, obtained: false },
          { code: "S01E11", airDate: null, obtained: false },
        ],
      }),
    ];

    const enrichmentRecords: TmdbEnrichmentRecord[] = [
      {
        tmdbKind: "tv",
        tmdbId: 240411,
        seasonNumber: 1,
        fetchedAt: "2026-12-03T01:00:00Z",
        seasonData: {
          seasonNumber: 1,
          name: "第 1 季",
          overview: "",
          airDate: "2026-10-04",
          posterPath: "/ddd_s1.jpg",
          episodes: [
            {
              episodeNumber: 9,
              name: "今日已播集",
              overview: "",
              airDate: "2026-12-03", // Today (offset 0)
              runtimeMinutes: 24,
              stillPath: null,
              voteAverage: 8.5,
            },
            {
              episodeNumber: 10,
              name: "你见过牛顿的苹果吗",
              overview: "",
              airDate: "2026-12-04", // Tomorrow (offset +1)
              runtimeMinutes: 24,
              stillPath: null,
              voteAverage: null,
            },
            {
              episodeNumber: 11,
              name: "第 11 集", // Generic placeholder -> filtered out cleanly!
              overview: "",
              airDate: "2026-12-06", // +3 days
              runtimeMinutes: 24,
              stillPath: null,
              voteAverage: null,
            },
          ],
        },
      },
    ];

    const episodeAirDateLookup = buildEpisodeAirDateLookup(enrichmentRecords);
    const days = buildFeedTimelineDays({
      trackedStates,
      notifications: [],
      episodeAirDateLookup,
      nowMs,
    });

    const today = days.find((d) => d.offset === 0)!;
    expect(today.scheduled).toHaveLength(1);
    expect(today.scheduled[0]).toMatchObject({
      tmdbId: 240411,
      mediaType: "anime",
      title: "胆大党",
      label: "已入库 S01E09 · 今日已播集",
      obtained: true,
      playable: true,
    });

    const plusOne = days.find((d) => d.offset === 1)!;
    expect(plusOne.dateIso).toBe("2026-12-04");
    expect(plusOne.badgeCount).toBe(1);
    expect(plusOne.scheduled[0]).toMatchObject({
      tmdbId: 240411,
      title: "胆大党",
      label: "更新 S01E10 · 你见过牛顿的苹果吗",
      obtained: false,
    });

    const plusThree = days.find((d) => d.offset === 3)!;
    expect(plusThree.dateIso).toBe("2026-12-06");
    expect(plusThree.badgeCount).toBe(1);
    expect(plusThree.scheduled[0]?.label).toBe("更新 S01E11");
  });

  it("getFeedPageData keeps the unified pool, maps storage providers to brands, and warms up to 8 uncached active seasons", async () => {
    const repo = new InMemoryWorkflowRepository();
    const tomorrowIso = shanghaiDateIso(Date.now(), 1).dateIso;
    await repo.upsertConnectedStorage({
      id: "sto_uc",
      accountId: "acct_1",
      provider: "uc",
      providerUid: "test_uc",
      label: "我的追剧盘",
      payload: {},
      createdAt: new Date().toISOString(),
    });

    // Seed cached TMDB season enrichment for show #1001 so tomorrow's episode populates immediately
    await repo.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: 1001,
      seasonNumber: 1,
      fetchedAt: new Date().toISOString(),
      seasonData: {
        seasonNumber: 1,
        name: "第 1 季",
        overview: "",
        airDate: tomorrowIso,
        posterPath: "/s1.jpg",
        episodes: [
          {
            episodeNumber: 4,
            name: "暗潮涌动",
            overview: "",
            airDate: tomorrowIso,
            runtimeMinutes: 48,
            stillPath: null,
            voteAverage: 8.4,
          },
        ],
      },
    });

    // 1 cached active show (#1001) + 10 uncached active shows (#2001..#2010) -> warm capped at 8!
    const rawTrackedStates: TrackedSeasonState[] = [
      makeSeriesState({
        tmdbId: 1001,
        title: "流人",
        seasonNumber: 1,
        status: "active",
        episodes: [{ code: "S01E04", airDate: null, obtained: false }],
      }),
      ...Array.from({ length: 10 }, (_, i) =>
        makeSeriesState({
          tmdbId: 2001 + i,
          title: `追更剧 ${i + 1}`,
          seasonNumber: 1,
          status: "active",
          episodes: [{ code: "S01E02", airDate: null, obtained: false }],
        }),
      ),
    ];

    const listNotifsSpy = vi.spyOn(repo, "listNotifications").mockResolvedValue([{
      id: "n_uc",
      workflowRunId: "run_uc",
      kind: "movie_acquired",
      title: "降临",
      body: "已入库",
      createdAt: new Date().toISOString(),
      connectedStorageId: "sto_uc",
      report: {
        titleName: "降临",
        mediaType: "movie",
        seasonLabel: null,
        status: "acquired",
        lines: [],
        driveLabels: ["我的追剧盘"],
        newlyObtained: [],
        realMissing: [],
      },
    }]);
    const listEnrichSpy = vi.spyOn(repo, "listTmdbEnrichments");
    const getRepoSpy = vi.spyOn(workflowRuntimeMod, "getWorkflowRepository").mockReturnValue(repo);
    const getAccountSpy = vi
      .spyOn(workflowRuntimeMod, "getCurrentAccountId")
      .mockResolvedValue("acct_1");
    const warmSpy = vi
      .spyOn(workflowRuntimeMod, "ensureVirtualEmbyTmdbEnrichment")
      .mockResolvedValue();
    const libSpy = vi.spyOn(cinemaLibraryMod, "getCinemaLibraryData").mockResolvedValue({
      continueWatching: [],
      posterEntries: [],
      inProgress: [],
      libraryCount: 11,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: await repo.listConnectedStorages("acct_1"),
      rawNotifications: [],
      rawTrackedStates,
    });

    try {
      const pageData = await getFeedPageData();

      expect(libSpy).toHaveBeenCalledWith(undefined, false);
      expect(listNotifsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct_1",
          connectedStorageId: null,
        }),
      );
      expect(listEnrichSpy).toHaveBeenCalledTimes(1);
      expect(warmSpy).toHaveBeenCalledTimes(1);
      const warmedTargets = warmSpy.mock.calls[0]?.[0] ?? [];
      expect(warmedTargets).toHaveLength(8);
      expect(warmedTargets.every((t) => t.tmdbId >= 2001)).toBe(true);

      expect(pageData.storageId).toBeUndefined();
      expect(pageData.timelineDays.find((d) => d.isToday)?.landed[0]?.driveLabels).toEqual(["UC"]);
      const tomorrowDay = pageData.timelineDays.find((d) => d.offset === 1)!;
      expect(tomorrowDay.scheduled).toHaveLength(1);
      expect(tomorrowDay.scheduled[0]?.label).toBe("更新 S01E04 · 暗潮涌动");
    } finally {
      getRepoSpy.mockRestore();
      getAccountSpy.mockRestore();
      warmSpy.mockRestore();
      libSpy.mockRestore();
    }
  });

  it("getFeedPageData SSR prunes watched, substantively resumed, dismissed, and ungrounded cached units without burning LLM, and falls back to lazy load when preferences change", async () => {
    const { PLAYBACK_TICKS_PER_SECOND } = await import("@media-track/workflow");
    const { editWorkspaceFromUser, loadCueWorkspacePrefix } = await import("../cue/cue-workspace");
    const {
      CUE_FEED_DISMISSED_SETTING_KEY,
      CUE_FEED_EDITION_SETTING_KEY,
      computeCueEditionPreferenceFingerprint,
      computeCueEditionStateFingerprint,
      toShanghaiIssueDate,
    } = await import("./edition");

    const repo = new InMemoryWorkflowRepository();
    const seedState: TrackedSeasonState = {
      accountId: "acct_1",
      connectedStorageId: null,
      title: {
        id: "tmdb_movie_693134",
        tmdbId: 693134,
        type: "movie",
        title: "沙丘 2",
        originalTitle: "Dune: Part Two",
        year: 2024,
        aliases: [],
        posterPath: "/d2.jpg",
      },
      season: {
        id: "tmdb_movie_693134_s1",
        mediaTitleId: "tmdb_movie_693134",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "high",
        storageDirectoryId: "dir_1",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_movie_693134_s1",
          episodeCode: "MOVIE",
          airDate: "2024-03-01",
          title: "沙丘 2",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: ["f1"],
        },
      ],
    };

    const wsInitial = await loadCueWorkspacePrefix(repo, "acct_1");
    const todayIssueDate = toShanghaiIssueDate();
    const prefFpInitial = computeCueEditionPreferenceFingerprint({ workspaceFiles: wsInitial });
    const stateFpInitial = computeCueEditionStateFingerprint({
      trackedStates: [seedState],
      workspaceFiles: wsInitial,
    });

    await repo.setAccountSetting(
      "acct_1",
      CUE_FEED_DISMISSED_SETTING_KEY,
      JSON.stringify(["movie:335984"]),
    );
    await repo.setAccountSetting(
      "acct_1",
      CUE_FEED_EDITION_SETTING_KEY,
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        issueDate: todayIssueDate,
        source: "llm",
        stateFingerprint: stateFpInitial,
        preferenceFingerprint: prefFpInitial,
        units: [
          {
            tmdbId: 792307,
            mediaType: "movie",
            title: "可怜的东西",
            year: 2023,
            posterPath: "/pt.jpg",
            anchorLabel: "片库现片 · 尚未观看",
            reason: "仅测试秒开 5 秒，仍应保留。",
            evidence: { kind: "library_unplayed" },
          },
          {
            tmdbId: 329865,
            mediaType: "movie",
            title: "降临",
            year: 2016,
            posterPath: "/arr.jpg",
            anchorLabel: "关联自《沙丘 2》",
            reason: "已看 45 秒形成实质续看进度，应撤下。",
            evidence: { kind: "seed", seedTmdbId: 693134, seedMediaType: "movie" },
          },
          {
            tmdbId: 335984,
            mediaType: "movie",
            title: "银翼杀手 2049",
            year: 2017,
            posterPath: "/br.jpg",
            anchorLabel: "口碑精选",
            reason: "已点不感兴趣，应撤下。",
            evidence: { kind: "discover" },
          },
          {
            tmdbId: 155,
            mediaType: "movie",
            title: "黑暗骑士",
            year: 2008,
            posterPath: "/dk.jpg",
            anchorLabel: "关联自《编造的不存在片》",
            reason: "旧缓存无真实依据关联卡，应撤下。",
          },
        ],
      }),
    );

    const getRepoSpy = vi.spyOn(workflowRuntimeMod, "getWorkflowRepository").mockReturnValue(repo);
    const getAccountSpy = vi
      .spyOn(workflowRuntimeMod, "getCurrentAccountId")
      .mockResolvedValue("acct_1");
    const warmSpy = vi
      .spyOn(workflowRuntimeMod, "ensureVirtualEmbyTmdbEnrichment")
      .mockResolvedValue();
    const libSpy = vi.spyOn(cinemaLibraryMod, "getCinemaLibraryData").mockResolvedValue({
      continueWatching: [],
      posterEntries: [
        {
          tmdbId: 792307,
          type: "movie",
          title: "可怜的东西",
          year: 2023,
          posterPath: "/pt.jpg",
          backdropPath: null,
          overview: "现片",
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
      libraryCount: 2,
      hasSpaceAttention: false,
      rawProgressRows: [
        // 5s brief probe on 792307 -> NOT substantive, stays in edition!
        {
          accountId: "acct_1",
          tmdbId: 792307,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 5 * PLAYBACK_TICKS_PER_SECOND,
          durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
          played: false,
          playCount: 0,
          lastPlayedAt: new Date().toISOString(),
        },
        // 45s substantive resume on 329865 -> withdrawn on SSR!
        {
          accountId: "acct_1",
          tmdbId: 329865,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 45 * PLAYBACK_TICKS_PER_SECOND,
          durationTicks: 7200 * PLAYBACK_TICKS_PER_SECOND,
          played: false,
          playCount: 0,
          lastPlayedAt: new Date().toISOString(),
        },
      ],
      rawStorages: [],
      rawNotifications: [],
      rawTrackedStates: [seedState],
    });

    try {
      const ssr1 = await getFeedPageData();
      expect(ssr1.editionNeedsLazyLoad).toBe(false);
      expect(ssr1.edition?.units.map((u) => u.tmdbId)).toEqual([792307]);

      // A still-valid cached edition never surfaces while 自动选片推荐 is off.
      await repo.setAccountSetting("acct_1", "cue_auto_recommendations", "0");
      const ssrOff = await getFeedPageData();
      expect(ssrOff).toMatchObject({ edition: null, editionNeedsLazyLoad: false, autoRecommendationsEnabled: false });
      await repo.setAccountSetting("acct_1", "cue_auto_recommendations", "1");
      const ssrOn = await getFeedPageData();
      expect(ssrOn.edition?.units.map((u) => u.tmdbId)).toEqual([792307]);

      // Edit topic memory (memories/taste-profile.md) without changing issueDate -> SSR withdraws stale cached edition and triggers lazy load!
      await editWorkspaceFromUser(repo, "acct_1", {
        path: "memories/taste-profile.md",
        op: "write",
        content: "# 观影口味\n- 近期偏爱轻松公路喜剧",
      });

      const ssr2 = await getFeedPageData();
      expect(ssr2.edition).toBeNull();
      expect(ssr2.editionNeedsLazyLoad).toBe(true);
      expect(ssr2.autoRecommendationsEnabled).toBe(true);

      // 自动选片推荐 off (here or synced from another seat): no cached picks, no lazy request,
      // while the timeline and the user's own data stay.
      await repo.setAccountSetting("acct_1", "cue_auto_recommendations", "0");
      const ssr3 = await getFeedPageData();
      expect(ssr3.autoRecommendationsEnabled).toBe(false);
      expect(ssr3.edition).toBeNull();
      expect(ssr3.editionNeedsLazyLoad).toBe(false);
      expect(ssr3.timelineDays.length).toBe(ssr2.timelineDays.length);
      expect(ssr3.editionRevision).not.toBe(ssr2.editionRevision);
    } finally {
      getRepoSpy.mockRestore();
      getAccountSpy.mockRestore();
      warmSpy.mockRestore();
      libSpy.mockRestore();
    }
  });

  it("masks standalone 115 providerUid and physical storage id in frozenDrives (R3.11)", async () => {
    const { settingsDriveId } = await import("../settings-drive");
    const { maskProviderUid } = await import("../mask-provider-uid");
    const repo = new InMemoryWorkflowRepository();
    const uid = "9988776655443322";
    const rawId = `pan115_${uid}`;
    await repo.upsertConnectedStorage({
      id: rawId,
      accountId: "acct_1",
      provider: "pan115",
      providerUid: uid,
      label: `115 主力 ${uid}`,
      payload: {},
      createdAt: new Date().toISOString(),
    });
    await repo.setConnectedStorageStatus(rawId, "frozen", "expired", new Date().toISOString());
    const getRepoSpy = vi.spyOn(workflowRuntimeMod, "getWorkflowRepository").mockReturnValue(repo);
    const getAccountSpy = vi.spyOn(workflowRuntimeMod, "getCurrentAccountId").mockResolvedValue("acct_1");
    const libSpy = vi.spyOn(cinemaLibraryMod, "getCinemaLibraryData").mockResolvedValue({
      continueWatching: [],
      posterEntries: [],
      inProgress: [],
      libraryCount: 0,
      hasSpaceAttention: false,
      rawProgressRows: [],
      rawStorages: await repo.listConnectedStorages("acct_1"),
      rawNotifications: [],
      rawTrackedStates: [],
    });

    try {
      const pageData = await getFeedPageData();
      const expectedRef = settingsDriveId(rawId, uid);
      expect(expectedRef).toMatch(/^ref_/);
      expect(pageData.frozenDrives).toEqual([
        { id: expectedRef, label: maskProviderUid(uid) },
      ]);
      const serialized = JSON.stringify(pageData);
      expect(serialized).not.toContain(uid);
      expect(serialized).not.toContain(rawId);
    } finally {
      getRepoSpy.mockRestore();
      getAccountSpy.mockRestore();
      libSpy.mockRestore();
    }
  });
});
