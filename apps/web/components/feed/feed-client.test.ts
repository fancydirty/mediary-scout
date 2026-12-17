import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FeedPageData, FeedTimelineDay } from "../../lib/feed/feed-server-data";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

vi.mock("next/link", () => ({
  default: ({ children, ...props }: Record<string, unknown>) =>
    createElement("a", props, children as never),
}));

vi.mock("../../app/actions", () => ({
  requestSeriesAction: vi.fn(),
  requestTrackingAction: vi.fn(),
}));

vi.mock("../activity-island", () => ({
  ActivityIsland: () => null,
}));
vi.mock("../dual-search-modal", () => ({
  DualSearchModal: () => null,
}));
vi.mock("../media-detail-sheet", () => ({
  MediaDetailSheet: () => null,
}));
vi.mock("../theme-switcher", () => ({
  ThemeSwitcher: () => createElement("span", null, "主题切换"),
}));
const side = vi.hoisted(() => ({ messages: [] as { id: string; role: "assistant" }[] }));
vi.mock("../cue/cue-chat-client", () => ({
  CueMessageBubble: ({ canConfigureSources }: { canConfigureSources?: boolean }) =>
    canConfigureSources ? createElement("span", null, "检查片源") : null,
}));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: side.messages,
    setMessages: vi.fn(),
    sendMessage: vi.fn(),
    addToolApprovalResponse: vi.fn(),
    addToolOutput: vi.fn(),
    stop: vi.fn(),
    regenerate: vi.fn(),
    clearError: vi.fn(),
    status: "ready",
    error: undefined,
  }),
}));

import { CinemaOverlayProvider } from "../cinema-overlay-context";
import { CinemaShell } from "../cinema-shell";
import { FeedClient } from "./feed-client";
import { FeedSideChat } from "./feed-side-chat";
import { TrackingTimeline } from "./tracking-timeline";

function makeDays(): FeedTimelineDay[] {
  const days: FeedTimelineDay[] = [];
  for (let offset = -7; offset <= 3; offset += 1) {
    const dayNum = 15 + offset;
    const isToday = offset === 0;
    const landed = isToday
      ? [
          // Airing landed row: 7 ranges -> 6 inline + "+1 段" toggle, followed by status, brands and size.
          {
            key: "today:tv:95396",
            tmdbId: 95396,
            mediaType: "tv" as const,
            title: "人生切割术",
            seasonLabel: "第 2 季",
            year: 2025,
            posterPath: "/sev.jpg",
            summary: "新增 E01–E02 · E04 · E06 · E08 · E10 · E12 · E14 · 已跟至最新",
            statusNote: "已跟至最新",
            addedEpisodeBadge: "E01–E02 · E04 · E06 · E08 · E10 · E12 · E14",
            addedRanges: ["E01–E02", "E04", "E06", "E08", "E10", "E12", "E14"],
            missingRanges: [],
            agentLines: [],
            driveLabels: ["115", "夸克"],
            sizeLabel: "约 1.8 GB",
            playable: true,
            createdAt: "2026-12-02T08:00:00Z",
          },
          // Partial landed row: both sets of pills, brand and size, agent explanation and actions.
          {
            key: "today:anime:240411",
            tmdbId: 240411,
            mediaType: "anime" as const,
            title: "胆大党",
            seasonLabel: "第 1 季",
            year: 2024,
            posterPath: "/ddd.jpg",
            summary: "新增 E01–E08 · 仍缺 E09",
            statusNote: null,
            addedEpisodeBadge: "E01–E08",
            addedRanges: ["E01–E08"],
            missingRanges: ["E09"],
            agentLines: ["仅夸克有源但空间已满"],
            selectionPreference: "优先 1080p 简繁内封字幕",
            driveLabels: ["夸克"],
            sizeLabel: "约 1.4 GB",
            playable: true,
            createdAt: "2026-12-02T07:30:00Z",
          },
          {
            key: "today:movie:603",
            tmdbId: 603,
            mediaType: "movie" as const,
            title: "黑客帝国",
            seasonLabel: null,
            year: 1999,
            posterPath: "/matrix.jpg",
            summary: "已入库",
            addedEpisodeBadge: null,
            addedRanges: [],
            missingRanges: [],
            agentLines: [],
            driveLabels: ["光鸭"],
            sizeLabel: "约 12.4 GB",
            playable: true,
            createdAt: "2026-12-02T07:15:00Z",
          },
        ]
      : [];
    const attention = isToday
      ? [
          {
            key: "today:tv:88001",
            notificationId: "n_1",
            workflowRunId: "run_no_coverage_1",
            tmdbId: 88001,
            mediaType: "tv" as const,
            title: "迷雾追凶",
            seasonLabel: "第 1 季",
            posterPath: null,
            summary: "暂未找到可用资源 · 将持续尝试",
            missingBadge: "仍缺 E09",
            missingRanges: ["E09"],
            agentLines: ["暂未找到可用资源", "将持续尝试"],
            selectionPreference: "4K HDR 双语字幕",
            kind: "no_coverage" as const,
            createdAt: "2026-12-02T07:00:00Z",
          },
          {
            key: "today:movie:88002",
            notificationId: "n_2",
            workflowRunId: "run_fail_1",
            tmdbId: 88002,
            mediaType: "movie" as const,
            title: "失败待重试",
            seasonLabel: null,
            posterPath: null,
            summary: "获取失败，连接暂时中断",
            missingBadge: null,
            missingRanges: [],
            agentLines: [],
            kind: "failed" as const,
            retriableRunId: "run_fail_1",
            createdAt: "2026-12-02T06:55:00Z",
          },
        ]
      : [];
    const scheduled =
      offset === 2
        ? [
            {
              key: "plus2:tv:95396",
              tmdbId: 95396,
              mediaType: "tv" as const,
              title: "人生切割术",
              posterPath: "/sev.jpg",
              label: "更新 S02E15 · 冷港",
              obtained: false,
              playable: true,
            },
          ]
        : [];
    const routineChecked = isToday
      ? [
          {
            key: "today:routine:anime:209867|s1",
            tmdbId: 209867,
            mediaType: "anime" as const,
            title: "葬送的芙莉莲",
            seasonLabel: "第 1 季",
            line: "已收齐 9/9 集",
          },
          {
            key: "today:routine:tv:136315|s1",
            tmdbId: 136315,
            mediaType: "tv" as const,
            title: "熊家餐馆",
            seasonLabel: "第 3 季",
            line: "已获取至最新第 10 集 · 后续更新自动追踪",
          },
        ]
      : [];
    days.push({
      dateIso: `2026-12-${String(dayNum).padStart(2, "0")}`,
      offset,
      dayNumber: dayNum,
      weekdayLabel: isToday ? "今天" : "周三",
      relativeSubtitle: offset === -1 ? "昨天" : offset === 1 ? "明天" : null,
      isToday,
      isFuture: offset > 0,
      badgeCount: landed.length + attention.length + scheduled.length,
      landed,
      attention,
      scheduled,
      routineChecked,
      routineTimeLabel: isToday ? "06:00" : null,
    });
  }
  return days;
}

describe("CinemaShell nav reorder + FeedClient + TrackingTimeline + FeedSideChat", () => {
  it("renders CinemaShell with 片库 · 动态 · 影伴 · 设置 order, clean ?w=-free links, attention dot on 动态 (/feed), and search access", () => {
    const html = renderToStaticMarkup(
      createElement(CinemaShell, {
        active: "feed",
        hasSpaceAttention: true,
        children: createElement("div", null, "feed-body"),
      }),
    );

    const idxLib = html.indexOf(">片库<");
    const idxFeed = html.indexOf(">动态<");
    const idxCue = html.indexOf(">影伴<");
    const idxSettings = html.indexOf(">设置<");
    expect(idxLib).toBeGreaterThan(-1);
    expect(idxFeed).toBeGreaterThan(idxLib);
    expect(idxCue).toBeGreaterThan(idxFeed);
    expect(idxSettings).toBeGreaterThan(idxCue);

    expect(html).toContain('href="/feed"');
    expect(html).toContain('href="/cue"');
    expect(html).not.toContain("?w=");
    const navLinks = html.match(/<a\b[^>]*href="\/(?:feed|cue)"[^>]*>[\s\S]*?<\/a>/g) ?? [];
    expect(navLinks).toHaveLength(4);
    for (const link of navLinks) expect(link.includes("m2-nav-dot")).toBe(link.includes('href="/feed"'));
    expect(html).toContain("搜片名");
    expect(html).not.toContain("m2-footer");
    expect(html).not.toContain("/spaces");
    expect(html).not.toContain("/notifications");
    expect(html).not.toContain("/muse");
  });

  it("renders timeline outcomes with short drive brands and no repeated selection preference disclosures", () => {
    const data: FeedPageData = {
      libraryCount: 12,
      hasSpaceAttention: false,
      timelineDays: makeDays(),
      edition: {
        generatedAt: "2026-12-02T09:00:00Z",
        stateFingerprint: "fp_1",
        units: [
          {
            tmdbId: 329865,
            mediaType: "movie",
            title: "降临",
            year: 2016,
            posterPath: "/arrival.jpg",
            voteAverage: 7.9,
            anchorLabel: "关联自《沙丘 2》",
            reason: "克制冷峻的语言学科幻佳作，适合深夜安静观看。",
            liveStatus: "unowned",
          },
        ],
      },
      editionNeedsLazyLoad: false,
      collections: [
        {
          id: "col_1",
          slug: "col_scifi",
          title: "冷峻科幻夜",
          description: "硬核作者科幻补完计划",
          pinned: false,
          updatedAt: "2026-12-02T08:00:00Z",
          playableCount: 1,
          acquiringCount: 1,
          unownedCount: 2,
          totalCount: 4,
          items: [
            { tmdbId: 1, mediaType: "movie", title: "沙丘 2", year: 2024, posterPath: "/d2.jpg", liveStatus: "playable" },
            { tmdbId: 2, mediaType: "movie", title: "异形", year: 1979, posterPath: "/a.jpg", liveStatus: "acquiring" },
            { tmdbId: 3, mediaType: "movie", title: "银翼杀手", year: 1982, posterPath: "/b.jpg", liveStatus: "unowned" },
            { tmdbId: 4, mediaType: "movie", title: "湮灭", year: 2018, posterPath: "/c.jpg", liveStatus: "unowned" },
          ],
        },
      ],
      proactiveDoc: {
        content: "# 主动提醒与边界",
        isCustomized: false,
      },
      isDemo: false,
    };

    const html = renderToStaticMarkup(
      createElement(CinemaOverlayProvider, null, createElement(FeedClient, { initialData: data })),
    );

    const offline = renderToStaticMarkup(
      createElement(CinemaOverlayProvider, null, createElement(FeedClient, {
        initialData: { ...data, frozenDrives: [{ id: "one", label: "家庭网盘" }] },
      })),
    );
    expect(offline).toContain("家庭网盘已掉线");
    expect(offline).toContain('href="/settings?tab=drives#drive-one"');
    expect(html).not.toContain("重新绑定");
    // 1. >3 ranges not truncated at 3: 6 ranges rendered inline + "+1 段" toggle!
    expect(html).toContain("追更与入库");
    expect(html).toContain("人生切割术 · 第 2 季");
    expect(html).toContain("本次新增");
    expect(html).toContain(">E01–E02<");
    expect(html).toContain(">E04<");
    expect(html).toContain(">E06<");
    expect(html).toContain(">E08<");
    expect(html).toContain(">E10<");
    expect(html).toContain(">E12<");
    expect(html).toContain("+1 段");

    // 2. Landed metadata uses short brands for both pill rows and movie rows.
    expect(html).toContain("已跟至最新 · 115 / 夸克 · 约 1.8 GB");
    expect(html).toContain(">已入库</span>");
    expect(html).toContain(">· 光鸭 · 约 12.4 GB<");
    expect(html).not.toMatch(/115隔离测试|网盘|云盘|来自\s*(?:115|夸克|光鸭)/);

    // 3. Partial landed show keeps both sets of pills, brand/size, and the drive-full explanation.
    expect(html).toContain("胆大党 · 第 1 季");
    expect(html).toContain(">E01–E08<");
    expect(html).toContain("仍缺集");
    expect(html).toContain(">E09<");
    expect(html).toContain("仅夸克有源但空间已满");
    expect(html).not.toContain("让影伴补齐/换源");
    expect(html).toContain(">夸克 · 约 1.4 GB<");
    expect(html).not.toContain("选源要求");
    expect(html).not.toContain("优先 1080p 简繁内封字幕");

    // 4. No-coverage is status only; a genuinely failed run retains its retry action.
    const gapRow = html.split('data-created-at="2026-12-02T07:00:00Z"')[1]!.split('data-created-at=')[0]!;
    const failedRow = html.split('data-created-at="2026-12-02T06:55:00Z"')[1]!.split('06:00 例行巡检')[0]!;
    expect(gapRow).toContain("迷雾追凶 · 第 1 季");
    expect(gapRow).toContain("仍缺集");
    expect(gapRow).toContain("暂未找到可用资源</span><span>将持续尝试");
    expect(gapRow).not.toContain(">重试</button>");
    expect(failedRow).toContain("获取失败，连接暂时中断");
    expect(failedRow).toContain(">重试</button>");
    expect(html).not.toContain("4K HDR 双语字幕");
    expect(html).not.toContain("让影伴换源");

    // 5. Collapsible 例行巡检 bar doesn't inflate the count of 3 landed + 2 attention items.
    expect(html).toContain("06:00 例行巡检 · 其余 2 部追更剧已核查无新集");
    expect(html).toContain("葬送的芙莉莲 · 第 1 季");
    expect(html).toContain("已收齐 9/9 集");
    expect(html).toContain(">5<");
    expect(html).not.toContain(">7<");

    // Section B: 本期为你挑的 + 活体片单
    expect(html).toContain("本期为你挑的");
    expect(html).toContain("降临");
    expect(html).toContain("活体片单");
    expect(html).toContain("已就绪 1 / 4 部");
    expect(html).toContain("一键收齐未入库 2 部");

    // Hard bans strictly absent
    expect(html).not.toContain("本周热门");
    expect(html).not.toContain("片源巡检");
    expect(html).not.toContain("高清守候");
    expect(html).not.toContain("上映守候");
    expect(html).not.toContain("暂无排期更新");
    expect(html).not.toContain("/cue?ask=");
  });

  it.each([false, true])("confirms a quiet sweep without saying 'remaining' (scheduled rows: %s)", (hasScheduled) => {
    const routineOnlyDay: FeedTimelineDay = {
      dateIso: "2026-12-03",
      offset: 0,
      dayNumber: 3,
      weekdayLabel: "今天",
      relativeSubtitle: null,
      isToday: true,
      isFuture: false,
      badgeCount: hasScheduled ? 1 : 0,
      landed: [],
      attention: [],
      scheduled: hasScheduled ? [{ key: "premiere", tmdbId: 42, mediaType: "movie", title: "即将上映的电影",
        posterPath: null, label: "上映", obtained: false, playable: false }] : [],
      routineChecked: [
        {
          key: "2026-12-03:routine:anime:209867|s1",
          tmdbId: 209867,
          mediaType: "anime",
          title: "葬送的芙莉莲",
          seasonLabel: "第 1 季",
          line: "已收齐 9/9 集",
        },
      ],
      routineTimeLabel: hasScheduled ? null : "06:00",
    };

    const html = renderToStaticMarkup(
      createElement(
        CinemaOverlayProvider,
        null,
        createElement(TrackingTimeline, {
          days: [routineOnlyDay],
          isDemo: false,
        }),
      ),
    );

    expect(html).toContain(`>${hasScheduled ? "" : "06:00 "}定时巡检已完成 · 1 部追更剧核查时暂无新集<`);
    if (hasScheduled) expect(html).toContain("即将上映的电影");
    expect(html).not.toContain("其余");
    expect(html).toContain("葬送的芙莉莲 · 第 1 季");
    expect(html).toContain("已收齐 9/9 集");
    expect(html).not.toContain("这一天没有巡检入库记录");
  });

  it("renders isolated FeedSideChat with explicit ephemeral caption", () => {
    const html = renderToStaticMarkup(
      createElement(
        CinemaOverlayProvider,
        null,
        createElement(FeedSideChat, {
          topic: {
            sessionKey: "ed:movie:329865",
            title: "降临",
            subtitle: "关联自《沙丘 2》",
            mediaContext: { title: "降临", tmdbId: 329865, mediaType: "movie", year: 2016 },
            seedContext: "作品：《降临》",
            starterPrompts: ["不剧透聊聊看点"],
          },
          isDemo: false,
          onClose: () => undefined,
        }),
      ),
    );

    expect(html).toContain("仅在这里聊");
    expect(html).toContain("2016");
    expect(html).toContain("降临");
    expect(html).toContain("不剧透聊聊看点");
  });

  it("only offers source controls in side conversations when the host grants them", () => {
    side.messages = [{ id: "side-result", role: "assistant" }];
    try {
      for (const canConfigureSources of [true, false]) {
        const html = renderToStaticMarkup(createElement(CinemaOverlayProvider, null, createElement(FeedSideChat, {
          topic: { sessionKey: "side", title: "影展", mediaContext: { tmdbId: 42, title: "影展", mediaType: "movie" }, starterPrompts: [] },
          canConfigureSources, isDemo: false, onClose: () => undefined,
        })));
        expect(html.includes("检查片源")).toBe(canConfigureSources);
      }
    } finally { side.messages = []; }
  });
});
