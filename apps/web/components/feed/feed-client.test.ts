import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FeedPageData, FeedTimelineDay } from "../../lib/feed/feed-server-data";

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
vi.mock("../support-author-link", () => ({
  SupportAuthorLink: () => createElement("span", null, "请作者喝杯咖啡"),
}));
vi.mock("../cue/cue-companion-inspector", () => ({
  BrainDocEditorModal: () => null,
}));
vi.mock("../cue/cue-chat-client", () => ({
  CueMessageBubble: () => null,
}));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: [],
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

function makeDays(): FeedTimelineDay[] {
  const days: FeedTimelineDay[] = [];
  for (let offset = -7; offset <= 3; offset += 1) {
    const dayNum = 15 + offset;
    const isToday = offset === 0;
    const landed = isToday
      ? [
          {
            key: "today:tv:95396",
            tmdbId: 95396,
            mediaType: "tv" as const,
            title: "人生切割术",
            seasonLabel: "第 2 季",
            year: 2025,
            posterPath: "/sev.jpg",
            summary: "新增 E05–E06 · 已跟至最新",
            addedEpisodeBadge: "E05–E06",
            driveLabels: ["115"],
            sizeLabel: "6.4 GB",
            playable: true,
            createdAt: "2026-12-02T08:00:00Z",
          },
        ]
      : [];
    const attention = isToday
      ? [
          {
            key: "today:tv:88001",
            notificationId: "n_1",
            workflowRunId: "run_fail_1",
            tmdbId: 88001,
            mediaType: "tv" as const,
            title: "迷雾追凶",
            seasonLabel: "第 1 季",
            posterPath: null,
            summary: "缺 E03 暂未出源",
            missingBadge: "缺 E03",
            kind: "partial" as const,
            retriableRunId: "run_fail_1",
            createdAt: "2026-12-02T07:00:00Z",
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
              label: "更新 S02E07",
              obtained: false,
              playable: true,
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
    });
  }
  return days;
}

describe("CinemaShell nav reorder + FeedClient + FeedSideChat", () => {
  it("renders CinemaShell with 片库 · 动态 · 影伴 · 设置 order, attention dot on 影伴 (/cue), single unified footer, and zero /spaces or /notifications links", () => {
    const html = renderToStaticMarkup(
      createElement(CinemaShell, {
        active: "feed",
        storageId: "sto_main",
        libraryCount: 42,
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

    expect(html).toContain('href="/feed?w=sto_main"');
    expect(html).toContain('href="/cue?w=sto_main"');
    expect(html).toContain("m2-nav-dot");
    expect(html).toContain("请作者喝杯咖啡");
    expect(html).toContain("主题切换");
    expect(html).not.toContain("/spaces");
    expect(html).not.toContain("/notifications");
    expect(html).not.toContain("/muse");
  });

  it("renders 11-day timeline (badges ONLY when badgeCount > 0), borderless 本期为你挑的, and 活体片单 3-state + 一键收齐 without banned slop", () => {
    const data: FeedPageData = {
      storageId: "sto_main",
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
        id: "proactive",
        filename: "PROACTIVE.md",
        title: "主动提醒与边界",
        shortTitle: "边界",
        subtitle: "",
        aboutThisFile: "",
        content: "# 主动提醒与边界",
        updatedAt: null,
        isCustomized: false,
      },
      userDoc: {
        id: "user",
        filename: "USER.md",
        title: "我的观影画像",
        shortTitle: "画像",
        subtitle: "",
        aboutThisFile: "",
        content: "# 我的观影画像",
        updatedAt: null,
        isCustomized: false,
      },
      isDemo: false,
    };

    const html = renderToStaticMarkup(
      createElement(CinemaOverlayProvider, null, createElement(FeedClient, { initialData: data })),
    );

    // Section A: Today's war-report + retry + side-chat trigger
    expect(html).toContain("追更与入库");
    expect(html).toContain("人生切割术");
    expect(html).toContain("新增 E05–E06");
    expect(html).toContain("迷雾追凶");
    expect(html).toContain("让影伴换源");
    expect(html).toContain("重试");

    // Section B: 本期为你挑的 + 活体片单
    expect(html).toContain("本期为你挑的");
    expect(html).toContain("换一期");
    expect(html).toContain("编辑策展偏好");
    expect(html).toContain("降临");
    expect(html).toContain("聊聊这部");
    expect(html).toContain("活体片单");
    expect(html).toContain("新片单");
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
            seedContext: "作品：《降临》",
            starterPrompts: ["不剧透聊聊看点"],
          },
          storageId: "sto_main",
          isDemo: false,
          onClose: () => undefined,
        }),
      ),
    );

    expect(html).toContain("临时侧聊 · 不记入主对话");
    expect(html).toContain("降临");
    expect(html).toContain("不剧透聊聊看点");
  });
});
