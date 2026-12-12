import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CueHistoryResponse } from "../../app/api/cue/history/route";
import type { CueUIMessage, CueWorkspaceFileRecord } from "../../lib/cue/shared";
import type { CueCompanionInspectorProps } from "./cue-companion-inspector";
import { findAdjacentCueToolStepBlock } from "../../lib/cue/tool-step-blocks";

const inspectorSpy = vi.fn<(props: CueCompanionInspectorProps) => void>();
const sendMessage = vi.fn();
const captureMountEffect = vi.fn<(effect: () => void) => void>();
let searchParams = new URLSearchParams();

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: Parameters<typeof react.useEffect>[0], deps?: Parameters<typeof react.useEffect>[1]) => {
      if (effect.name === "consumeCueComposerLink") captureMountEffect(effect);
      react.useEffect(effect, deps);
    },
  };
});

vi.mock("streamdown", () => ({
  Streamdown: ({ children }: { children: import("react").ReactNode }) =>
    createElement("div", null, children),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: Record<string, unknown>) =>
    createElement("a", props, children as never),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
}));
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottom: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    isAtBottom: true,
    scrollToBottom: vi.fn(),
  }),
}));
vi.mock("@ai-sdk/react", () => ({
  useChat: ({ messages }: { messages: CueUIMessage[] }) => ({
    messages,
    setMessages: vi.fn(),
    sendMessage,
    addToolApprovalResponse: vi.fn(),
    addToolOutput: vi.fn(),
    stop: vi.fn(),
    regenerate: vi.fn(),
    clearError: vi.fn(),
    status: "ready",
    error: undefined,
  }),
}));
vi.mock("../cinema-overlay-context", () => ({
  useCinemaOverlay: () => ({
    openMediaSheet: vi.fn(),
    refreshActivity: vi.fn(),
    showToast: vi.fn(),
  }),
}));
vi.mock("./cue-approval-deck", () => ({
  LegacyConfirmationBadge: () => null,
  CueApprovalDeck: () => createElement("div", { "data-testid": "approval" }, "approval-card"),
}));
vi.mock("./cue-companion-inspector", async (importOriginal) => ({
  ...await importOriginal<typeof import("./cue-companion-inspector")>(),
  CueCompanionInspector: (props: CueCompanionInspectorProps) => {
    inspectorSpy(props);
    return null;
  },
}));

import { CueChatClient, CueMessageBubble, CueSlashCommandPalette } from "./cue-chat-client";
import { filterCueSlashCommands } from "../../lib/cue/slash-commands";

const noop = () => undefined;

const emptyCueHistory: CueHistoryResponse = {
  accountId: "acct_1",
  messages: [],
  hasMore: false,
  nextBeforeCursor: null,
  recaps: [],
  memories: [],
  brainDocs: [],
  drives: [],
  activeQueueCount: 0,
  attentionItems: [],
  modelLabel: "Gemini",
  compactedCount: 0,
  rollingSummary: null,
  isDemo: false,
};

const workspaceTopic: CueWorkspaceFileRecord = {
  path: "memories/director-retrospective.md", slug: "director-retrospective", title: "导演回顾",
  subtitle: "整理作者片单时查阅", summary: "整理作者片单时查阅", kind: "memory", content: "# 导演回顾",
  builtin: false, deletable: true, resettable: false, locked: false, maxChars: 6000,
  updatedAt: null, readToken: "0123456789abcdef",
};

function elementTree(node: ReactNode): Array<ReactElement<{ children?: ReactNode; onClick?: () => void; title?: string; steps?: unknown }>> {
  if (Array.isArray(node)) return node.flatMap(elementTree);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void; title?: string; steps?: unknown }>(node)) return [];
  return [node, ...elementTree(node.props.children)];
}

function bubbleProps(message: CueUIMessage): Parameters<typeof CueMessageBubble>[0] {
  return {
    message, drives: [], undoneMemoryKeys: {}, isHistoricalAssistant: false, isStreamingThis: false,
    isLatestAssistant: true, busy: false, isDemo: false, onApprove: noop, onReject: noop,
    onRetryInterrupted: noop, onSelectUserChoice: noop, onRetryUserChoice: noop, onRequestFromChoice: noop,
    onUndoMemory: noop, onOpenBrain: noop, onRegenerate: noop, onDelete: noop, onToast: noop,
  };
}

afterEach(() => {
  inspectorSpy.mockClear();
  searchParams = new URLSearchParams();
  captureMountEffect.mockClear();
  sendMessage.mockClear();
  vi.unstubAllGlobals();
});

describe("CueMessageBubble & CueChatClient", () => {
  it("keeps idle presence and onboarding quiet, and uses a non-destructive one-click topic action", () => {
    const html = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));
    expect(html).not.toContain("在线 · 随时可聊");
    expect(html).toContain("花 30 秒聊聊我的观影口味、避雷和字幕习惯");
    expect(html).not.toContain("常用设备");
    expect(html).not.toContain("cue-new-topic-button");
    expect(inspectorSpy.mock.lastCall?.[0].livePresence).toEqual({ tone: "ok", label: "" });

    const messages: CueUIMessage[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "聊聊电影" }] }];
    const populatedHtml = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: {
      ...emptyCueHistory, messages, compactedCount: 3, workspaceFiles: [workspaceTopic],
    } }));
    expect(populatedHtml).toContain('data-testid="cue-new-topic-button"');
    expect(populatedHtml).toContain('aria-label="开启新话题"');
    expect(populatedHtml).toContain('title="开启新话题 (/new)"');
    expect(populatedHtml).toContain("已整理 3 条更早对话");
    expect(populatedHtml).not.toContain("在线 ·");
    expect(populatedHtml).not.toContain("彻底清空历史记录");
    expect(populatedHtml).not.toContain('role="dialog"');
    expect(inspectorSpy.mock.lastCall?.[0]).toMatchObject({
      workspaceFiles: [workspaceTopic], onRequestClearHistory: expect.any(Function),
    });
  });

  it("refreshes the workspace when confirmed history deletion also clears memories", async () => {
    const fetchMock = vi.fn(async (url: string) => Response.json(url === "/api/cue/workspace" ? { files: [] } : { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));
    const clear = inspectorSpy.mock.lastCall![0].onRequestClearHistory!;
    await clear(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/cue/history?keepMemories=true"]);
    await clear(false);
    expect(fetchMock).toHaveBeenCalledWith("/api/cue/history?keepMemories=false", { method: "DELETE" });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/cue/history?keepMemories=true", "/api/cue/history?keepMemories=false", "/api/cue/workspace",
    ]);
  });

  it("merges Hermes reads and blocked writes into tool steps, and makes evolution chips open exact Markdown paths", () => {
    const tool = (name: string, id: string, output: object) => ({
      type: `tool-${name}`, toolCallId: id, state: "output-available", input: {}, output,
    });
    const message = { id: "workspace-turn", role: "assistant", parts: [
      { type: "step-start" }, tool("queryLibrary", "library", { matches: [] }),
      { type: "step-start" }, tool("viewCueFile", "read", { ok: true }),
      { type: "step-start" }, tool("manageCueFile", "blocked", { ok: false, blocked: true, reason: "locked" }),
      tool("manageCueFile", "root", { ok: true, path: "MEMORY.md", kind: "root", title: "记忆索引" }),
      tool("manageCueFile", "topic", { ok: true, path: "memories/slow-cinema.md", kind: "memory", title: "慢电影" }),
      tool("manageCueFile", "created", { ok: true, path: workspaceTopic.path, kind: "memory", op: "create", title: workspaceTopic.title, changeSummary: `已新建 ${workspaceTopic.path}` }),
      tool("manageCueFile", "deleted", { ok: true, path: "memories/obsolete.md", kind: "memory", op: "delete", changeSummary: "已删除 memories/obsolete.md" }),
      tool("updateAcquisitionPreferences", "prefs", { ok: true }),
    ] } as CueUIMessage;
    const onOpenWorkspaceFile = vi.fn();
    const onOpenBrain = vi.fn();
    const props = { ...bubbleProps(message), onOpenWorkspaceFile, onOpenBrain };
    const rendered = CueMessageBubble(props);
    const elements = elementTree(rendered);
    expect(elements.flatMap((el) => el.props.steps ? [el.props.steps] : [])).toEqual([[
      expect.objectContaining({ id: "library", status: "done" }),
      expect.objectContaining({ id: "read", label: "查阅记忆档案", status: "done" }),
      expect.objectContaining({ id: "blocked", detail: "记忆档案已锁定，不会被自动改写。", status: "error" }),
    ]]);
    const chips = elements.filter((el) => el.type === "button" && el.props.title);
    expect(chips).toHaveLength(5);
    chips.forEach((chip) => chip.props.onClick!());
    expect(onOpenWorkspaceFile.mock.calls).toEqual([
      ["MEMORY.md"], ["memories/slow-cinema.md"], [workspaceTopic.path], [undefined], ["MEMORY.md"],
    ]);
    expect(onOpenBrain).not.toHaveBeenCalled();
    elementTree(CueMessageBubble({ ...props, onOpenWorkspaceFile: undefined })).find((el) => el.props.title === "已更新 MEMORY.md")!.props.onClick!();
    expect(onOpenBrain).toHaveBeenCalledOnce();
    const html = renderToStaticMarkup(rendered);
    expect(html).toContain("已更新 MEMORY.md · 记忆索引");
    expect(html).toContain("已更新 记忆索引 (MEMORY.md)");
    expect(html).toContain(`已新建 ${workspaceTopic.path} · ${workspaceTopic.title}`);
    expect(html).not.toContain("已更新「记忆索引」(MEMORY.md)：已更新 MEMORY.md");
  });

  it("renders a media context chip above an empty composer and consumes the link without sending a message", () => {
    const url = new URL("http://localhost/cue?media=14223:anime&title=机动战士高达00&year=2007&w=drive1&ask=不要自动发送#draft");
    searchParams = url.searchParams;
    const routerState = { __NA: true };
    const replaceState = vi.fn();
    vi.stubGlobal("window", { location: { href: url.href }, history: { state: routerState, replaceState } });
    const html = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));

    expect(html).toContain('data-testid="cue-media-context-chip"');
    expect(html).toContain('aria-label="移除关联影片"');
    expect(html).toContain("机动战士高达00");
    expect(html).toContain("(2007)");
    expect(html).toMatch(/<textarea[^>]*placeholder="围绕《机动战士高达00》[^>]*><\/textarea>/);
    expect(html).not.toContain("不要自动发送");
    // The static renderer doesn't execute effects; exercise the hydration effect
    // against browser history separately without requiring a DOM test dependency.
    expect(captureMountEffect).toHaveBeenCalledTimes(1);
    captureMountEffect.mock.calls[0]![0]();
    expect(replaceState).toHaveBeenCalledWith(routerState, "", new URL("http://localhost/cue?w=drive1#draft"));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("never auto-sends a legacy ask link even without a media chip", () => {
    const url = new URL("http://localhost/cue?ask=帮我找电影");
    searchParams = url.searchParams;
    const replaceState = vi.fn();
    vi.stubGlobal("window", { location: { href: url.href }, history: { state: null, replaceState } });
    const html = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));
    expect(html).not.toContain('data-testid="cue-media-context-chip"');
    captureMountEffect.mock.calls[0]![0]();
    expect(replaceState).toHaveBeenCalledWith(null, "", new URL("http://localhost/cue"));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("shows withdraw immediately before delete on an active user turn but never on archived turns", () => {
    const createdAt = "2026-12-03T14:20:00.000Z";
    const userTurn = (id: string): CueUIMessage => ({
      id, role: "user", parts: [{ type: "text", text: id }], metadata: { createdAt, channel: "web" },
    });
    const html = renderToStaticMarkup(createElement(CueChatClient, {
      initialHistory: {
        ...emptyCueHistory,
        messages: [userTurn("archived"), userTurn("boundary"), userTurn("fresh")],
        segmentBoundary: { id: "boundary", createdAt, rolledAt: createdAt },
      },
    }));
    expect(html.match(/aria-label="删除此条消息"/g)).toHaveLength(3);
    const withdrawLabel = 'aria-label="撤回此条消息至输入框"';
    expect(html.match(new RegExp(withdrawLabel, "g"))).toHaveLength(1);
    expect(html.indexOf(withdrawLabel)).toBeGreaterThan(html.indexOf(">fresh</div>"));
    expect(html.lastIndexOf('aria-label="删除此条消息"')).toBeGreaterThan(html.indexOf(withdrawLabel));
  });

  it("merges SDK step boundaries but keeps real content between tool disclosures", () => {
    const step = { type: "step-start" };
    const toolPart = (name: string, id: string, output: object) => ({
      type: `tool-${name}`, toolCallId: id, state: "output-available", input: {}, output,
    });
    const message = { id: "a_group", role: "assistant", parts: [
      step, toolPart("queryLibrary", "read1", { matches: [] }),
      step, toolPart("inspectDrivesAndQueue", "read2", { drives: [], activeQueueCount: 0 }),
      step, step, toolPart("searchTmdb", "read3", { results: [] }),
      { type: "text", text: "再核对一次。" },
      step, toolPart("searchTmdb", "read4", { duplicate: true, previousSummary: "找到 0 部候选" }),
      step, toolPart("acquireMovie", "write1", { ok: false, status: "unverified_media" }),
    ] } as CueUIMessage;
    const html = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: { ...emptyCueHistory, messages: [message] } }));
    expect(html).not.toContain("已完成 1 步核对");
    expect(html.indexOf("已完成 3 步核对")).toBeGreaterThan(-1);
    expect(html.indexOf("已完成 3 步核对")).toBeLessThan(html.indexOf("再核对一次。"));
    expect(html.indexOf("已完成 2 步核对")).toBeGreaterThan(html.indexOf("再核对一次。"));
  });

  it.each(["text", "approval", "choice", "userChoice", "profileEvent", "memoryEvent"])("keeps a %s block as a tool grouping separator", (kind) => {
    const steps = { kind: "toolSteps" };
    const boundary = { kind: "stepBoundary" };
    expect(findAdjacentCueToolStepBlock([steps, boundary, boundary])).toBe(steps);
    expect(findAdjacentCueToolStepBlock([steps, { kind }, boundary])).toBeUndefined();
  });

  it("shows the actual episode query and confirmed dispatch without an approval step", () => {
    const message = { id: "reply", role: "assistant", parts: [
      { type: "tool-checkEpisodeResources", toolCallId: "probe", state: "output-available", input: {},
        output: { seasonNumber: 2, episodeNumber: 11, status: "found", count: 2, aired: true, playable: false, obtained: false } },
      { type: "tool-replaceSource", toolCallId: "order", state: "output-available", input: { title: "冰之城墙", tmdbId: 283428 },
        output: { ok: true, status: "queued", message: "《冰之城墙》S02E01 已排队换源。" } },
    ] } as CueUIMessage;
    const html = renderToStaticMarkup(createElement(CueMessageBubble, bubbleProps(message)));
    expect(html).toContain("第 2 季第 11 集");
    expect(html).toContain("已播 · 未入库 · 找到 2 个候选");
    expect(html).toContain("《冰之城墙》S02E01 已排队换源。");
    expect(html).toContain("查看动态");
    expect(html).not.toContain("approval-card");
    expect(html).not.toContain("已入库可播");
  });

  it("does not render an unverified media rejection as an approval card", () => {
    const message = { id: "a_blocked", role: "assistant", parts: [{
      type: "tool-acquireMovie", toolCallId: "blocked", state: "output-available",
      input: { title: "沙丘2", tmdbId: 157002, reason: "测试" }, output: { ok: false, status: "unverified_media" },
    }] } as CueUIMessage;
    const html = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: { ...emptyCueHistory, messages: [message] } }));
    expect(html).not.toContain("approval-card");
    expect(html).toContain("已完成 1 步核对");
  });

  it("renders askUserChoice & proposeCollection cards cleanly without redundant UI-3 copy or /spaces links", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      metadata: {},
      parts: [
        { type: "step-start" },
        {
          type: "tool-askUserChoice",
          toolCallId: "choice-1",
          state: "input-available",
          input: {
            question: "选择要看的电影",
            options: [
              { id: "dune1", label: "沙丘 (2021)" },
              { id: "dune2", label: "沙丘2 (2024)" },
            ],
          },
        },
        { type: "step-start" },
        { type: "text", text: "已按你的确认继续处理。" },
        {
          type: "tool-proposeCollection",
          toolCallId: "coll-1",
          state: "output-available",
          input: {
            title: "周末陪家人看",
            description: "轻松高分合家欢精选",
            items: [{ tmdbId: 157336, mediaType: "movie", title: "星际穿越", year: 2014 }],
          },
          output: {
            title: "周末陪家人看",
            description: "轻松高分合家欢精选",
            items: [{ tmdbId: 157336, mediaType: "movie", title: "星际穿越", year: 2014 }],
          },
        },
        {
          type: "tool-acquireSeries",
          toolCallId: "acquire-1",
          state: "approval-requested",
          approval: { id: "approval-1" },
          input: { title: "沙丘", tmdbId: 1, mediaType: "tv", reason: "开始获取" },
        },
      ],
    } as unknown as CueUIMessage;

    const html = renderToStaticMarkup(
      createElement(CueMessageBubble, {
        message,
        drives: [],
        undoneMemoryKeys: {},
        isHistoricalAssistant: false,
        isStreamingThis: false,
        isLatestAssistant: true,
        busy: false,
        isDemo: false,
        onApprove: noop,
        onReject: noop,
        onRetryInterrupted: noop,
        onSelectUserChoice: noop,
        onRetryUserChoice: noop,
        onRequestFromChoice: noop,
        onUndoMemory: noop,
        onOpenBrain: noop,
        onRegenerate: noop,
        onDelete: noop,
        onToast: noop,
      }),
    );

    expect(html.indexOf("选择要看的电影")).toBeGreaterThanOrEqual(0);
    expect(html.indexOf("选择要看的电影")).toBeLessThan(html.indexOf("已按你的确认继续处理。"));
    expect(html.indexOf("已按你的确认继续处理。")).toBeLessThan(html.indexOf("专属片单提案"));
    expect(html.indexOf("专属片单提案")).toBeLessThan(html.indexOf("approval-card"));

    // UI-3: radiogroup + radio semantics, zero redundant "选 1 / 直接点选 / 生成确认卡" copy
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('role="radio"');
    expect(html).not.toContain("2 选 1");
    expect(html).not.toContain("直接点选上方一项");
    expect(html).not.toContain("生成确认卡");

    // proposeCollection card renders "保存片单" and zero legacy /spaces links
    expect(html).toContain("保存片单");
    expect(html).not.toContain("/spaces");
  });

  it("renders floating glass pills without double border-b header bar (UI-2) and passes initial workspaceFiles to CueCompanionInspector", () => {
    inspectorSpy.mockClear();
    const emptyHistory: CueHistoryResponse = {
      accountId: "acct_1",
      messages: [],
      hasMore: false,
      nextBeforeCursor: null,
      recaps: [],
      memories: [],
      brainDocs: [],
      workspaceFiles: [workspaceTopic],
      drives: [],
      activeQueueCount: 0,
      attentionItems: [],
      modelLabel: "Gemini",
      compactedCount: 0,
      rollingSummary: null,
      isDemo: false,
    };

    const html = renderToStaticMarkup(
      createElement(CueChatClient, {
        initialHistory: emptyHistory,
        initialNowIso: "2026-12-02T00:00:00.000Z",
      }),
    );

    expect(html).toContain('aria-label="添加图片或字幕文件"');
    expect(html).not.toContain('aria-label="打开影伴档案与记忆"');
    expect(html).toContain('accept="image/jpeg,image/png,image/webp,.srt,.ass,.ssa,.vtt"');
    // UI-2: floating top gradient scrim + glass pills instead of border-b top header bar
    expect(html).toContain("pointer-events-none absolute inset-x-0 top-0");
    expect(html).not.toContain("border-b border-[var(--m2-rule-subtle)]/70 bg-[var(--m2-paper)]/95");
    expect(inspectorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        open: false,
        workspaceFiles: [workspaceTopic],
      }),
    );
  });

  it("normalizes legacy /api/muse/attachments/... and renders /api/cue/attachments/... while rejecting external/data URLs (§2.2)", () => {
    const userMsg = {
      id: "user-att-1",
      role: "user",
      metadata: {},
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          filename: "gundam-poster.png",
          url: "/api/muse/attachments/matt_0123456789abcdef01234567",
        },
        {
          type: "file",
          mediaType: "text/x-ssa",
          filename: "Gundam00.S01E01.chs.ass",
          url: "/api/cue/attachments/matt_fedcba9876543210fedcba98",
        },
        {
          type: "file",
          mediaType: "image/png",
          filename: "evil-external.png",
          url: "https://evil.example.com/pixel.png",
        },
        {
          type: "file",
          mediaType: "image/png",
          filename: "evil-data.png",
          url: "data:image/png;base64,AAAA",
        },
        {
          type: "text",
          text: "看看这张海报和字幕",
        },
      ],
    } as unknown as CueUIMessage;

    const html = renderToStaticMarkup(
      createElement(CueMessageBubble, {
        message: userMsg,
        drives: [],
        undoneMemoryKeys: {},
        isHistoricalAssistant: false,
        isStreamingThis: false,
        isLatestAssistant: false,
        busy: false,
        isDemo: false,
        onApprove: noop,
        onReject: noop,
        onRetryInterrupted: noop,
        onSelectUserChoice: noop,
        onRetryUserChoice: noop,
        onRequestFromChoice: noop,
        onUndoMemory: noop,
        onOpenBrain: noop,
        onRegenerate: noop,
        onDelete: noop,
        onToast: noop,
      }),
    );

    expect(html).toContain('src="/api/cue/attachments/matt_0123456789abcdef01234567"');
    expect(html).not.toContain('src="/api/muse/attachments/');
    expect(html).toContain('alt="gundam-poster.png"');
    expect(html).toContain("ASS");
    expect(html).toContain("看看这张海报和字幕");
    expect(html).not.toContain("evil.example.com");
    expect(html).not.toContain("evil-external.png");
    expect(html).not.toContain("evil-data.png");
    expect(html).not.toContain("data:image/png");
  });

  it("renders floating '/' command palette (role=listbox, data-testid=cue-slash-palette) and archived segment dividers", () => {
    const baseHistory: CueHistoryResponse = {
      accountId: "acct_slash",
      messages: [
        {
          id: "arch_a1",
          role: "assistant",
          parts: [{ type: "text", text: "上一轮归档的最后一条回复" }],
          metadata: { createdAt: "2026-12-03T10:00:00.000Z", channel: "web" },
        },
        {
          id: "fresh_u1",
          role: "user",
          parts: [{ type: "text", text: "新话题的第一条提问" }],
          metadata: { createdAt: "2026-12-03T14:20:00.000Z", channel: "web" },
        },
      ],
      hasMore: false,
      nextBeforeCursor: null,
      recaps: [],
      memories: [],
      brainDocs: [],
      drives: [],
      activeQueueCount: 0,
      attentionItems: [],
      modelLabel: "Gemini",
      compactedCount: 0,
      rollingSummary: null,
      isDemo: false,
      hasArchivedSegments: true,
      segmentMarkers: [
        {
          afterMessageId: "arch_a1",
          createdAt: "2026-12-03T10:00:00.000Z",
          rolledAt: "2026-12-03T14:15:00.000Z",
        },
      ],
    };

    const htmlWithPalette = renderToStaticMarkup(
      createElement(CueChatClient, {
        initialHistory: baseHistory,
        initialNowIso: "2026-12-03T15:00:00.000Z",
        initialInput: "/ne",
      }),
    );

    expect(htmlWithPalette).toContain('placeholder="发消息给影伴，输入 / 唤起快捷指令…"');
    expect(htmlWithPalette).toContain('data-testid="cue-slash-palette"');
    expect(htmlWithPalette).toContain('role="listbox"');
    expect(htmlWithPalette).toContain('aria-selected="true"');
    expect(htmlWithPalette).toContain("/new");
    // Segment boundary divider rendered right after `arch_a1` (14:15 UTC -> 22:15 Shanghai)
    expect(htmlWithPalette).toContain('data-testid="cue-segment-divider"');
    expect(htmlWithPalette).toContain("新话题 · 22:15");

    // Unexpanded archived segment state renders "查看上一轮对话记录" button
    const unexpandedHtml = renderToStaticMarkup(
      createElement(CueChatClient, {
        initialHistory: {
          ...baseHistory,
          messages: [],
          hasMore: true,
          nextBeforeCursor: { createdAt: "2026-12-03T10:00:00.000Z", id: "arch_a1\uffff" },
        },
        initialNowIso: "2026-12-03T15:00:00.000Z",
      }),
    );
    expect(unexpandedHtml).toContain('data-testid="cue-expand-archived-segment"');
    expect(unexpandedHtml).toContain("查看上一轮对话记录");

    // Standalone palette highlights active index accurately
    const allCmds = filterCueSlashCommands("/");
    const standalonePalette = renderToStaticMarkup(
      createElement(CueSlashCommandPalette, {
        commands: allCmds,
        activeIndex: 2,
        onHoverIndex: noop,
        onSelectCommand: noop,
      }),
    );
    expect(standalonePalette).toContain('id="cue-slash-opt-memory"');
  });
});
