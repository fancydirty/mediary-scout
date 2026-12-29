import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CueHistoryResponse } from "../../app/api/cue/history/route";
import type { CueUIMessage, CueWorkspaceFileRecord } from "../../lib/cue/shared";
import { cueClueCount, cueClueHasEvidence, cueWhisperLine, extractCueWebSources, findAdjacentCueToolStepBlock, safePublicWebUrl } from "../../lib/cue/tool-step-blocks";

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
import { CueChatClient, CueMessageBubble } from "./cue-chat-client";
import { CueSourceItem, CueThinkingWhisper } from "./cue-whisper";
import * as syncClient from "../settings/sync-client";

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
    onUndoMemory: noop, onRegenerate: noop, onDelete: noop, onToast: noop,
  };
}

afterEach(() => {
  searchParams = new URLSearchParams();
  captureMountEffect.mockClear();
  sendMessage.mockClear();
  vi.unstubAllGlobals();
});

describe("CueMessageBubble & CueChatClient", () => {
  it("shows only completed recommendations, never a radio quiz or an unverified stream preview", () => {
    const ice = { tmdbId: 283428, mediaType: "tv", title: "冰之城墙", year: 2026, posterPath: "/ice.jpg", backdropPath: "/still.jpg",
      subtitle: "心思藏在球场边。", inLibrary: true, playable: false };
    const other = { ...ice, tmdbId: 157336, title: "星际穿越", year: 2014, mediaType: "movie", subtitle: "书架的一面", playable: true };
    const render = (choices: object[], state = "output-available") => renderToStaticMarkup(createElement(CueMessageBubble,
      bubbleProps({ id: "cue", role: "assistant", parts: [{ type: "tool-presentMediaChoices", toolCallId: "1",
        input: { choices: [other] }, state, output: state === "output-available" ? { choices } : undefined } as never] })));
    expect(render([], "input-available")).not.toContain("星际穿越");
    expect(render([], "output-error")).not.toContain("星际穿越");
    const single = render([ice]);
    expect(single).toContain("/api/tmdb-image/w1280/still.jpg");
    expect(single).toContain("心思藏在球场边。");
    expect(single).not.toMatch(/role="radio|>播放<|>获取<|选一部看看/);
    const pair = render([ice, other]);
    expect(pair).not.toContain('role="radio');
    expect(pair.indexOf("冰之城墙")).toBeLessThan(pair.indexOf("星际穿越"));
    expect(pair).toContain("/api/tmdb-image/w342/ice.jpg");
    expect(pair).toContain("播放《星际穿越》");
    expect(pair).toContain("查看《冰之城墙》详情");
    expect(pair).toContain('aria-label="第 2 部');
  });

  it("opens one quiet daily thread, gives the greeting only to new visitors and keeps old requests", () => {
    const empty = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));
    expect(empty).toContain("今晚想看什么？");
    expect(empty).toContain("和 Cue 聊聊…");
    const messages: CueUIMessage[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "聊聊电影" }] }];
    const daily = renderToStaticMarkup(createElement(CueChatClient, { initialHistory: {
      ...emptyCueHistory, messages, compactedCount: 3, rollingSummary: "本地摘要", workspaceFiles: [workspaceTopic],
    } }));
    expect(daily).toContain("聊聊电影");
    expect(daily).not.toContain("今晚想看什么？");
    for (const html of [empty, daily]) {
      for (const removed of ["花 30 秒", "开启新话题", "长期摘要", "本地摘要", "指令", "影伴工作区", "档案面板", "导演回顾", "Gemini", "SOUL.md"]) {
        expect(html).not.toContain(removed);
      }
      expect(html.match(/<textarea/g)).toHaveLength(1);
      expect(html).toContain('aria-label="添加图片或字幕文件"');
      expect(html).toContain('accept="image/jpeg,image/png,image/webp,.srt,.ass,.ssa,.vtt"');
    }
  });

  it("does not label a temporary mood as a failed task or saved preference", () => {
    const msg = { role: "assistant", id: "mood", parts: [
      { type: "tool-rememberPreference", toolCallId: "mood", input: {}, state: "output-available",
        output: { ok: false, status: "unchanged", message: "未写入" } },
      { type: "text", text: "那就找点轻松的。" },
    ] } as CueUIMessage;
    const html = renderToStaticMarkup(CueMessageBubble(bubbleProps(msg)));
    expect(html).toContain("那就找点轻松的");
    expect(html).not.toMatch(/未完成|未写入|已记住|没有修改|已核对/);
  });

  it("merges Hermes reads and blocked writes into tool steps, and links changes to human-readable privacy settings", () => {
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
      tool("rememberPreference", "pref-1", { ok: true, op: "correct" }),
      tool("rememberPreference", "pref-2", { ok: true, op: "correct" }),
    ] } as CueUIMessage;
    const props = bubbleProps(message);
    const rendered = CueMessageBubble(props);
    const elements = elementTree(rendered);
    expect(elements.flatMap((el) => el.props.steps ? [el.props.steps] : [])).toEqual([[
      expect.objectContaining({ id: "library", status: "done" }),
      expect.objectContaining({ id: "read", label: "查阅记忆档案", status: "done" }),
      expect.objectContaining({ id: "blocked", detail: "记忆档案已锁定，不会被自动改写。", status: "error" }),
    ]]);
    const html = renderToStaticMarkup(rendered);
    expect(html).toContain("已更新观影偏好");
    expect(html).toContain("已忘记这条偏好");
    expect(html).toContain("已更新选源偏好");
    expect(html.match(/已更正观影偏好/g)).toHaveLength(1);
    expect(html).toContain('href="/settings?tab=cue"');
    for (const label of ["记忆索引", "MEMORY.md", "memories/", ".md", "SOUL"]) expect(html).not.toContain(label);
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
    expect(html).not.toMatch(/步核对|重复调用|条线索/);
    expect(html.indexOf("还没核实到这部作品")).toBeGreaterThan(html.indexOf("再核对一次。"));
    // Side-by-side memory panel starts closed and has a real toggle button (no simulation/replay buttons).
    expect(html).toContain('id="cue-memory-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('id="cue-memory-aside"');
    expect(html).not.toMatch(/重放这次对话|模拟主机上线|模拟重复调用|场景预演/);
  });

  it.each(["text", "approval", "choice", "userChoice", "profileEvent", "memoryEvent"])("keeps a %s block as a tool grouping separator", (kind) => {
    const steps = { kind: "toolSteps" };
    const boundary = { kind: "stepBoundary" };
    expect(findAdjacentCueToolStepBlock([steps, boundary, boundary])).toBe(steps);
    expect(findAdjacentCueToolStepBlock([steps, { kind }, boundary])).toBeUndefined();
  });

  it("offers setup only on a current, actionable host receipt and keeps movie checks separate from episode and playback claims", () => {
    const render = (output: object, controls = true, history = false) => renderToStaticMarkup(createElement(CueMessageBubble, {
      ...bubbleProps({ id: "source", role: "assistant", parts: [{ type: "tool-checkMovieResources", toolCallId: "source",
        input: { tmdbId: 1 }, state: "output-available", output: {
          tmdbId: 1, mediaType: "movie", title: "影展", obtained: false, playable: false, status: "unconfigured", count: 0, ...output,
        } } as never] }), canConfigureSources: controls, isHistoricalAssistant: history,
    }));
    const missing = render({ sourceSetup: "configure" });
    expect(missing).toContain("配置找片服务");
    expect(missing).toContain("/settings?tab=drives#sources");
    expect(missing).not.toMatch(/未找到匹配|未播|已播|可以播放|第 .* 集/);
    for (const screen of [render({ sourceSetup: "configure" }, false), render({ sourceSetup: "managed" }),
      render({ sourceSetup: "configure" }, true, true), render({ status: "empty" })]) {
      expect(screen).not.toContain("配置找片服务");
    }
    expect(render({ status: "found", count: 2 })).toContain("未入库 · 找到 2 个候选");
    expect(render({ status: "found", count: 1, partial: true })).toContain("找到 1 个候选 · 查询不完整");
    expect(render({ status: "found", count: 1, partial: true, webSearch: true }))
      .toContain("联网找到 1 个候选 · 仅核对了部分公开结果");
    expect(render({ status: "unavailable", sourceSetup: "repair" })).toContain("check=sources#sources");
    expect(render({ status: "unavailable", sourceSetup: "repair", setupResolved: true })).not.toContain("检查片源");
    expect(render({ sourceSetup: "disabled" })).toContain("查看已停用的片源");
    expect(render({ sourceSetup: "disabled" })).toContain("#source-list");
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
    expect(html).toContain("还没核实到这部作品");
  });

  it("whispers only after a slow read or a second milestone, with live text and actual recall", () => {
    const first = { type: "tool-searchTmdb", toolCallId: "tmdb", state: "input-available", input: {} };
    const second = { ...first, toolCallId: "web", type: "tool-webSearchMedia" };
    const render = (parts: unknown[], streaming = true, preferences = false) =>
      renderToStaticMarkup(createElement(CueMessageBubble, {
        ...bubbleProps({ role: "assistant", id: "milestones", parts: parts as CueUIMessage["parts"],
          ...(preferences && { metadata: { cueRecall: [{ kind: "spoiler" as const, text: "先问看到哪集" }] } }) }),
        isStreamingThis: streaming,
      }));
    expect(render([first])).not.toContain("正在核对");
    const done = { ...first, state: "output-available", output: { results: Array(5).fill({}) } };
    const live = render([done, second]);
    expect(live).toContain("核对到 5 部候选 · 正在检索公开线索");
    expect(live).toContain('aria-live="polite"');
    expect(live).toContain("motion-safe:animate-pulse");
    expect(live).not.toMatch(/searchTmdb|webSearchMedia|防剧透|已顾及偏好/);
    const end = render([done, { ...second, state: "output-available", output: { hits: [] } }], false, true);
    expect(end).toContain("1 条线索");
    expect(end).not.toContain("2 条线索");
    expect(end).toContain("防剧透");
    expect(end).not.toContain("1 条线索 · 防剧透");
    expect(end.match(/data-act="proof"/g)).toHaveLength(1);
    expect(end.match(/data-act="why"/g)).toHaveLength(1);
    expect(end).toContain('aria-expanded="false"');
    expect(end).not.toContain("先问看到哪集");
    // B8: Zero-hit searches must NEVER render a clue chip.
    const zeroHits = render([
      { ...first, state: "output-available", output: { results: [] } },
      { ...second, state: "output-available", output: { hits: [] } },
    ], false, false);
    expect(zeroHits).not.toContain("条线索");
    expect(zeroHits).not.toContain('data-act="proof"');
    // B8: Two real hits render "2 条线索".
    const twoHits = render([
      done,
      { ...second, state: "output-available", output: { hits: [{ title: "x", url: "https://e.example", snippet: "s" }] } },
    ], false, false);
    expect(twoHits).toContain("2 条线索");
    // No fake clue chip when only preferences exist without lookup steps.
    const prefOnly = render([], false, true);
    expect(prefOnly).not.toContain('data-act="proof"');
    expect(prefOnly).not.toContain("2 条线索");
    expect(prefOnly).toContain('data-act="why"');
    expect(prefOnly).toContain("防剧透");
  });

  it("shows one rejection per intent, never swallows separate works or episodes, and gives priority to the pending card", () => {
    const fail = (id: string, tmdbId: number, episodeNumber: number) => ({
      type: "tool-acquireSeries", toolCallId: id, state: "output-available",
      input: { title: "心诉", tmdbId, mediaType: "tv", seasonNumber: 1, episodeNumber, reason: id },
      output: { ok: false, status: "not_requested", message: "没有核实到本次交办" },
    });
    const render = (parts: unknown[]) => renderToStaticMarkup(createElement(CueMessageBubble,
      bubbleProps({ id: "reply", role: "assistant", parts: parts as CueUIMessage["parts"] })));
    const a = fail("x", 1, 2), b = fail("y", 1, 2);
    expect(render([a, b, fail("z", 1, 3), fail("w", 2, 2)]).match(/没有核实到本次交办/g)).toHaveLength(3);
    const pending = render([{ type: "text", text: "这就加入" }, a, { ...b, state: "approval-requested",
      approval: { id: "original" }, output: undefined }, { ...b, output: { ok: false, status: "duplicate_intent" } }]);
    expect(pending).not.toMatch(/这就加入|没有核实到本次交办/);
    expect(pending.match(/approval-card/g)).toHaveLength(1);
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
        onRegenerate: noop,
        onDelete: noop,
        onToast: noop,
      }),
    );

    expect(html.indexOf("选择要看的电影")).toBeGreaterThanOrEqual(0);
    expect(html).not.toContain("已按你的确认继续处理。");
    expect(html.indexOf("选择要看的电影")).toBeLessThan(html.indexOf("专属片单提案"));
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
        onRegenerate: noop,
        onDelete: noop,
        onToast: noop,
      }),
    );

    expect(html).toContain('src="/api/cue/attachments/matt_0123456789abcdef01234567"');
    expect(html).not.toContain('src="/api/muse/attachments/');
    expect(html).toContain("max-w-[min(80%,520px)]");
    expect(html).not.toContain("max-w-[min(85%,520px)]");
    expect(html).toContain('alt="gundam-poster.png"');
    expect(html).toContain("ASS");
    expect(html).toContain("看看这张海报和字幕");
    expect(html).not.toContain("evil.example.com");
    expect(html).not.toContain("evil-external.png");
    expect(html).not.toContain("evil-data.png");
    expect(html).not.toContain("data:image/png");
  });

  it("keeps older turns accessible without teaching slash commands", () => {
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

    expect(htmlWithPalette).not.toContain("cue-slash-palette");
    expect(htmlWithPalette).not.toContain("/new");
    expect(htmlWithPalette).toContain("上一轮归档的最后一条回复");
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

  });

  it("keeps earlier step prose on mixed question/action turns while suppressing prose inside the action step", () => {
    const message = {
      id: "mixed",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "《星际穿越》已在片库，可直接播放。" },
        { type: "step-start" },
        { type: "text", text: "这就帮你加入《沙丘2》。" },
        {
          type: "tool-acquireMovie",
          toolCallId: "m1",
          state: "approval-requested",
          approval: { id: "a1" },
          input: { title: "沙丘2", tmdbId: 693134, mediaType: "movie", reason: "自动获取 4K 中字" },
        },
      ],
    } as unknown as CueUIMessage;
    const html = renderToStaticMarkup(createElement(CueMessageBubble, bubbleProps(message)));
    expect(html).toContain("《星际穿越》已在片库，可直接播放。");
    expect(html).not.toContain("这就帮你加入《沙丘2》。");
  });

  it("prefers succeeded receipts over earlier failures and does not let a pending card suppress a confirmed success", () => {
    const render = (parts: unknown[]) => renderToStaticMarkup(createElement(CueMessageBubble,
      bubbleProps({ id: "retry-ok", role: "assistant", parts: parts as CueUIMessage["parts"] })));
    const failed = {
      type: "tool-acquireMovie",
      toolCallId: "f1",
      state: "output-available",
      input: { title: "沙丘2", tmdbId: 693134, mediaType: "movie", reason: "4K" },
      output: { ok: false, status: "not_requested", message: "暂时未执行" },
    };
    const queued = {
      type: "tool-acquireMovie",
      toolCallId: "q1",
      state: "output-available",
      input: { title: "沙丘2", tmdbId: 693134, mediaType: "movie", reason: "4K" },
      output: { ok: true, status: "queued", message: "《沙丘2》已排队获取。" },
    };
    const html = render([failed, queued]);
    expect(html).not.toContain("暂时未执行");
    expect(html).toContain("《沙丘2》已排队获取。");
    expect(html).toContain("查看动态");

    const pendingWithSuccess = render([
      queued,
      { ...failed, toolCallId: "p1", state: "approval-requested", approval: { id: "ap1" }, output: undefined },
    ]);
    expect(pendingWithSuccess).toContain("《沙丘2》已排队获取。");
    expect(pendingWithSuccess).toContain("查看动态");
  });

  it("surfaces failure details in cueWhisperLine when no lookup step succeeded", () => {
    expect(cueWhisperLine([{ id: "1", label: "影视资料", detail: "暂时没能核实", status: "error" }], false))
      .toBe("影视资料 · 暂时没能核实");
    expect(cueWhisperLine([{ id: "2", label: "影视资料", detail: null, status: "error" }], false))
      .toBe("影视资料 · 查询失败");
  });

  it("anchors source chips below answer text and above cards (W1), extracts real web citations with copy action (W2), and unifies thinking whisper without duplicate rows (W3)", () => {
    const hits = [1, 2, 3, 4, 5].map((i) => ({
      title: `<untrusted_web_content>6.3 Astra 发布说明 #${i}</untrusted_web_content>`,
      url: `https://www.source-${i}.example.com/article-${i}`,
      snippet: `<untrusted_web_content>这是第 ${i} 条公开摘要 &amp; 重点信息。</untrusted_web_content>`,
    }));
    const duplicateAndUnsafe = [
      ...hits,
      { title: "重复条目", url: "https://www.source-1.example.com/article-1#section", snippet: "更短" },
      { title: "内网地址", url: "http://127.0.0.1/secret", snippet: "bad" },
      { title: "私网域名", url: "https://nas.local/admin", snippet: "bad" },
      { title: "带密钥", url: "https://example.com/doc?token=abc123", snippet: "bad" },
    ];
    const extracted = extractCueWebSources("webSearchMedia", { untrusted: true, hits: duplicateAndUnsafe });
    expect(extracted).toHaveLength(5);
    expect(extracted[0]).toEqual({
      title: "6.3 Astra 发布说明 #1",
      url: "https://www.source-1.example.com/article-1",
      domain: "source-1.example.com",
      snippet: "这是第 1 条公开摘要 & 重点信息。",
    });
    expect(safePublicWebUrl("https://evil.example/a?api_key=1")).toBeNull();
    expect(cueClueHasEvidence("webSearchMedia", { hits: [{ title: "bad", url: "http://127.0.0.1/x", snippet: "" }] })).toBe(false);

    const readPageSource = extractCueWebSources("readWebPage", {
      title: "6.3 Astra 详情",
      url: "https://www.source-1.example.com/article-1",
      content: "<untrusted_web_content>正文摘要更详尽一些</untrusted_web_content>",
    });
    expect(cueClueCount([
      { id: "w", label: "公开报道与片目", detail: "找到 5 条公开线索", status: "done", hasEvidence: true, sources: extracted },
      { id: "r", label: "网页原文", detail: "已读取网页正文", status: "done", hasEvidence: true, sources: readPageSource },
    ])).toBe(5);

    const message = {
      id: "web-citation-turn",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "tool-webSearchMedia", toolCallId: "w1", state: "output-available", input: { query: "6.3 astra" }, output: { untrusted: true, hits } },
        { type: "step-start" },
        { type: "text", text: "6.3 Astra 是最新发布的编程与推理模型版本。" },
        { type: "tool-presentMediaChoices", toolCallId: "p1", state: "output-available", input: {}, output: { choices: [{ tmdbId: 101, mediaType: "movie", title: "降临", year: 2016, posterPath: "/a.jpg", subtitle: "科幻", inLibrary: false, playable: false }] } },
      ],
    } as unknown as CueUIMessage;

    const rendered = CueMessageBubble(bubbleProps(message));
    const html = renderToStaticMarkup(rendered);
    expect(html).toContain("5 条线索");
    expect(html).not.toContain("1 条线索");
    expect(html).not.toContain("找到 5 条公开线索");
    expect(html).not.toContain("untrusted_web_content");
    // W1: answer text -> source-chips -> recommendation card
    const textPos = html.indexOf("6.3 Astra 是最新发布的编程与推理模型版本。");
    const chipPos = html.indexOf('data-act="proof"');
    const cardPos = html.indexOf("降临");
    expect(textPos).toBeGreaterThanOrEqual(0);
    expect(chipPos).toBeGreaterThan(textPos);
    expect(cardPos).toBeGreaterThan(chipPos);

    // W2: expanded source item carries clean title, domain, snippet and copy button
    const itemHtml = renderToStaticMarkup(createElement(CueSourceItem, { source: extracted[0]! }));
    expect(itemHtml).toContain("6.3 Astra 发布说明 #1");
    expect(itemHtml).toContain("source-1.example.com");
    expect(itemHtml).toContain("这是第 1 条公开摘要 &amp; 重点信息。");
    expect(itemHtml).toContain('data-act="copy-source-url"');
    expect(itemHtml).toContain("复制链接");

    // W3: unified prototype thinking whisper has .assistant + .whisper + pulsing dot
    const thinkingHtml = renderToStaticMarkup(createElement(CueThinkingWhisper, { label: "正在思考…" }));
    expect(thinkingHtml).toContain('class="assistant"');
    expect(thinkingHtml).toContain('class="whisper"');
    expect(thinkingHtml).toContain("motion-safe:animate-pulse");
    expect(thinkingHtml).toContain("正在思考…");

    // W3: empty streaming assistant bubble renders ONE .whisper row, not a blank face
    const emptyStreamHtml = renderToStaticMarkup(
      createElement(CueMessageBubble, {
        ...bubbleProps({ id: "stream-empty", role: "assistant", parts: [] }),
        isStreamingThis: true,
        liveLabel: "正在组织回复…",
      }),
    );
    expect(emptyStreamHtml.match(/class="whisper"/g)).toHaveLength(1);
    expect(emptyStreamHtml).toContain("正在组织回复…");
    expect(emptyStreamHtml).toContain("motion-safe:animate-pulse");
  });
});

it("drops the model label at local lease cutoff without waiting for a server refresh", async () => {
  vi.useFakeTimers();
  const summary = { active: true, viewerModelLabel: "Kilo 免费池 · 主机模型仅本机可用" };
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({ summary } as ReturnType<typeof syncClient.useCinemaAccount>);
  const render = () => renderToStaticMarkup(createElement(CueChatClient, { initialHistory: emptyCueHistory }));
  try {
    expect(render()).toContain(summary.viewerModelLabel);
    setTimeout(() => { summary.active = false; }, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(render()).not.toContain(summary.viewerModelLabel);
  } finally {
    hook.mockRestore();
    vi.useRealTimers();
  }
});
